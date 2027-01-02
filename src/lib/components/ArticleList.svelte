<script module lang="ts">
  let timeAgoCache: Record<number, { bucket: string; label: string }> =
    Object.create(null);
  let timeAgoCacheCount = 0;

  function timeAgo(date: number | null | undefined): string {
    if (!date) return '';
    const now = Date.now();
    const cached = timeAgoCache[date];
    const seconds = Math.floor((now - date) / 1000);
    const bucket =
      seconds < 60
        ? 'now'
        : seconds < 3600
          ? `m${Math.floor(seconds / 60)}`
          : seconds < 86400
            ? `h${Math.floor(seconds / 3600)}`
            : seconds < 2592000
              ? `d${Math.floor(seconds / 86400)}`
              : 'date';
    if (cached?.bucket === bucket) return cached.label;

    let label: string;
    if (seconds < 60) label = 'just now';
    else if (seconds < 3600) label = `${Math.floor(seconds / 60)}m ago`;
    else if (seconds < 86400) label = `${Math.floor(seconds / 3600)}h ago`;
    else if (seconds < 2592000) label = `${Math.floor(seconds / 86400)}d ago`;
    else label = new Date(date).toLocaleDateString();

    if (!cached) {
      if (timeAgoCacheCount >= 512) {
        timeAgoCache = Object.create(null);
        timeAgoCacheCount = 0;
      }
      timeAgoCacheCount += 1;
    }
    timeAgoCache[date] = { bucket, label };
    return label;
  }
</script>

<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { fly, slide } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import {
    ARTICLE_SNOOZE_PRESETS,
    formatArticleSnoozedUntil,
    getArticleSnoozePresetLabel,
    isArticleSnoozed,
    type ArticleSnoozePreset,
  } from '#lib/article-snooze.ts';
  import {
    addToast,
    getToasts,
    removeToast,
  } from '#lib/stores/toast.svelte.ts';
  import {
    closeDisclosureMenu,
    disclosureMenu,
  } from '#lib/utils/disclosure-menu.ts';
  import {
    formatContent,
    formatReadingTimeMinutes,
    deferImagesInSanitizedHtml,
    renderContent,
    sanitizeHtml,
  } from '#lib/utils/format.ts';
  import { deduplicateCardSummary } from '#lib/utils/headline.ts';
  import AutoHideAttribution from '#lib/components/AutoHideAttribution.svelte';
  import RankingSignalsDialog from '#lib/components/RankingSignalsDialog.svelte';
  import ArticleTagEditor from '#lib/components/ArticleTagEditor.svelte';
  import {
    archiveAutoHidePreference,
    updateAttributionFeaturesActiveState,
  } from '#lib/client/auto-hide-attribution.ts';
  import { muteFeedRule } from '#lib/client/mute-rule.ts';
  import {
    parseArticleTags,
    sanitizeMuteRuleValue,
    type MuteRuleField,
  } from '#lib/utils/article-tags.ts';
  import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';
  import {
    buildAuthorSearchHref,
    resolveArticleDiscussionUrl,
    resolveArticlePrimaryExternalUrl,
    resolveOverflowMenuDiscussionHeightAllowance,
  } from '#lib/utils/article-links.ts';
  import { getContext, onMount, tick, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import { fade } from 'svelte/transition';
  import { goto, invalidate, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import {
    DEFAULT_STREAM_DENSITY,
    isStreamDensityStorageEvent,
    readStreamDensity,
    resolveStreamDensityFromEvent,
    STREAM_DENSITY_CHANGED_EVENT,
    type StreamDensity,
  } from '#lib/stream-density.ts';
  import { normalizeCategory } from '#lib/category.ts';
  import {
    buildSignInHref,
    clearSessionExpired,
    isSessionExpired,
    isUnauthorizedError,
    markSessionExpired,
    subscribeSessionAuth,
  } from '#lib/client/auth.ts';
  import { readReaderTypography } from '#lib/reader-typography.ts';
  import {
    createOverflowMenuDismissalGuard,
    getOverflowFallbackMenuHeight,
    getThumbnailKey,
    isBrokenThumbnailElement,
    openUrlInBackgroundTab,
    resolveCardBodyClickAction,
    resolveCardLinkClickAction,
    resolveOverflowMenuLayout,
    shouldPreventCardBodyMiddleMouseDown,
    shouldShowCardThumbnail,
    shouldStartCardSwipe,
    type OverflowMenuLayout,
    type OverflowMenuPlacement,
  } from '#lib/client/article-card.ts';
  import {
    buildLiveArticlesRequestUrl,
    extractLiveArticleIds,
    mergeLiveArticles,
    type LiveArticleStateUpdate,
  } from '#lib/client/live-articles.ts';
  import {
    fetchNextArticlesPage,
    restoreArticlesThroughPage,
  } from '#lib/client/article-list-pagination.ts';
  import {
    applyTriageActionToArticle,
    BatchReadTriageError,
    executeArticleTriage,
    executeBatchReadTriage,
    getCardTriageActions,
    invalidateReaderCounts,
    OFFLINE_SYNC_RECONCILED_EVENT,
    resolveTriageErrorToastMessage,
    selectPositionalUnreadArticleIds,
    sendArticleToExternalService,
    shareArticleLink,
    type PositionalDirection,
    type ReaderHideReason,
    type TriageAction,
  } from '#lib/client/triage.ts';
  import {
    resolveOpenCardTransition,
    shouldRecordArticleOpen,
    streamAllowsHiddenArticles,
    submitArticleOpenIntent,
  } from '#lib/client/open-article.ts';
  import { createMutationIntentMetadata } from '#lib/client/mutation-lifecycle.ts';
  import {
    canTriggerSingleKeyShortcut,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutKeyEvent,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';
  import {
    clampCardSwipeOffset,
    closeOpenOverflowMenus,
    getCardSwipeIndicator,
    resolveCardSwipeAction,
    SWIPE_DIRECTION_RATIO,
    SWIPE_INTENT_THRESHOLD,
    type CardSwipeDirection,
  } from '#lib/utils/article-card-ui.ts';
  import {
    applyMutationsToCachedArticles,
    cacheArticles,
    enqueueOfflineMutation,
    getCachedArticleById,
    getCachedArticles,
    getCachedHistoryArticles,
    getCachedOfflineGlobalSettings,
    hasSyntheticOfflineFallback,
    OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
    reconcileArticlesWithOfflineState,
    type CachedLayoutFeedSummary,
    matchesOfflineVisibility,
    type OfflineArticle,
    type OfflineArticleSort,
  } from '#lib/offline/index.ts';
  import {
    buildReaderArticleHref,
    canSkipServerNeighbors,
    normalizeReaderQueue,
    READER_QUEUE_STORAGE_KEY,
    serializeReaderQueue,
    validateStreamOrigin,
    type ReaderQueue,
    type ReaderQueuePagination,
  } from '#lib/reader-queue.ts';
  import {
    formatEnclosureDuration,
    normalizeEnclosureKind,
    parseEnclosureDuration,
    safeEnclosureHttpUrl,
  } from '#lib/utils/enclosure.ts';
  import { enqueueAudioTrack } from '#lib/stores/audio-player.svelte.ts';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    captureArticleCardControl,
    createFocusGuard,
    findArticleCardAnchor,
    findArticleCardControl,
    findElementById,
    focusContentElement,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    isBodyOrMissingFocus,
    isFocusWithin,
    restorePaginationFocus,
    type ArticleCardControlDescriptor,
    type FocusGuard,
  } from '#lib/utils/focus.ts';
  import {
    normalizeAudioPlaybackRate,
    normalizeAudioSkipSeconds,
  } from '#lib/constants/audio-playback.ts';
  import {
    isHistoryStream,
    isUnreadOnlyStream,
    shouldRemoveArticleFromStream,
    shouldRemoveOfflineUpdatedArticle,
  } from '#lib/search-query.ts';
  import {
    highlightKeywordSpotlightsInHtml,
    highlightKeywordSpotlightsInText,
  } from '#lib/utils/search-highlights.ts';

  type InteractionType = TriageAction;
  const MAX_VISIBLE_ARTICLE_IDS = 30;

  function queueAudioFromCard(
    event: MouseEvent,
    article: Article,
    enclosureUrl: string,
    position: 'next' | 'last',
  ) {
    event.preventDefault();
    event.stopPropagation();
    enqueueAudioTrack(
      {
        articleId: article.id,
        articleTitle: article.title,
        feedId: article.feed_id ?? null,
        feedTitle: article.feed_title ?? null,
        enclosureUrl,
        durationSeconds: parseEnclosureDuration(
          article.enclosure_duration_seconds,
        ),
        audioPlaybackRate: normalizeAudioPlaybackRate(
          article.feed_audio_playback_rate,
        ),
        audioSkipIntroSecs: normalizeAudioSkipSeconds(
          article.feed_audio_skip_intro_secs,
        ),
        audioSkipOutroSecs: normalizeAudioSkipSeconds(
          article.feed_audio_skip_outro_secs,
        ),
      },
      position,
    );
  }
  const VISIBLE_ARTICLE_RECENCY_MS = 10 * 60 * 1000;

  type ClusterMember = {
    id: string;
    feedId: string;
    feedTitle: string;
    url: string;
    commentsUrl?: string | null;
    read?: boolean | null;
  };

  type ClusterMemberOpenContext = {
    leadArticleId: string;
    member: ClusterMember;
  };

  type Article = {
    id: string;
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
    title: string;
    author?: string | null;
    categories?: string | null;
    user_tags?: string[];
    summary?: string | null;
    content?: string | null;
    title_highlight?: string | null;
    summary_highlight?: string | null;
    content_highlight?: string | null;
    image_url?: string | null;
    enclosure_url?: string | null;
    enclosure_kind?: string | null;
    enclosure_duration_seconds?: number | null;
    published_at?: number | null;
    fetched_at?: number | null;
    feed_id?: string | null;
    feed_title?: string | null;
    feed_title_highlight?: string | null;
    feed_category?: string | null;
    feed_open_mode?: string | null;
    feed_audio_playback_rate?: number | null;
    feed_audio_skip_intro_secs?: number | null;
    feed_audio_skip_outro_secs?: number | null;
    feed_url?: string | null;
    feed_enabled?: boolean | number | null;
    read?: boolean | null;
    read_at?: number | null;
    feed_site_url?: string | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    snoozed_until?: number | null;
    hide_on_open?: boolean | null;
    hide_reason?: ReaderHideReason | null;
    matched_features?: AutoHideAttributionFeature[];
    thumbs_up?: boolean | null;
    boosted?: boolean | null;
    thumbs_down?: boolean | null;
    rejected?: boolean | null;
    heuristic_score?: number | null;
    combined_score?: number | null;
    offline_base_rank_score?: number | null;
    offline_rank_score?: number | null;
    reading_time_minutes?: number | null;
    reading_progress_ratio?: number | null;
    reading_checkpoint_heading_id?: string | null;
    reading_checkpoint_heading_text?: string | null;
    reading_checkpoint_updated_at?: number | null;
    local_only?: boolean;
    clusterMembers?: ClusterMember[];
  };

  const CLUSTER_PROPAGATED_ACTIONS = new Set<InteractionType>([
    'read',
    'unread',
    'hide',
    'thumbs_down',
  ]);
  type ExpandedArticleBodyOrigin = 'empty' | 'summary' | 'full' | 'crawled';

  type ExpandedArticleBodyState = {
    status: 'loading' | 'loaded' | 'error';
    content: string;
    hasFullBody: boolean;
    bodyOrigin: ExpandedArticleBodyOrigin | null;
    notice: string | null;
  };

  const expandedClusterIds = new SvelteSet<string>();
  const expandedArticleIds = new SvelteSet<string>();
  const expandedArticleBodies = new SvelteMap<
    string,
    ExpandedArticleBodyState
  >();
  const deferredImageArticleIds = new SvelteSet<string>();

  function toggleClusterExpanded(articleId: string): void {
    if (expandedClusterIds.has(articleId)) {
      expandedClusterIds.delete(articleId);
    } else {
      expandedClusterIds.add(articleId);
    }
  }

  function getFallbackInlineSummary(article: Article): string {
    return renderContent(article.summary, article.url || undefined);
  }

  function collapseArticleExpanded(articleId: string): void {
    const panel = document.getElementById(`article-inline-body-${articleId}`);
    if (panel?.contains(document.activeElement)) {
      document
        .getElementById(`article-${articleId}`)
        ?.querySelector<HTMLElement>('[data-expand-article]')
        ?.focus({ preventScroll: true });
    }
    expandedArticleIds.delete(articleId);
  }

  async function getSavedInlineBody(article: Article): Promise<string> {
    try {
      const content =
        article.content ||
        (await getCachedArticleById(offlineScope(), article.id))?.content;
      return renderContent(content, article.url || undefined);
    } catch {
      return '';
    }
  }

  async function loadExpandedArticleBody(article: Article): Promise<void> {
    const existing = expandedArticleBodies.get(article.id);
    // Only full bodies are reused; summaries and errors are retried because
    // the full text may have arrived since.
    if (
      existing?.status === 'loading' ||
      (existing?.status === 'loaded' && existing.hasFullBody)
    ) {
      return;
    }

    const pending: ExpandedArticleBodyState = {
      status: 'loading',
      content: '',
      hasFullBody: false,
      bodyOrigin: null,
      notice: null,
    };
    expandedArticleBodies.set(article.id, pending);
    // False once the stream or private data was reset under this request.
    const isCurrent = () => expandedArticleBodies.get(article.id) === pending;

    const fallbackSummary = getFallbackInlineSummary(article);
    const showFallback = async (reason: 'offline' | 'right now') => {
      if (!isCurrent()) return;
      const saved = await getSavedInlineBody(article);
      if (!isCurrent()) return;
      const content = saved || fallbackSummary;
      expandedArticleBodies.set(article.id, {
        status: 'error',
        content,
        hasFullBody: false,
        bodyOrigin: saved ? null : content ? 'summary' : 'empty',
        notice: saved
          ? 'Showing the article text saved on this device.'
          : reason === 'offline'
            ? content
              ? 'Full article text is unavailable offline. Showing the saved summary.'
              : 'Full article text is unavailable offline.'
            : content
              ? 'Full text is unavailable right now. Showing the saved summary.'
              : 'Full article text is unavailable right now.',
      });
    };

    if (browserOffline || isSyntheticFallback || article.local_only) {
      await showFallback('offline');
      return;
    }

    try {
      const res = await fetch(
        `/api/articles/${encodeURIComponent(article.id)}/content`,
        {
          headers: { Accept: 'application/json' },
        },
      );
      // A late response must not expire a newer session or repopulate state.
      if (!isCurrent()) return;
      if (!res.ok) {
        if (res.status === 401) markSessionExpired();
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        content?: unknown;
        hasFullBody?: unknown;
        bodyOrigin?: unknown;
      };
      if (!isCurrent()) return;
      const rawContent = typeof data.content === 'string' ? data.content : '';
      const sanitizedContent = sanitizeHtml(
        rawContent,
        article.url || undefined,
      );
      const finalContent = sanitizedContent.trim()
        ? sanitizedContent
        : fallbackSummary;
      const bodyOrigin: ExpandedArticleBodyOrigin | null =
        data.bodyOrigin === 'empty' ||
        data.bodyOrigin === 'summary' ||
        data.bodyOrigin === 'full' ||
        data.bodyOrigin === 'crawled'
          ? data.bodyOrigin
          : null;
      const hasFullBody =
        data.hasFullBody === true && sanitizedContent.trim().length > 0;
      const notice = hasFullBody
        ? null
        : finalContent
          ? 'Full text is unavailable inline — showing the stored summary.'
          : 'No stored text is available for this article yet.';

      expandedArticleBodies.set(article.id, {
        status: 'loaded',
        content: finalContent,
        hasFullBody,
        bodyOrigin,
        notice,
      });
    } catch {
      await showFallback('right now');
    }
  }

  async function toggleArticleExpanded(article: Article): Promise<void> {
    if (expandedArticleIds.has(article.id)) {
      collapseArticleExpanded(article.id);
      return;
    }

    if (readReaderTypography().hideImages) {
      deferredImageArticleIds.add(article.id);
    } else {
      deferredImageArticleIds.delete(article.id);
    }
    expandedArticleIds.add(article.id);
    if (!isBoostReview && !article.read && !pendingArticleIds[article.id]) {
      // Keep the card being read in unread-only streams across reconciles.
      scrollMarkedReadIds.add(article.id);
      void interact(article.id, 'read', { keepInStream: true });
    }
    await loadExpandedArticleBody(article);
  }

  function getClusterTargetIds(article: Article): string[] {
    if (!article.clusterMembers?.length) return [article.id];
    return Array.from(
      new Set([
        article.id,
        ...article.clusterMembers.map((member) => member.id),
      ]),
    );
  }

  function getClusterSiblingFeedCount(article: Article): number {
    const members = article.clusterMembers;
    if (!members || members.length === 0) return 0;
    const distinctOtherFeeds = new SvelteSet<string>();
    for (const member of members) {
      if (member.feedId && member.feedId !== article.feed_id) {
        distinctOtherFeeds.add(member.feedId);
      }
    }
    return distinctOtherFeeds.size > 0
      ? distinctOtherFeeds.size
      : members.length;
  }

  function resolveMergedDiscussionUrl(article: Article): string {
    const primary = resolveArticleDiscussionUrl(article);
    if (primary) return primary;
    const members = article.clusterMembers;
    if (!members) return '';
    for (const member of members) {
      if (member.commentsUrl) return member.commentsUrl;
    }
    return '';
  }

  let {
    articles = $bindable(),
    totalPages = 1,
    initialHasMore,
    initialNextCursor = undefined,
    initialPage = 1,
    feedId = null,
    loadMoreSearchParams = {},
    queuePagination = undefined,
    streamOrigin = undefined,
    showInfiniteScroll = true,
    hasLiveSnapshot = false,
    isOfflineFallback = false,
    liveUpdates = false,
    onLiveArticlesAdded,
    onLiveArticleVisibilityChanged,
    onSnapshotCountDelta,
    matchesArticleFilter = undefined,
    unreadOnly = false,
    inProgressOnly = false,
    savedOnly = false,
    historyOnly = false,
    removeOnUnsave = false,
    removeOnRestore = false,
    keepHiddenCards = false,
    allowOfflineFallback = true,
    feedbackMode = 'standard',
    onPreferenceMutation = undefined,
    onMarkAllRead = undefined,
    enableTagging = false,
    tagSuggestions = [],
    onTagClick = undefined,
    onArticleTagsChange = undefined,
    emptyTitle,
    emptyMessage,
    emptyCtaHref,
    emptyCtaLabel,
    emptyCtaAction,
    keywordSpotlights = undefined,
  }: {
    articles: Article[];
    totalPages?: number;
    initialHasMore?: boolean;
    initialNextCursor?: string | null;
    initialPage?: number;
    feedId?: string | null;
    loadMoreSearchParams?: Record<string, string>;
    queuePagination?: ReaderQueuePagination | null;
    streamOrigin?: string | null;
    showInfiniteScroll?: boolean;
    hasLiveSnapshot?: boolean;
    isOfflineFallback?: boolean;
    liveUpdates?: boolean;
    onLiveArticlesAdded?: (articleIds: string[]) => void;
    onLiveArticleVisibilityChanged?: (
      articleId: string,
      visible: boolean,
    ) => void;
    onSnapshotCountDelta?: (delta: number) => void;
    matchesArticleFilter?: (article: Article) => boolean;
    unreadOnly?: boolean;
    inProgressOnly?: boolean;
    savedOnly?: boolean;
    historyOnly?: boolean;
    removeOnUnsave?: boolean;
    removeOnRestore?: boolean;
    keepHiddenCards?: boolean;
    allowOfflineFallback?: boolean;
    feedbackMode?: 'standard' | 'boost';
    onPreferenceMutation?: (info: {
      action: 'archive' | 'restore';
      restoredCount?: number;
    }) => void | Promise<void>;
    onMarkAllRead?: () => void;
    enableTagging?: boolean;
    tagSuggestions?: string[];
    onTagClick?: (tag: string) => void;
    onArticleTagsChange?: (articleId: string, nextTags: string[]) => void;
    emptyTitle?: string;
    emptyMessage?: string;
    emptyCtaHref?: string | null;
    emptyCtaLabel?: string;
    emptyCtaAction?:
      | ((
          event?: MouseEvent & {
            currentTarget: EventTarget & HTMLButtonElement;
          },
        ) => void)
      | null;
    keywordSpotlights?: readonly string[];
  } = $props();

  const openCachedArticle = getContext<
    | ((
        article: OfflineArticle,
        options?: { origin?: string | null },
      ) => Promise<void>)
    | undefined
  >('openCachedArticle');
  const openAddFeed = getContext<(() => void) | undefined>('openAddFeed');
  const getLayoutFeedSummary = getContext<
    (() => CachedLayoutFeedSummary) | undefined
  >('layoutFeedSummary');
  const layoutSummary = $derived(getLayoutFeedSummary?.());
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  const isSyntheticFallback = $derived(
    isOfflineFallback || hasSyntheticOfflineFallback(pageStore.data),
  );

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    const syncOnlineState = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncOnlineState();
    window.addEventListener('online', syncOnlineState);
    window.addEventListener('offline', syncOnlineState);
    return () => {
      window.removeEventListener('online', syncOnlineState);
      window.removeEventListener('offline', syncOnlineState);
    };
  });
  const effectiveHasLiveSnapshot = $derived.by(() => {
    if (hasLiveSnapshot) return true;
    const snap = Number(loadMoreSearchParams.snapshotAt);
    return Number.isFinite(snap) && snap > 0;
  });
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const isHistoryView = $derived(
    isHistoryStream({
      historyOnly,
      pathname: pageStore.url.pathname,
      loadMoreSearchParams,
    }),
  );
  const isUnreadOnlyView = $derived(
    isUnreadOnlyStream({
      unreadOnly,
      savedOnly,
      historyOnly,
      feedbackMode,
      pathname: pageStore.url.pathname,
      loadMoreSearchParams,
    }),
  );
  const positionalUnreadBounds = $derived.by(() => {
    let first = -1;
    let last = -1;
    for (let idx = 0; idx < articles.length; idx += 1) {
      const item = articles[idx];
      if (
        !item ||
        item.local_only ||
        pendingArticleIds[item.id] ||
        (item.read &&
          !item.clusterMembers?.some(
            (member) => !member.read && !pendingArticleIds[member.id],
          ))
      ) {
        continue;
      }
      if (first === -1) first = idx;
      last = idx;
    }
    return { first, last };
  });
  const allowHiddenInStream = $derived(
    keepHiddenCards ||
      streamAllowsHiddenArticles({
        pathname: pageStore.url.pathname,
        searchParams: pageStore.url.searchParams,
        savedOnly,
        historyOnly: isHistoryView,
        feedbackMode,
      }),
  );

  const totalFeedsCount = $derived(
    isSyntheticFallback
      ? Number(
          pageStore.data.totalFeeds ||
            layoutSummary?.totalFeeds ||
            pageStore.data.feeds?.length ||
            layoutSummary?.feeds?.length ||
            0,
        )
      : Number(
          pageStore.data.totalFeeds ?? (pageStore.data.feeds?.length || 0),
        ),
  );
  const pausedFeedsCount = $derived(
    isSyntheticFallback
      ? Number(pageStore.data.pausedFeeds || layoutSummary?.pausedFeeds || 0)
      : Number(pageStore.data.pausedFeeds ?? 0),
  );
  const activeFeedsCount = $derived(
    Math.max(0, totalFeedsCount - pausedFeedsCount),
  );
  const categoryFilter = $derived(
    feedId || savedOnly || isHistoryView
      ? ''
      : loadMoreSearchParams.category?.trim() ||
          (typeof pageStore.data.category === 'string'
            ? pageStore.data.category.trim()
            : '') ||
          pageStore.url.searchParams.get('category')?.trim() ||
          '',
  );
  const effectiveOfflineUnreadOnly = $derived(
    isUnreadOnlyView ||
      Boolean(savedOnly && (unreadOnly || loadMoreSearchParams.unread === '1')),
  );
  const sortOrder = $derived.by((): OfflineArticleSort => {
    const defaultSortRaw = savedOnly
      ? 'newest'
      : pageStore.data?.globalSettings?.defaultArticleSort ||
        layoutSummary?.globalSettings?.defaultArticleSort ||
        'ranked';
    const defaultSort: OfflineArticleSort =
      defaultSortRaw === 'newest' || defaultSortRaw === 'oldest'
        ? defaultSortRaw
        : 'ranked';
    const urlSort = pageStore.url.searchParams.get('sort');
    if (urlSort === 'ranked' || urlSort === 'newest' || urlSort === 'oldest') {
      return urlSort;
    }
    if (urlSort === 'latest') return 'newest';
    const raw =
      loadMoreSearchParams.sort ||
      (typeof pageStore.data.sort === 'string' ? pageStore.data.sort : '') ||
      defaultSort;
    return raw === 'newest' || raw === 'oldest' ? raw : 'ranked';
  });
  const feedCategoryById = $derived.by(() => {
    const map: Record<string, string | null | undefined> = Object.create(null);
    const feeds =
      Array.isArray(pageStore.data.feeds) && pageStore.data.feeds.length > 0
        ? pageStore.data.feeds
        : (layoutSummary?.feeds ?? []);
    for (const feed of feeds) {
      if (feed && typeof feed.id === 'string') {
        map[feed.id] = feed.category;
      }
    }
    return map;
  });
  const activeScopedFeedsCount = $derived.by(() => {
    if (!categoryFilter) return activeFeedsCount;
    const pageFeeds = Array.isArray(pageStore.data.feeds)
      ? pageStore.data.feeds
      : [];
    const activeFeeds =
      isSyntheticFallback && pageFeeds.length === 0
        ? (layoutSummary?.feeds ?? [])
        : pageFeeds;
    if (isSyntheticFallback && activeFeeds.length === 0) {
      const categories = Array.isArray(pageStore.data.feedCategories)
        ? pageStore.data.feedCategories
        : (layoutSummary?.feedCategories ?? []);
      return categories.includes(categoryFilter) ? 1 : 0;
    }
    return activeFeeds.filter(
      (feed: { category?: string | null; enabled?: boolean | number }) =>
        feed.enabled !== false &&
        feed.enabled !== 0 &&
        normalizeCategory(feed.category) === categoryFilter,
    ).length;
  });
  const pausedEmptyState = $derived(
    totalFeedsCount > 0 &&
      (activeFeedsCount === 0 ||
        (Boolean(categoryFilter) &&
          activeScopedFeedsCount === 0 &&
          pausedFeedsCount > 0)),
  );
  const resolvedEmptyTitle = $derived(
    emptyTitle ??
      (totalFeedsCount === 0
        ? 'No feeds yet'
        : pausedEmptyState
          ? 'All feeds are paused'
          : 'No articles yet'),
  );
  const resolvedEmptyMessage = $derived(
    emptyMessage ??
      (totalFeedsCount === 0
        ? 'Add an RSS, website, or Reddit feed to get started.'
        : pausedEmptyState
          ? 'Resume a paused feed or add a new source to see articles here.'
          : pausedFeedsCount > 0
            ? 'Active feeds have no visible articles yet, and some feeds are paused.'
            : 'Your active feeds have no visible articles yet.'),
  );
  const resolvedEmptyCtaAction = $derived(
    emptyCtaAction !== undefined
      ? emptyCtaAction
      : emptyCtaHref === undefined && totalFeedsCount === 0 && openAddFeed
        ? openAddFeed
        : null,
  );
  const resolvedEmptyCtaHref = $derived(
    emptyCtaHref !== undefined
      ? emptyCtaHref
      : resolvedEmptyCtaAction
        ? null
        : '/feeds',
  );
  const resolvedEmptyCtaLabel = $derived(
    emptyCtaLabel ?? (totalFeedsCount === 0 ? 'Add feed' : 'Manage feeds'),
  );

  function offlineScope(): string {
    return (
      shellFeedState?.getUserId() || String(pageStore.data.userId || 'admin')
    );
  }

  function toOfflineArticle(article: Article): OfflineArticle {
    if (article.hide_reason === 'cleared') {
      return { ...article, hide_reason: null };
    }
    return article as OfflineArticle;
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

  function effectiveMarkReadOnScroll(): boolean {
    if (typeof pageStore.data.globalSettings?.markReadOnScroll === 'boolean') {
      return pageStore.data.globalSettings.markReadOnScroll;
    }
    return Boolean(
      getCachedOfflineGlobalSettings(offlineScope())?.markReadOnScroll,
    );
  }

  const offlineRemovedArticles = new SvelteMap<
    string,
    { article: Article; index: number }
  >();

  function stripSummaryLinks(html: string): string {
    return html.replace(/<\/?a\b[^>]*>/gi, '');
  }

  const effectiveKeywordSpotlights = $derived<readonly string[]>(
    keywordSpotlights ??
      pageStore.data?.globalSettings?.keywordSpotlights ??
      getCachedOfflineGlobalSettings(offlineScope())?.keywordSpotlights ??
      [],
  );
  const spotlightTermsKey = $derived(effectiveKeywordSpotlights.join('\n'));

  const summaryCache = new WeakMap<
    Article,
    { source: string; title: string; formatted: string }
  >();
  const spotlightSummaryCache = new WeakMap<
    Article,
    { source: string; title: string; termsKey: string; highlighted: string }
  >();

  function getFormattedSummary(article: Article): string {
    const source = article.summary;
    if (!source) return '';

    const title = article.title ?? '';
    const cached = summaryCache.get(article);
    if (cached?.source === source && cached.title === title) {
      return cached.formatted;
    }

    const formatted = deduplicateCardSummary(
      title,
      stripSummaryLinks(formatContent(source)),
    );
    summaryCache.set(article, { source, title, formatted });
    return formatted;
  }

  function getSpotlightedSummary(article: Article): string {
    const formatted = getFormattedSummary(article);
    if (!formatted || effectiveKeywordSpotlights.length === 0) {
      return formatted;
    }
    const source = article.summary ?? '';
    const title = article.title ?? '';
    const cached = spotlightSummaryCache.get(article);
    if (
      cached?.source === source &&
      cached.title === title &&
      cached.termsKey === spotlightTermsKey
    ) {
      return cached.highlighted;
    }
    const highlighted = highlightKeywordSpotlightsInHtml(
      formatted,
      effectiveKeywordSpotlights,
    );
    spotlightSummaryCache.set(article, {
      source,
      title,
      termsKey: spotlightTermsKey,
      highlighted,
    });
    return highlighted;
  }

  function getSpotlightedTitleHtml(title: string): string {
    return highlightKeywordSpotlightsInText(title, effectiveKeywordSpotlights);
  }

  function getHighlightedExcerpt(article: Article): string {
    for (const candidate of [
      article.summary_highlight,
      article.content_highlight,
    ]) {
      if (!candidate || !candidate.includes('<mark>')) continue;
      const sanitized = stripSummaryLinks(sanitizeHtml(candidate));
      if (sanitized.includes('<mark>')) return sanitized;
    }
    return '';
  }

  async function removeOpenedCardFromList(
    articleId: string,
    articleIndex: number,
    isLocalOnly = false,
  ): Promise<void> {
    const card = document.getElementById(`article-${articleId}`);
    const removalFocusGuard = card ? createFocusGuard(card) : null;
    if (removalFocusGuard?.hadFocus) {
      skipEffectFocusCapture = true;
    }
    try {
      articles = articles.filter((a: Article) => a.id !== articleId);
    } finally {
      skipEffectFocusCapture = false;
    }
    if (liveOnlyArticleIds.has(articleId)) {
      onLiveArticleVisibilityChanged?.(articleId, false);
    } else if (!isLocalOnly) {
      onSnapshotCountDelta?.(-1);
    }
    if (removalFocusGuard?.hadFocus) {
      await tick();
      restoreFocusAfterCardRemoval(removalFocusGuard, articleIndex);
    }
    if (articles.length === 0 && hasMore) {
      void tick().then(maybeLoadMore);
    }
  }

  function markClusterMemberReadInList(
    leadArticleId: string,
    memberId: string,
  ): void {
    articles = articles.map((item: Article) => {
      if (item.id !== leadArticleId || !item.clusterMembers?.length) {
        return item;
      }
      let changed = false;
      const nextMembers = item.clusterMembers.map((member) => {
        if (member.id !== memberId || member.read) {
          return member;
        }
        changed = true;
        return { ...member, read: true };
      });
      return changed ? { ...item, clusterMembers: nextMembers } : item;
    });
  }

  async function openOfflineArticleInModal(
    article: Article,
    hideOnOpen: boolean,
    clusterMember?: ClusterMemberOpenContext,
  ): Promise<void> {
    const targetArticleId = clusterMember
      ? clusterMember.member.id
      : article.id;
    const articleIndex = articles.findIndex(
      (a: Article) => a.id === targetArticleId,
    );
    if (clusterMember && articleIndex < 0) {
      const cachedSibling = await getCachedArticleById(
        offlineScope(),
        clusterMember.member.id,
      ).catch(() => null);
      if (!cachedSibling) {
        addToast('Could not open article offline', 'error');
        return;
      }
      writeReaderQueue();
      const canRecord = shouldRecordArticleOpen(cachedSibling);
      const now = Date.now();
      const transition = resolveOpenCardTransition({
        article: cachedSibling,
        hideOnOpen,
        savedOnly,
        historyOnly: isHistoryView,
        feedbackMode,
        unreadOnly: isUnreadOnlyView,
        allowHidden: allowHiddenInStream,
      });
      const openedSibling: OfflineArticle = canRecord
        ? {
            ...transition.nextArticle,
            ...(!cachedSibling.read ? { read_at: now } : {}),
            ...(transition.willAutoHide
              ? { hide_on_open: true, hide_reason: 'hide_on_open' as const }
              : {}),
          }
        : cachedSibling;
      await openCachedArticle?.(openedSibling, {
        origin: currentStreamOrigin(),
      });
      if (!canRecord || cachedSibling.local_only) {
        return;
      }
      try {
        await enqueueOfflineMutation(offlineScope(), {
          articleId: clusterMember.member.id,
          type: 'open',
          hideOnOpen,
        });
        markClusterMemberReadInList(
          clusterMember.leadArticleId,
          clusterMember.member.id,
        );
      } catch (err) {
        addToast(
          resolveTriageErrorToastMessage(
            err,
            'Could not queue this article as opened',
          ),
          'error',
        );
      }
      return;
    }

    writeReaderQueue();
    const previousArticle =
      articleIndex >= 0 ? articles[articleIndex] : article;
    const canRecord = shouldRecordArticleOpen(previousArticle);
    const now = Date.now();
    const transition = resolveOpenCardTransition({
      article: previousArticle,
      hideOnOpen,
      savedOnly,
      historyOnly: isHistoryView,
      feedbackMode,
      unreadOnly: isUnreadOnlyView,
      allowHidden: allowHiddenInStream,
    });
    const nextOpenedArticle: Article = canRecord
      ? {
          ...transition.nextArticle,
          ...('read_at' in previousArticle && !previousArticle.read
            ? { read_at: now }
            : {}),
          ...(transition.willAutoHide
            ? { hide_on_open: true, hide_reason: 'hide_on_open' as const }
            : {}),
          ...(previousArticle.clusterMembers?.length
            ? {
                clusterMembers: previousArticle.clusterMembers.map(
                  (member) => ({
                    ...member,
                    read: true,
                  }),
                ),
              }
            : {}),
        }
      : previousArticle;
    await openCachedArticle?.(toOfflineArticle(nextOpenedArticle), {
      origin: currentStreamOrigin(),
    });
    if (!canRecord || previousArticle.local_only) {
      return;
    }
    try {
      const targetIds = getClusterTargetIds(previousArticle);
      const intent =
        targetIds.length > 1
          ? createMutationIntentMetadata(previousArticle.id)
          : null;
      for (const [idx, targetId] of targetIds.entries()) {
        await enqueueOfflineMutation(offlineScope(), {
          articleId: targetId,
          type: 'open',
          ...(intent
            ? {
                idempotencyKey:
                  idx === 0
                    ? intent.idempotencyKey
                    : `${intent.idempotencyKey}:${targetId}`,
                queuedAt: intent.queuedAt,
              }
            : {}),
          hideOnOpen,
          ...(idx === 0
            ? { articleSnapshot: toOfflineArticle(previousArticle) }
            : { feedbackArticleIds: [] }),
        });
      }
      const shouldRemove = matchesArticleFilter
        ? !matchesArticleFilter(nextOpenedArticle)
        : transition.shouldRemove;
      if (shouldRemove && articleIndex >= 0) {
        offlineRemovedArticles.set(previousArticle.id, {
          article: previousArticle,
          index: articleIndex,
        });
        await removeOpenedCardFromList(
          previousArticle.id,
          articleIndex,
          Boolean(previousArticle.local_only),
        );
      } else {
        articles = articles.map((item: Article) =>
          item.id === previousArticle.id ? nextOpenedArticle : item,
        );
      }
      if (clusterMember) {
        markClusterMemberReadInList(
          clusterMember.leadArticleId,
          clusterMember.member.id,
        );
      }
    } catch (err) {
      addToast(
        resolveTriageErrorToastMessage(
          err,
          'Could not queue this article as opened',
        ),
        'error',
      );
    }
  }

  async function recordExternalArticleOpen(article: Article): Promise<void> {
    const articleIndex = articles.findIndex(
      (a: Article) => a.id === article.id,
    );
    const previousArticle =
      articleIndex >= 0 ? articles[articleIndex] : article;
    if (!shouldRecordArticleOpen(previousArticle)) {
      return;
    }

    const hideOnOpen = effectiveHideOnOpen();
    const isOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    const now = Date.now();
    const transition = resolveOpenCardTransition({
      article: previousArticle,
      hideOnOpen,
      savedOnly,
      historyOnly: isHistoryView,
      feedbackMode,
      unreadOnly: isUnreadOnlyView,
      allowHidden: allowHiddenInStream,
    });
    const nextOpenedArticle: Article = {
      ...transition.nextArticle,
      ...('read_at' in previousArticle && !previousArticle.read
        ? { read_at: now }
        : {}),
      ...(transition.willAutoHide
        ? { hide_on_open: true, hide_reason: 'hide_on_open' as const }
        : {}),
      ...(previousArticle.clusterMembers?.length
        ? {
            clusterMembers: previousArticle.clusterMembers.map((member) => ({
              ...member,
              read: true,
            })),
          }
        : {}),
    };
    const shouldRemove = matchesArticleFilter
      ? !matchesArticleFilter(nextOpenedArticle)
      : transition.shouldRemove;

    if (shouldRemove && articleIndex >= 0) {
      if (isOffline) {
        offlineRemovedArticles.set(previousArticle.id, {
          article: previousArticle,
          index: articleIndex,
        });
      }
      await removeOpenedCardFromList(
        previousArticle.id,
        articleIndex,
        Boolean(previousArticle.local_only),
      );
    } else if (articleIndex >= 0) {
      articles = articles.map((a: Article) =>
        a.id === previousArticle.id ? nextOpenedArticle : a,
      );
    }

    if (previousArticle.local_only) {
      return;
    }

    const clusterTargetIds = previousArticle.clusterMembers?.length
      ? getClusterTargetIds(previousArticle)
      : undefined;

    let outcome: Awaited<ReturnType<typeof submitArticleOpenIntent>>;
    try {
      outcome = await submitArticleOpenIntent({
        scope: offlineScope(),
        article: toOfflineArticle(previousArticle),
        ...(clusterTargetIds ? { articleIds: clusterTargetIds } : {}),
        hideOnOpen,
        isOnline: !isOffline,
        onSynced: () => {
          void invalidate('app:reader-counts');
        },
      });
    } catch (err) {
      offlineRemovedArticles.delete(previousArticle.id);
      if (shouldRemove && articleIndex >= 0) {
        const next = [...articles];
        next.splice(Math.min(articleIndex, next.length), 0, previousArticle);
        articles = next;
        if (liveOnlyArticleIds.has(previousArticle.id)) {
          onLiveArticleVisibilityChanged?.(previousArticle.id, true);
        } else if (!previousArticle.local_only) {
          onSnapshotCountDelta?.(1);
        }
      } else if (articleIndex >= 0) {
        articles = articles.map((a: Article) =>
          a.id === previousArticle.id ? previousArticle : a,
        );
      }
      addToast(
        resolveTriageErrorToastMessage(err, 'Could not mark article as opened'),
        'error',
      );
      return;
    }
    if (outcome.mode === 'not_found') {
      offlineRemovedArticles.delete(previousArticle.id);
      const currentIndex = articles.findIndex(
        (a: Article) => a.id === previousArticle.id,
      );
      if (currentIndex >= 0) {
        await removeOpenedCardFromList(
          previousArticle.id,
          currentIndex,
          Boolean(previousArticle.local_only),
        );
      }
      void invalidate('app:reader-counts');
      if (!isOffline) {
        void tick().then(maybeLoadMore);
      }
      return;
    }
    if (outcome.mode === 'queued' && !isOffline) {
      if (shouldRemove && articleIndex >= 0) {
        offlineRemovedArticles.set(previousArticle.id, {
          article: previousArticle,
          index: articleIndex,
        });
      }
    }
    if (shouldRemove && !isOffline) {
      void tick().then(maybeLoadMore);
    }
  }

  async function openArticle(
    article: Article,
    options: {
      forceTab?: boolean;
      forceReader?: boolean;
      nativeTab?: boolean;
      background?: boolean;
      backgroundTab?: boolean;
      modeOverride?: string;
      clusterMember?: ClusterMemberOpenContext;
    } = {},
  ) {
    const clusterMember = options.clusterMember;
    const topLevelClusterMember = clusterMember
      ? articles.find((a: Article) => a.id === clusterMember.member.id)
      : undefined;
    const targetArticleId = clusterMember
      ? clusterMember.member.id
      : article.id;
    const isLocalOnly = clusterMember
      ? Boolean(topLevelClusterMember?.local_only)
      : Boolean(article.local_only);
    const isBackgroundTab = Boolean(
      options.background || options.backgroundTab,
    );
    const backgroundHref = isBackgroundTab
      ? resolveArticlePrimaryExternalUrl(article)
      : null;
    if (isBackgroundTab && !backgroundHref) return;

    const forceTab = Boolean(
      options.forceTab || isBackgroundTab || options.nativeTab,
    );
    const globalMode = effectiveArticleOpenMode();
    const hideOnOpen = effectiveHideOnOpen();
    const resolvedModeOverride =
      options.modeOverride || (options.forceReader ? 'app' : undefined);

    if ((navigator.onLine === false || isLocalOnly) && !forceTab) {
      if (openCachedArticle) {
        await openOfflineArticleInModal(
          topLevelClusterMember ?? article,
          hideOnOpen,
          clusterMember,
        );
      } else {
        addToast('Could not open article offline', 'error');
      }
      return;
    }

    // Determine mode: explicit override, feed override, or global default
    const mode = resolvedModeOverride
      ? resolvedModeOverride
      : forceTab
        ? 'tab'
        : article.feed_open_mode || globalMode;

    writeScrollRestoreState();

    if (mode === 'tab') {
      if (openingArticle) {
        openingArticle = null;
      }
      if (isBackgroundTab && backgroundHref) {
        openUrlInBackgroundTab(backgroundHref);
      } else if (!options.nativeTab) {
        window.open(
          articleExternalHref(article),
          '_blank',
          'noopener,noreferrer',
        );
      }
      await recordExternalArticleOpen(article);
    } else {
      const writtenQueue = writeReaderQueue();
      openingArticle = {
        id: targetArticleId,
        label: 'Loading article...',
      };
      isRestoringScroll = true;
      const previousScrollTop = scrollContainerEl?.scrollTop ?? 0;
      const previousScrollLeft = scrollContainerEl?.scrollLeft ?? 0;
      // The app shell keeps the <main> element mounted between routes, so
      // SvelteKit's document-level scroll handling does not reset this
      // container for us. Reset it before the reader route renders.
      if (scrollContainerEl) {
        scrollContainerEl.scrollTop = 0;
        scrollContainerEl.scrollLeft = 0;
      }
      await tick();
      try {
        await goto(
          buildReaderArticleHref(targetArticleId, {
            ...(resolvedModeOverride ? { mode: resolvedModeOverride } : {}),
            from: currentStreamOrigin(),
            queued: canSkipServerNeighbors(writtenQueue, targetArticleId),
          }),
        );
      } catch (err) {
        console.error('Failed to navigate to article', err);
        if (scrollContainerEl) {
          scrollContainerEl.scrollTop = previousScrollTop;
          scrollContainerEl.scrollLeft = previousScrollLeft;
        }
        clearScrollRestoreState();
        if (openCachedArticle) {
          await openOfflineArticleInModal(
            topLevelClusterMember ?? article,
            hideOnOpen,
            clusterMember,
          );
        } else {
          addToast('Could not open article offline', 'error');
        }
      } finally {
        if (openingArticle?.id === targetArticleId) {
          openingArticle = null;
        }
        isRestoringScroll = false;
        resetScrollDirectionBaseline();
        scheduleLiveArticleFetch(50);
      }
    }
  }

  let page = $state(1);
  let nextCursor = $state<string | null>(null);
  let loadingMore = $state(false);
  let loadMoreError = $state(false);
  let loadMoreUnauthorized = $state(false);
  let retryingLoadMore = $state(false);
  let retryButtonEl = $state<HTMLButtonElement | null>(null);
  let hasMore = $state(false);
  const pendingLiveArticleIds = new SvelteSet<string>();
  let liveArticleFetchTimer: ReturnType<typeof setTimeout> | null = null;
  let fetchingLiveArticles = false;
  let activeLiveFetchPromise: Promise<void> | null = null;
  let pendingLiveDeltaReconcile = false;
  let liveArticleRequestController: AbortController | null = null;
  let liveUpdatesDisposed = false;
  let isMounted = $state(false);
  let lastLiveRefreshAt = 0;
  let liveRefreshInFlight = false;
  const LIVE_REFRESH_COOLDOWN_MS = 2_000;
  const liveOnlyArticleIds = new SvelteSet<string>();
  let lastSnapshotAt: number | null = null;
  let mountedAtWatermark = Date.now();
  let lastPaginationKey: string | null = null;
  let pendingArticleIds = $state<Record<string, boolean>>({});
  let sentinelEl = $state<HTMLDivElement | null>(null);
  let scrollContainerEl: HTMLElement | null = null;
  let recentVisibleArticles: Array<{ id: string; seenAt: number }> = [];
  const currentlyVisibleArticleIds = new SvelteSet<string>();
  const articleElementsById = new SvelteMap<string, HTMLElement>();
  let articleVisibilityObserver: IntersectionObserver | null = null;
  let openingArticle = $state<{ id: string; label: string } | null>(null);
  let isRestoringScroll = $state(false);
  let scrollWriteTimeout: ReturnType<typeof setTimeout> | null = null;
  let suppressStorageWrites = false;
  let hydratedFromOfflineShelf = false;

  const SCROLL_READ_DEBOUNCE_MS = 500;
  const manuallyUnreadArticleIds = new SvelteSet<string>();
  const pendingScrollReadIds = new SvelteSet<string>();
  const scrollMarkedReadIds = new SvelteSet<string>();
  let scrollReadDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastObservedScrollTop = 0;
  let isScrollingDown = false;
  let lastScrollReadRouteKey: string | null = null;

  function isScrollReadProtectedView(): boolean {
    return Boolean(
      savedOnly || isHistoryView || isBoostReview || keepHiddenCards,
    );
  }

  function resetScrollDirectionBaseline(): void {
    lastObservedScrollTop = scrollContainerEl?.scrollTop ?? 0;
    isScrollingDown = false;
  }

  function clearPendingScrollReadTimer(): void {
    if (scrollReadDebounceTimer !== null) {
      clearTimeout(scrollReadDebounceTimer);
      scrollReadDebounceTimer = null;
    }
  }

  function resetScrollReadSessionState(): void {
    clearPendingScrollReadTimer();
    pendingScrollReadIds.clear();
    manuallyUnreadArticleIds.clear();
    scrollMarkedReadIds.clear();
    resetScrollDirectionBaseline();
  }

  function cancelPendingScrollRead(articleId: string): void {
    if (!pendingScrollReadIds.delete(articleId)) return;
    if (pendingScrollReadIds.size === 0) {
      clearPendingScrollReadTimer();
    }
  }

  function isArticleStillTopExited(articleId: string): boolean {
    if (currentlyVisibleArticleIds.has(articleId)) return false;
    const node = articleElementsById.get(articleId);
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    const hasLayoutMetrics =
      rect.height > 0 || rect.top !== 0 || rect.bottom !== 0;
    if (!hasLayoutMetrics) return true;
    const rootTop = scrollContainerEl?.getBoundingClientRect().top ?? 0;
    return rect.bottom < rootTop;
  }

  function scheduleScrollReadFlush(): void {
    clearPendingScrollReadTimer();
    scrollReadDebounceTimer = setTimeout(() => {
      scrollReadDebounceTimer = null;
      void flushScrollReadQueue();
    }, SCROLL_READ_DEBOUNCE_MS);
  }

  function queueArticleForScrollRead(articleId: string): void {
    if (
      liveUpdatesDisposed ||
      !effectiveMarkReadOnScroll() ||
      isRestoringScroll ||
      isScrollReadProtectedView() ||
      !isScrollingDown ||
      manuallyUnreadArticleIds.has(articleId) ||
      pendingArticleIds[articleId] ||
      pendingScrollReadIds.has(articleId)
    ) {
      return;
    }
    const article = articles.find((item: Article) => item.id === articleId);
    if (!article || article.read) return;
    pendingScrollReadIds.add(articleId);
    scheduleScrollReadFlush();
  }

  async function flushScrollReadQueue(): Promise<void> {
    clearPendingScrollReadTimer();
    const queuedIds = [...pendingScrollReadIds];
    pendingScrollReadIds.clear();
    isScrollingDown = false;
    if (
      liveUpdatesDisposed ||
      queuedIds.length === 0 ||
      !effectiveMarkReadOnScroll() ||
      isRestoringScroll ||
      isScrollReadProtectedView()
    ) {
      return;
    }

    const queuedSet = new SvelteSet<string>(queuedIds);
    const seenTargetIds = new SvelteSet<string>();
    const targetIds: string[] = [];
    const previousEntries: Array<{
      article: Article;
      nextArticle: Article;
      targetedClusterMemberIds: string[];
    }> = [];
    const previousSnapshots = new SvelteMap<string, OfflineArticle>();
    const updatedById = new SvelteMap<string, Article>();

    for (const item of articles) {
      if (
        !queuedSet.has(item.id) ||
        item.read ||
        manuallyUnreadArticleIds.has(item.id) ||
        pendingArticleIds[item.id] ||
        seenTargetIds.has(item.id) ||
        !isArticleStillTopExited(item.id)
      ) {
        continue;
      }
      seenTargetIds.add(item.id);
      targetIds.push(item.id);

      const targetedClusterMemberIds: string[] = [];
      if (item.clusterMembers?.length) {
        for (const member of item.clusterMembers) {
          if (
            member.id === item.id ||
            member.read ||
            manuallyUnreadArticleIds.has(member.id) ||
            pendingArticleIds[member.id] ||
            seenTargetIds.has(member.id)
          ) {
            continue;
          }
          seenTargetIds.add(member.id);
          targetedClusterMemberIds.push(member.id);
          targetIds.push(member.id);
        }
      }

      const baseNextArticle = applyTriageActionToArticle(item, 'read');
      const targetedMemberIdSet = new SvelteSet<string>(
        targetedClusterMemberIds,
      );
      const nextArticle: Article =
        baseNextArticle.clusterMembers?.length && targetedMemberIdSet.size > 0
          ? {
              ...baseNextArticle,
              clusterMembers: baseNextArticle.clusterMembers.map((member) =>
                targetedMemberIdSet.has(member.id)
                  ? { ...member, read: true }
                  : member,
              ),
            }
          : baseNextArticle;
      previousEntries.push({
        article: item,
        nextArticle,
        targetedClusterMemberIds,
      });
      previousSnapshots.set(item.id, toOfflineArticle(item));
      updatedById.set(item.id, nextArticle);
    }

    if (targetIds.length === 0) return;

    const targetIdSet = new SvelteSet<string>(targetIds);
    const nextPending: Record<string, boolean> = { ...pendingArticleIds };
    for (const id of targetIds) {
      nextPending[id] = true;
      scrollMarkedReadIds.add(id);
    }
    pendingArticleIds = nextPending;

    // Keep scroll-marked cards mounted in place even in unread-only views so
    // scroll position remains stable with zero viewport jumps.
    skipEffectFocusCapture = true;
    try {
      articles = articles.map(
        (item: Article) => updatedById.get(item.id) ?? item,
      );
    } finally {
      skipEffectFocusCapture = false;
    }

    const restoreScrollReadEntries = async (
      idsToRestore?: string[],
      options?: { updateCache?: boolean; isUndo?: boolean },
    ) => {
      const filterSet = idsToRestore
        ? new SvelteSet<string>(idsToRestore)
        : null;
      const currentArticlesById = new SvelteMap<string, Article>(
        articles.map((item: Article) => [item.id, item]),
      );
      const restoredById = new SvelteMap<string, Article>();
      const cacheSnapshots: OfflineArticle[] = [];

      for (const entry of previousEntries) {
        const restoreRepresentative =
          !filterSet || filterSet.has(entry.article.id);
        const restoredMemberIdSet = new SvelteSet<string>(
          entry.targetedClusterMemberIds.filter(
            (id) => !filterSet || filterSet.has(id),
          ),
        );
        if (!restoreRepresentative && restoredMemberIdSet.size === 0) {
          continue;
        }

        if (restoreRepresentative) {
          scrollMarkedReadIds.delete(entry.article.id);
          if (options?.isUndo) {
            manuallyUnreadArticleIds.add(entry.article.id);
          }
        }
        for (const memberId of restoredMemberIdSet) {
          scrollMarkedReadIds.delete(memberId);
          if (options?.isUndo) {
            manuallyUnreadArticleIds.add(memberId);
          }
        }

        const currentArticle = currentArticlesById.get(entry.article.id);
        const baseArticle = restoreRepresentative
          ? entry.article
          : (currentArticle ?? entry.nextArticle);
        const previousMembersById = new SvelteMap<string, ClusterMember>(
          (entry.article.clusterMembers ?? []).map((member) => [
            member.id,
            member,
          ]),
        );
        const currentMembersById = new SvelteMap<string, ClusterMember>(
          (currentArticle?.clusterMembers ?? []).map((member) => [
            member.id,
            member,
          ]),
        );

        const restoredArticle: Article = baseArticle.clusterMembers?.length
          ? {
              ...baseArticle,
              clusterMembers: baseArticle.clusterMembers.map((member) => {
                if (restoredMemberIdSet.has(member.id)) {
                  const prevMember = previousMembersById.get(member.id);
                  return prevMember
                    ? { ...member, read: prevMember.read }
                    : { ...member, read: false };
                }
                const currentMember = currentMembersById.get(member.id);
                return currentMember
                  ? { ...member, read: currentMember.read }
                  : member;
              }),
            }
          : baseArticle;

        restoredById.set(entry.article.id, restoredArticle);
        if (options?.updateCache && restoreRepresentative) {
          cacheSnapshots.push(toOfflineArticle(restoredArticle));
        }
      }

      if (restoredById.size === 0) return;

      if (cacheSnapshots.length > 0) {
        void cacheArticles(offlineScope(), cacheSnapshots).catch(
          () => undefined,
        );
      }
      if (liveUpdatesDisposed) return;

      skipEffectFocusCapture = true;
      try {
        articles = articles.map(
          (item: Article) => restoredById.get(item.id) ?? item,
        );
      } finally {
        skipEffectFocusCapture = false;
      }
    };

    const reconcileScrollReadAfterStates = (
      afterByArticleId: Awaited<
        ReturnType<typeof executeBatchReadTriage>
      >['afterByArticleId'],
    ) => {
      if (Object.keys(afterByArticleId).length === 0) return;
      articles = articles.map((item: Article) => {
        const after = afterByArticleId[item.id];
        const hasClusterAfter = Boolean(
          item.clusterMembers?.some((member) => afterByArticleId[member.id]),
        );
        if (!after && !hasClusterAfter) return item;
        const nextClusterMembers = item.clusterMembers?.length
          ? item.clusterMembers.map((member) => {
              const memberAfter = afterByArticleId[member.id];
              return memberAfter
                ? { ...member, read: memberAfter.read }
                : member;
            })
          : item.clusterMembers;
        if (!after) {
          return {
            ...item,
            clusterMembers: nextClusterMembers,
          };
        }
        return {
          ...item,
          read: after.read,
          saved: after.saved,
          hidden: after.hidden,
          thumbs_up: after.thumbsUp,
          thumbs_down: after.thumbsDown,
          ...(item.rejected !== undefined
            ? { rejected: after.thumbsDown }
            : {}),
          ...(after.boosted !== undefined ? { boosted: after.boosted } : {}),
          ...(!after.hidden ? { hide_on_open: false, hide_reason: null } : {}),
          ...(nextClusterMembers ? { clusterMembers: nextClusterMembers } : {}),
        };
      });
    };

    try {
      const result = await executeBatchReadTriage({
        articleIds: targetIds,
        scope: offlineScope(),
        previousSnapshots,
        onUndo: async (restoredIds) => {
          await restoreScrollReadEntries(restoredIds, {
            updateCache: true,
            isUndo: true,
          });
        },
      });
      reconcileScrollReadAfterStates(result.afterByArticleId);
    } catch (err) {
      const committedSet =
        err instanceof BatchReadTriageError &&
        err.committedArticleIds.length > 0
          ? new SvelteSet<string>(err.committedArticleIds)
          : null;
      const rollbackIds = committedSet
        ? targetIds.filter((id) => !committedSet.has(id))
        : targetIds;
      await restoreScrollReadEntries(rollbackIds, {
        updateCache: false,
        isUndo: false,
      });
      if (err instanceof BatchReadTriageError && committedSet) {
        reconcileScrollReadAfterStates(err.afterByArticleId);
      }
      if (
        !isUnauthorizedError(err) &&
        !(err instanceof BatchReadTriageError && err.toastShown)
      ) {
        console.error('Scroll mark as read failed', err);
        addToast(resolveTriageErrorToastMessage(err, 'Action failed'), 'error');
      }
    } finally {
      const remainingPending: Record<string, boolean> = {};
      for (const [id, value] of Object.entries(pendingArticleIds)) {
        if (!targetIdSet.has(id)) {
          remainingPending[id] = value;
        }
      }
      pendingArticleIds = remainingPending;
    }
  }

  function rememberVisibleArticle(articleId: string): void {
    const now = Date.now();
    recentVisibleArticles = [
      { id: articleId, seenAt: now },
      ...recentVisibleArticles.filter(
        (article) =>
          article.id !== articleId &&
          now - article.seenAt <= VISIBLE_ARTICLE_RECENCY_MS,
      ),
    ].slice(0, MAX_VISIBLE_ARTICLE_IDS);
  }

  function getVisibleArticleContext(articleId: string): string[] {
    const now = Date.now();
    const currentArticleIds = new Set(
      articles.map((article: Article) => article.id),
    );
    for (const visibleId of currentlyVisibleArticleIds) {
      if (currentArticleIds.has(visibleId)) rememberVisibleArticle(visibleId);
    }
    return [
      articleId,
      ...recentVisibleArticles
        .filter(
          (article) =>
            article.id !== articleId &&
            currentArticleIds.has(article.id) &&
            now - article.seenAt <= VISIBLE_ARTICLE_RECENCY_MS,
        )
        .map((article) => article.id),
    ].slice(0, MAX_VISIBLE_ARTICLE_IDS);
  }

  function trackArticleVisibility(node: HTMLElement, articleId: string) {
    if (typeof IntersectionObserver === 'undefined') return;

    if (!articleVisibilityObserver) {
      articleVisibilityObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const visibleId = (entry.target as HTMLElement).dataset.articleId;
            if (!visibleId) continue;
            if (entry.isIntersecting) {
              currentlyVisibleArticleIds.add(visibleId);
              rememberVisibleArticle(visibleId);
              cancelPendingScrollRead(visibleId);
            } else {
              currentlyVisibleArticleIds.delete(visibleId);
              const rootTop =
                entry.rootBounds?.top ??
                scrollContainerEl?.getBoundingClientRect().top ??
                0;
              if (entry.boundingClientRect.bottom < rootTop) {
                queueArticleForScrollRead(visibleId);
              } else {
                cancelPendingScrollRead(visibleId);
              }
            }
          }
        },
        { root: document.querySelector('main'), threshold: 0.1 },
      );
    }

    node.dataset.articleId = articleId;
    articleElementsById.set(articleId, node);
    articleVisibilityObserver.observe(node);

    return {
      update(nextArticleId: string) {
        if (nextArticleId === node.dataset.articleId) return;
        const previousArticleId = node.dataset.articleId;
        articleVisibilityObserver?.unobserve(node);
        if (previousArticleId) {
          currentlyVisibleArticleIds.delete(previousArticleId);
          cancelPendingScrollRead(previousArticleId);
          if (articleElementsById.get(previousArticleId) === node) {
            articleElementsById.delete(previousArticleId);
          }
        }
        node.dataset.articleId = nextArticleId;
        articleElementsById.set(nextArticleId, node);
        articleVisibilityObserver?.observe(node);
      },
      destroy() {
        articleVisibilityObserver?.unobserve(node);
        const currentId = node.dataset.articleId || '';
        currentlyVisibleArticleIds.delete(currentId);
        if (currentId) {
          cancelPendingScrollRead(currentId);
          if (articleElementsById.get(currentId) === node) {
            articleElementsById.delete(currentId);
          }
        }
      },
    };
  }

  const emptyStateTitleId = $props.id();
  let articleIds = $derived(articles.map((a: Article) => a.id));
  let focusedIndex = $state(-1);
  let emptyState = $state<HTMLDivElement>();
  let pendingPaginationFocusGuard: FocusGuard | null = null;
  let skipEffectFocusCapture = false;
  let isBoostReview = $derived(feedbackMode === 'boost');
  let archivingPrefId = $state<string | null>(null);

  function updateLoadedAttributionActiveState(
    feature: AutoHideAttributionFeature,
    active: boolean,
  ) {
    articles = articles.map((article) => {
      if (!article.matched_features?.length) return article;
      const nextFeatures = updateAttributionFeaturesActiveState(
        article.matched_features,
        feature,
        active,
      );
      return nextFeatures && nextFeatures !== article.matched_features
        ? { ...article, matched_features: nextFeatures }
        : article;
    });
  }

  async function archivePreferenceFromCard(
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
        offline: isSyntheticFallback,
        fallbackTargets: [
          () => findArticleCardAnchor(articleId),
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
            return nextArticle ? findArticleCardAnchor(nextArticle.id) : null;
          },
          () => resolveEmptyStateFocusTarget(),
        ],
        onArchived: async ({ restoredCount }) => {
          skipEffectFocusCapture = true;
          updateLoadedAttributionActiveState(feature, false);
          await onPreferenceMutation?.({ action: 'archive', restoredCount });
        },
        onRestored: async () => {
          updateLoadedAttributionActiveState(feature, true);
          await onPreferenceMutation?.({ action: 'restore' });
        },
      });
    } finally {
      skipEffectFocusCapture = false;
      archivingPrefId = null;
    }
  }

  let mutingRuleKey = $state<string | null>(null);

  async function muteRuleFromCard(
    article: Article,
    field: MuteRuleField,
    value: string,
  ) {
    const targetFeedId = article.feed_id;
    const sanitizedValue = sanitizeMuteRuleValue(value);
    if (!targetFeedId || !sanitizedValue || mutingRuleKey) return;

    const key = `${targetFeedId}:${field}:${sanitizedValue.toLowerCase()}`;
    mutingRuleKey = key;
    const removedEntries: Array<{ article: Article; index: number }> = [];

    try {
      await muteFeedRule({
        feedId: targetFeedId,
        field,
        value: sanitizedValue,
        offline: isSyntheticFallback,
        offlineScope: offlineScope(),
        fallbackArticles: articles.map(toOfflineArticle),
        onMuted: ({ hiddenArticleIds }) => {
          if (hiddenArticleIds.length > 0) {
            const hiddenSet = new SvelteSet(hiddenArticleIds);
            if (keepHiddenCards) {
              articles = articles.map((item) =>
                hiddenSet.has(item.id)
                  ? {
                      ...item,
                      hidden: true,
                      hide_on_open: false,
                      hide_reason: 'filter_rule',
                    }
                  : item,
              );
            } else {
              for (let idx = 0; idx < articles.length; idx += 1) {
                const item = articles[idx];
                if (item && hiddenSet.has(item.id)) {
                  removedEntries.push({ article: item, index: idx });
                }
              }
              if (removedEntries.length > 0) {
                articles = articles.filter((item) => !hiddenSet.has(item.id));
                let snapshotRemovedCount = 0;
                for (const entry of removedEntries) {
                  if (liveOnlyArticleIds.has(entry.article.id)) {
                    onLiveArticleVisibilityChanged?.(entry.article.id, false);
                  } else if (!entry.article.local_only) {
                    snapshotRemovedCount += 1;
                  }
                }
                if (snapshotRemovedCount > 0) {
                  onSnapshotCountDelta?.(-snapshotRemovedCount);
                }
                void tick().then(maybeLoadMore);
              }
            }
          }
          invalidateReaderCounts();
          void invalidate('app:reader-counts');
        },
        onUndone: async ({ restoredArticleIds }) => {
          if (restoredArticleIds.length > 0) {
            const restoredSet = new SvelteSet(restoredArticleIds);
            if (keepHiddenCards) {
              articles = articles.map((item) =>
                restoredSet.has(item.id)
                  ? {
                      ...item,
                      hidden: false,
                      hide_on_open: false,
                      hide_reason: null,
                    }
                  : item,
              );
            } else if (removedEntries.length > 0) {
              const existingIds = new SvelteSet(
                articles.map((item) => item.id),
              );
              const nextArticles = [...articles];
              let snapshotRestoredCount = 0;
              for (const entry of removedEntries) {
                if (
                  !restoredSet.has(entry.article.id) ||
                  existingIds.has(entry.article.id)
                ) {
                  continue;
                }
                const insertIndex = Math.min(entry.index, nextArticles.length);
                nextArticles.splice(insertIndex, 0, entry.article);
                existingIds.add(entry.article.id);
                if (liveOnlyArticleIds.has(entry.article.id)) {
                  onLiveArticleVisibilityChanged?.(entry.article.id, true);
                } else if (!entry.article.local_only) {
                  snapshotRestoredCount += 1;
                }
              }
              articles = nextArticles;
              if (snapshotRestoredCount > 0) {
                onSnapshotCountDelta?.(snapshotRestoredCount);
              }
            }
          }
          invalidateReaderCounts();
          void invalidate('app:reader-counts');
          await refreshAll().catch(() => {});
        },
      });
    } finally {
      mutingRuleKey = null;
    }
  }

  function resolveEmptyStateFocusTarget(): HTMLElement | null {
    if (!emptyState || !emptyState.isConnected) return null;
    return (
      emptyState.querySelector<HTMLElement>('button:not(:disabled), a[href]') ??
      emptyState
    );
  }

  function isToastActionFocused(): boolean {
    if (
      typeof document === 'undefined' ||
      !(document.activeElement instanceof HTMLElement)
    ) {
      return false;
    }
    return Boolean(
      document.activeElement.closest(
        '.toast-success, .toast-error, .toast-info, .toast-warning',
      ),
    );
  }

  function restoreFocusAfterCardRemoval(
    focusGuard: FocusGuard | null,
    targetIndex: number,
  ): void {
    if (!focusGuard || !focusGuard.hadFocus) return;
    if (articles.length > 0) {
      const clampedIndex = Math.max(
        0,
        Math.min(targetIndex, articles.length - 1),
      );
      focusedIndex = clampedIndex;
      const next = articles[clampedIndex];
      focusGuard.restore(() => (next ? findArticleCardAnchor(next.id) : null), {
        preventScroll: true,
      });
      return;
    }
    focusedIndex = -1;
    if (showInfiniteScroll && (hasMore || loadingMore) && sentinelEl) {
      if (focusGuard.focusInterim(() => sentinelEl, { preventScroll: true })) {
        pendingPaginationFocusGuard = focusGuard;
      }
      return;
    }
    focusGuard.focusInterim(() => resolveEmptyStateFocusTarget(), {
      preventScroll: true,
    });
  }

  type ScrollRestoreState = {
    scrollTop: number;
    page: number;
    targetArticleId?: string | null;
  };

  let pendingRestoreState = $state<ScrollRestoreState | null>(null);
  let pendingRestoreQueueIds: string[] = [];
  let resumingScrollRestore = $state(false);
  const partialRestoreFallbackIds = new SvelteSet<string>();

  const activeSnapshotAt = $derived.by((): number | null => {
    const fromParams = Number(loadMoreSearchParams.snapshotAt);
    if (Number.isFinite(fromParams) && fromParams > 0) return fromParams;
    const fromPage = Number(pageStore.data?.snapshotAt);
    if (Number.isFinite(fromPage) && fromPage > 0) return fromPage;
    return null;
  });

  const activeSnapshotRevision = $derived.by((): number | undefined => {
    const rawParam = loadMoreSearchParams.snapshotRevision;
    if (typeof rawParam === 'string' && rawParam.trim() !== '') {
      const parsed = Number(rawParam);
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
    }
    const rawPage = pageStore.data?.snapshotRevision;
    if (
      typeof rawPage === 'number' &&
      Number.isSafeInteger(rawPage) &&
      rawPage >= 0
    ) {
      return rawPage;
    }
    return undefined;
  });

  function getScrollRestoreKey(): string {
    return `feed-me-maybe:article-list-scroll:${pageStore.url.pathname}${pageStore.url.search}`;
  }

  function readScrollRestoreState(): ScrollRestoreState | null {
    try {
      const raw = sessionStorage.getItem(getScrollRestoreKey());
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<ScrollRestoreState>;
      if (
        typeof parsed.scrollTop !== 'number' ||
        typeof parsed.page !== 'number'
      ) {
        return null;
      }
      const targetArticleId =
        typeof parsed.targetArticleId === 'string' &&
        parsed.targetArticleId.trim()
          ? parsed.targetArticleId.trim()
          : undefined;
      return {
        scrollTop: Math.max(0, parsed.scrollTop),
        page: Math.max(1, Math.floor(parsed.page)),
        ...(targetArticleId ? { targetArticleId } : {}),
      };
    } catch {
      return null;
    }
  }

  function writeScrollRestoreState(): void {
    if (suppressStorageWrites || !scrollContainerEl || isRestoringScroll) {
      return;
    }
    if (pendingRestoreState && pendingRestoreState.page > page) {
      try {
        sessionStorage.setItem(
          getScrollRestoreKey(),
          JSON.stringify(pendingRestoreState),
        );
      } catch {
        // Session storage may be unavailable in some privacy modes.
      }
      return;
    }
    try {
      const state: ScrollRestoreState = {
        scrollTop: scrollContainerEl.scrollTop,
        page,
      };
      sessionStorage.setItem(getScrollRestoreKey(), JSON.stringify(state));
    } catch {
      // Session storage may be unavailable in some privacy modes.
    }
  }

  function scheduleScrollRestoreWrite(): void {
    if (scrollWriteTimeout) return;

    scrollWriteTimeout = setTimeout(() => {
      scrollWriteTimeout = null;
      writeScrollRestoreState();
    }, 150);
  }

  function flushScrollRestoreWrite(): void {
    if (scrollWriteTimeout) {
      clearTimeout(scrollWriteTimeout);
      scrollWriteTimeout = null;
    }
    writeScrollRestoreState();
  }

  function clearScrollRestoreState(): void {
    if (scrollWriteTimeout) {
      clearTimeout(scrollWriteTimeout);
      scrollWriteTimeout = null;
    }
    try {
      sessionStorage.removeItem(getScrollRestoreKey());
    } catch {
      // Ignore storage failures.
    }
  }

  function buildPaginationKey(): string {
    const sortedParams = Object.entries(loadMoreSearchParams)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${value}`)
      .join('&');
    return `${feedId ?? ''}|${initialPage}|${initialNextCursor ?? ''}|${sortedParams}`;
  }

  $effect(() => {
    const paginationKey = buildPaginationKey();
    if (paginationKey === lastPaginationKey) return;
    lastPaginationKey = paginationKey;
    untrack(() => {
      for (const id of [...expandedArticleBodies.keys()]) {
        if (!expandedArticleIds.has(id)) expandedArticleBodies.delete(id);
      }
    });

    const rawSnapshotAt = Number(loadMoreSearchParams.snapshotAt);
    const snapshotAt = Number.isFinite(rawSnapshotAt) ? rawSnapshotAt : null;
    nextCursor =
      typeof initialNextCursor === 'string' && initialNextCursor.trim()
        ? initialNextCursor.trim()
        : null;
    hasMore =
      initialNextCursor !== undefined
        ? Boolean(nextCursor)
        : Boolean(initialHasMore ?? totalPages > 1);
    page = initialPage;
    loadMoreError = false;
    loadMoreUnauthorized = false;
    retryingLoadMore = false;
    pendingRestoreState = null;
    pendingRestoreQueueIds = [];
    resumingScrollRestore = false;
    partialRestoreFallbackIds.clear();
    offlineRemovedArticles.clear();
    resetScrollReadSessionState();
    mountedAtWatermark = Date.now();
    if (snapshotAt !== lastSnapshotAt) {
      liveOnlyArticleIds.clear();
      lastSnapshotAt = snapshotAt;
    }
  });

  $effect(() => {
    const routeKey = `${pageStore.url.pathname}${pageStore.url.search}`;
    if (
      lastScrollReadRouteKey !== null &&
      routeKey !== lastScrollReadRouteKey
    ) {
      resetScrollReadSessionState();
    }
    lastScrollReadRouteKey = routeKey;
  });

  type PendingMovedCardFocus = {
    articleId: string;
    control: ArticleCardControlDescriptor | null;
    guard: FocusGuard;
  };

  let previousArticleIds: string[] = [];
  let pendingFocusRestoreIndex: number | null = null;
  let pendingFocusRestoreArticleId: string | null = null;
  let pendingMovedCardFocus: PendingMovedCardFocus | null = null;

  function syncMovedCardFocusAndMenus(
    moved: PendingMovedCardFocus | null,
    ids: readonly string[],
  ): void {
    if (typeof document === 'undefined') return;

    if (moved && ids.includes(moved.articleId)) {
      const nextCardIndex = ids.indexOf(moved.articleId);
      if (nextCardIndex >= 0 && untrack(() => focusedIndex) !== nextCardIndex) {
        focusedIndex = nextCardIndex;
      }
      const resolvedTarget = findArticleCardControl(
        moved.articleId,
        moved.control,
        document,
      );
      if (
        resolvedTarget &&
        (document.activeElement as unknown) !== resolvedTarget &&
        isBodyOrMissingFocus(document.activeElement, document)
      ) {
        moved.guard.restore(() => resolvedTarget, { preventScroll: true });
      }
      const cardEl = document.getElementById(`article-${moved.articleId}`);
      const openDetails = cardEl?.querySelector<HTMLDetailsElement>(
        '[data-article-overflow][open]',
      );
      if (openDetails && openDetails.contains(document.activeElement)) {
        const matchedArticle = untrack(() =>
          articles.find((item: Article) => item.id === moved.articleId),
        );
        openOverflowArticleId = moved.articleId;
        applyOverflowMenuLayout(
          moved.articleId,
          computeOverflowLayoutForDetails(openDetails, matchedArticle),
        );
      }
    }

    closeOpenOverflowMenus(document, {
      isRestoringScroll: untrack(() => isRestoringScroll),
      preserveFocusedMenu: true,
    });
    if (
      untrack(() => openOverflowArticleId) !== null &&
      !document.querySelector('[data-article-overflow][open]')
    ) {
      clearClosedOverflowMenuState();
    }
  }

  $effect.pre(() => {
    const nextIds = articleIds;
    if (!skipEffectFocusCapture && typeof document !== 'undefined') {
      if (previousArticleIds.length > 0) {
        const active =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        const activeCard = active?.closest<HTMLElement>('[data-article-id]');
        const activeId = activeCard?.dataset.articleId;
        if (activeId && !nextIds.includes(activeId)) {
          pendingMovedCardFocus = null;
          const departingMenu = activeCard?.querySelector<HTMLDetailsElement>(
            '[data-article-overflow][open]',
          );
          if (departingMenu) {
            closeDisclosureMenu(departingMenu, { focusSummary: false });
            departingMenu.open = false;
            departingMenu.removeAttribute('open');
            clearClosedOverflowMenuState(activeId);
          }
          const prevIdx = previousArticleIds.indexOf(activeId);
          pendingFocusRestoreIndex =
            prevIdx >= 0
              ? prevIdx
              : Math.max(
                  0,
                  untrack(() => focusedIndex),
                );
        } else if (activeId && active) {
          pendingMovedCardFocus = {
            articleId: activeId,
            control: captureArticleCardControl(active, document),
            guard: createFocusGuard(active, { doc: document }),
          };
        } else if (
          nextIds.length > 0 &&
          (isFocusWithin(() => emptyState) || isFocusWithin(() => sentinelEl))
        ) {
          pendingMovedCardFocus = null;
          pendingFocusRestoreIndex = 0;
        } else {
          pendingMovedCardFocus = null;
        }
      }
    }
    previousArticleIds = nextIds;
  });

  $effect(() => {
    const ids = articleIds;
    if (ids.length === 0) {
      focusedIndex = -1;
    } else if (focusedIndex >= ids.length) {
      focusedIndex = ids.length - 1;
    }
    if (typeof document === 'undefined') {
      return;
    }

    const movedFocus = pendingMovedCardFocus;
    pendingMovedCardFocus = null;
    syncMovedCardFocusAndMenus(movedFocus, ids);
    if (movedFocus) {
      void tick().then(() => {
        if (typeof document === 'undefined' || liveUpdatesDisposed) return;
        syncMovedCardFocusAndMenus(
          movedFocus,
          untrack(() => articleIds),
        );
      });
    }

    if (pendingFocusRestoreIndex === null) {
      return;
    }
    const targetIndex = pendingFocusRestoreIndex;
    const targetArticleId = pendingFocusRestoreArticleId;
    pendingFocusRestoreIndex = null;
    pendingFocusRestoreArticleId = null;
    void tick().then(() => {
      if (typeof document === 'undefined') return;
      const active = document.activeElement;
      const canRestore =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        !active.isConnected ||
        isFocusWithin(() => emptyState) ||
        isFocusWithin(() => sentinelEl);
      if (!canRestore) {
        return;
      }
      if (articles.length === 0) {
        if (showInfiniteScroll && (hasMore || loadingMore) && sentinelEl) {
          if (focusContentElement(sentinelEl, { preventScroll: true })) {
            pendingPaginationFocusGuard = createFocusGuard(() => sentinelEl);
          }
          maybeLoadMore();
          return;
        }
        focusContentElement(resolveEmptyStateFocusTarget(), {
          preventScroll: true,
        });
        return;
      }
      const matchedIndex = targetArticleId
        ? articles.findIndex((item: Article) => item.id === targetArticleId)
        : -1;
      const clampedIndex =
        matchedIndex >= 0
          ? matchedIndex
          : Math.max(0, Math.min(targetIndex, articles.length - 1));
      focusedIndex = clampedIndex;
      const nextArticle = articles[clampedIndex];
      if (nextArticle) {
        focusContentElement(findArticleCardAnchor(nextArticle.id), {
          preventScroll: true,
        });
      }
    });
  });

  // Keep the most recently rendered library available for a fast, private
  // offline reopen. The cache module bounds and account-scopes the records.
  $effect(() => {
    if (
      typeof window === 'undefined' ||
      !pageStore.data.sessionId ||
      savedOnly ||
      isHistoryView ||
      keepHiddenCards ||
      isBoostReview ||
      isSyntheticFallback ||
      articles.length === 0
    )
      return;
    const batch = articles
      .filter((article: Article) => !article.local_only)
      .slice(0, 150)
      .map(toOfflineArticle);
    if (batch.length === 0) return;
    void cacheArticles(offlineScope(), batch).catch((error) => {
      console.debug('Offline article cache unavailable', error);
    });
  });

  $effect(() => {
    if (typeof window === 'undefined' || queuePagination === undefined) return;
    const activeOrigin = currentStreamOrigin();
    void articles.length;
    void queuePagination;
    try {
      const raw = sessionStorage.getItem(READER_QUEUE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { source?: unknown } | null;
      if (validateStreamOrigin(parsed?.source) === activeOrigin) {
        writeReaderQueue();
      }
    } catch {
      // Ignore storage access errors.
    }
  });

  function cardTriageActions(article: Article) {
    return getCardTriageActions(article, {
      savedOnly,
      historyOnly: isHistoryView,
      allowOpenHiddenHide: !allowHiddenInStream,
      feedbackMode,
    });
  }

  function snoozeArticle(articleId: string, preset: ArticleSnoozePreset) {
    const snoozedUntil = preset.resolveTimestamp();
    const toastMessage = `Snoozed until ${formatArticleSnoozedUntil(snoozedUntil)}`;
    void interact(articleId, 'snooze', { snoozedUntil, toastMessage });
  }

  function unsnoozeArticle(articleId: string) {
    void interact(articleId, 'unsnooze');
  }

  async function interact(
    articleId: string,
    requestedType: InteractionType,
    options: {
      snoozedUntil?: number | null;
      toastMessage?: string;
      keepInStream?: boolean;
    } = {},
  ) {
    if (pendingArticleIds[articleId]) return;
    const articleIndex = articles.findIndex((a: Article) => a.id === articleId);
    const previousArticle = articleIndex >= 0 ? articles[articleIndex] : null;
    const available = previousArticle
      ? cardTriageActions(previousArticle)
      : null;
    const isCardRejected = Boolean(
      previousArticle?.rejected || previousArticle?.thumbs_down,
    );
    const effectiveRemoveOnUnsave = Boolean(savedOnly || removeOnUnsave);
    const type: InteractionType =
      requestedType === 'save' && (savedOnly || previousArticle?.saved)
        ? 'unsave'
        : (requestedType === 'thumbs_up' && previousArticle?.thumbs_up) ||
            (requestedType === 'boost' &&
              (previousArticle?.thumbs_up || previousArticle?.boosted))
          ? 'unthumbs_up'
          : requestedType === 'hide' && available?.canRestore
            ? isCardRejected
              ? 'restore'
              : 'unhide'
            : requestedType;

    if (available) {
      if (
        (type === 'hide' && !available.canHide) ||
        ((type === 'restore' || type === 'unhide') && !available.canRestore) ||
        (type === 'thumbs_down' && !available.canDislike) ||
        (type === 'boost' && !available.canBoost)
      ) {
        return;
      }
    }

    if (type === 'unread') {
      manuallyUnreadArticleIds.add(articleId);
      cancelPendingScrollRead(articleId);
      scrollMarkedReadIds.delete(articleId);
    } else if (type === 'read') {
      cancelPendingScrollRead(articleId);
      manuallyUnreadArticleIds.delete(articleId);
    }

    pendingArticleIds = { ...pendingArticleIds, [articleId]: true };

    const isReaction =
      type === 'thumbs_up' ||
      type === 'unthumbs_up' ||
      type === 'thumbs_down' ||
      type === 'boost';
    const needsVisibilityContext =
      isReaction ||
      type === 'save' ||
      type === 'hide' ||
      type === 'unhide' ||
      type === 'restore';
    const visibleArticleIds = needsVisibilityContext
      ? getVisibleArticleContext(articleId)
      : undefined;
    const clusterTargetIds =
      previousArticle?.clusterMembers?.length &&
      CLUSTER_PROPAGATED_ACTIONS.has(type)
        ? Array.from(
            new Set([
              articleId,
              ...previousArticle.clusterMembers.map((member) => member.id),
            ]),
          )
        : undefined;
    const baseNextArticle = previousArticle
      ? applyTriageActionToArticle(previousArticle, type, {
          snoozedUntil: options.snoozedUntil,
        })
      : null;
    const nextArticle =
      baseNextArticle &&
      baseNextArticle.clusterMembers?.length &&
      (type === 'read' || type === 'unread')
        ? {
            ...baseNextArticle,
            clusterMembers: baseNextArticle.clusterMembers.map((member) => ({
              ...member,
              read: type === 'read',
            })),
          }
        : baseNextArticle;
    const shouldRemove = options.keepInStream
      ? false
      : nextArticle && matchesArticleFilter
        ? !matchesArticleFilter(nextArticle)
        : shouldRemoveArticleFromStream(type, {
            unreadOnly: isUnreadOnlyView,
            savedOnly,
            historyOnly: isHistoryView,
            removeOnUnsave: effectiveRemoveOnUnsave,
            removeOnRestore,
            keepHiddenCards,
          }) ||
          (!savedOnly &&
            !isHistoryView &&
            !keepHiddenCards &&
            (type === 'restore' || type === 'unhide'));

    let removedOptimistically = false;
    let removalFocusGuard: FocusGuard | null = null;
    let inPlaceOrigin: HTMLElement | null = null;
    let inPlaceControl: ArticleCardControlDescriptor | null = null;
    let inPlaceFocusGuard: FocusGuard | null = null;
    const restoreInPlaceFocus = async (onlyIfLost = false) => {
      if (
        !inPlaceFocusGuard?.hadFocus ||
        removedOptimistically ||
        typeof document === 'undefined'
      ) {
        return;
      }
      await tick();
      if (typeof document === 'undefined') return;
      if (
        onlyIfLost &&
        !isBodyOrMissingFocus(document.activeElement, document)
      ) {
        return;
      }
      inPlaceFocusGuard.restore(
        [
          () => (inPlaceOrigin?.isConnected ? inPlaceOrigin : null),
          () => findArticleCardControl(articleId, inPlaceControl, document),
          () => findArticleCardAnchor(articleId, document),
        ],
        { preventScroll: true },
      );
    };
    if (shouldRemove && previousArticle) {
      removedOptimistically = true;
      const card = document.getElementById(`article-${articleId}`);
      removalFocusGuard = card ? createFocusGuard(card) : null;
      if (removalFocusGuard?.hadFocus) {
        skipEffectFocusCapture = true;
      }
      try {
        articles = articles.filter((a: Article) => a.id !== articleId);
      } finally {
        skipEffectFocusCapture = false;
      }
      if (liveOnlyArticleIds.has(articleId)) {
        onLiveArticleVisibilityChanged?.(articleId, false);
      } else if (!previousArticle.local_only) {
        onSnapshotCountDelta?.(-1);
      }
      if (removalFocusGuard?.hadFocus) {
        await tick();
        restoreFocusAfterCardRemoval(removalFocusGuard, articleIndex);
      }
    } else if (nextArticle) {
      const card = document.getElementById(`article-${articleId}`);
      const activeEl =
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (card && activeEl && card.contains(activeEl)) {
        inPlaceOrigin = activeEl;
        inPlaceControl = captureArticleCardControl(activeEl, document);
        inPlaceFocusGuard = createFocusGuard(activeEl, { doc: document });
      }
      if (inPlaceFocusGuard?.hadFocus) {
        skipEffectFocusCapture = true;
      }
      try {
        articles = articles.map((item: Article) =>
          item.id === articleId ? nextArticle : item,
        );
      } finally {
        skipEffectFocusCapture = false;
      }
    }

    try {
      const cacheSnapshot =
        nextArticle &&
        (type === 'save' ||
          type === 'thumbs_up' ||
          type === 'boost' ||
          type === 'restore' ||
          type === 'unhide')
          ? toOfflineArticle(nextArticle)
          : undefined;
      const previousSnapshot = previousArticle
        ? toOfflineArticle(previousArticle)
        : undefined;
      const result = await executeArticleTriage({
        articleId,
        ...(clusterTargetIds ? { articleIds: clusterTargetIds } : {}),
        action: type,
        ...(type === 'snooze' && options.snoozedUntil !== undefined
          ? { snoozedUntil: options.snoozedUntil }
          : {}),
        ...(options.toastMessage ? { toastMessage: options.toastMessage } : {}),
        scope: offlineScope(),
        visibleArticleIds,
        cacheSnapshot,
        previousSnapshot,
        onUndo: previousArticle
          ? async () => {
              void cacheArticles(offlineScope(), [
                toOfflineArticle(previousArticle),
              ]).catch(() => undefined);
              if (liveUpdatesDisposed) return;
              const toastActionFocused = isToastActionFocused();
              const focusInInterimRegion =
                isFocusWithin(() => emptyState) ||
                isFocusWithin(() => sentinelEl);
              const undoFocusGuard =
                toastActionFocused &&
                document.activeElement instanceof HTMLElement
                  ? createFocusGuard(document.activeElement)
                  : focusInInterimRegion
                    ? createFocusGuard([() => emptyState, () => sentinelEl])
                    : removalFocusGuard?.shouldRestore()
                      ? removalFocusGuard
                      : null;
              if (undoFocusGuard === pendingPaginationFocusGuard) {
                pendingPaginationFocusGuard = null;
              }
              const currentIndex = articles.findIndex(
                (item: Article) => item.id === articleId,
              );
              const next = [...articles];
              if (currentIndex >= 0) next[currentIndex] = previousArticle;
              else
                next.splice(
                  Math.min(articleIndex, next.length),
                  0,
                  previousArticle,
                );
              if (undoFocusGuard) {
                skipEffectFocusCapture = true;
              }
              try {
                articles = next;
              } finally {
                skipEffectFocusCapture = false;
              }
              if (removedOptimistically) {
                removedOptimistically = false;
                if (liveOnlyArticleIds.has(articleId)) {
                  onLiveArticleVisibilityChanged?.(articleId, true);
                } else if (!previousArticle.local_only) {
                  onSnapshotCountDelta?.(1);
                }
              }
              if (undoFocusGuard) {
                await tick();
                const restoredIdx = articles.findIndex(
                  (item: Article) => item.id === articleId,
                );
                if (restoredIdx >= 0) {
                  focusedIndex = restoredIdx;
                }
                undoFocusGuard.restore(() => findArticleCardAnchor(articleId), {
                  preventScroll: true,
                });
              }
            }
          : undefined,
      });

      if (result.mode === 'online' && result.after) {
        const after = result.after;
        const reconciledArticle: Article | null = previousArticle
          ? {
              ...(nextArticle ?? previousArticle),
              read: after.read,
              saved: after.saved,
              hidden: after.hidden,
              thumbs_up: after.thumbsUp,
              thumbs_down: after.thumbsDown,
              ...(previousArticle.rejected !== undefined
                ? { rejected: after.thumbsDown }
                : {}),
              ...(after.boosted !== undefined
                ? { boosted: after.boosted }
                : {}),
              ...(!after.hidden
                ? { hide_on_open: false, hide_reason: null }
                : {}),
              ...(!after.read && 'read_at' in previousArticle
                ? { read_at: null }
                : {}),
              ...(previousArticle.clusterMembers?.length &&
              (type === 'read' || type === 'unread')
                ? {
                    clusterMembers: previousArticle.clusterMembers.map(
                      (member) => ({
                        ...member,
                        read: after.read,
                      }),
                    ),
                  }
                : {}),
            }
          : null;
        if (!removedOptimistically && reconciledArticle) {
          if (
            !options.keepInStream &&
            matchesArticleFilter &&
            !matchesArticleFilter(reconciledArticle)
          ) {
            removedOptimistically = true;
            const postCard = document.getElementById(`article-${articleId}`);
            removalFocusGuard = postCard ? createFocusGuard(postCard) : null;
            if (removalFocusGuard?.hadFocus) {
              skipEffectFocusCapture = true;
            }
            try {
              articles = articles.filter(
                (item: Article) => item.id !== articleId,
              );
            } finally {
              skipEffectFocusCapture = false;
            }
            if (liveOnlyArticleIds.has(articleId)) {
              onLiveArticleVisibilityChanged?.(articleId, false);
            } else if (!previousArticle?.local_only) {
              onSnapshotCountDelta?.(-1);
            }
            if (removalFocusGuard?.hadFocus) {
              await tick();
              restoreFocusAfterCardRemoval(removalFocusGuard, articleIndex);
            }
          } else {
            articles = articles.map((item: Article) =>
              item.id === articleId ? reconciledArticle : item,
            );
            await restoreInPlaceFocus(true);
          }
        }
        if (
          cacheSnapshot &&
          (cacheSnapshot.hidden !== after.hidden ||
            cacheSnapshot.read !== after.read ||
            cacheSnapshot.saved !== after.saved ||
            cacheSnapshot.thumbs_up !== after.thumbsUp ||
            cacheSnapshot.thumbs_down !== after.thumbsDown ||
            (after.boosted !== undefined &&
              cacheSnapshot.boosted !== after.boosted))
        ) {
          void cacheArticles(offlineScope(), [
            {
              ...cacheSnapshot,
              read: after.read,
              saved: after.saved,
              hidden: after.hidden,
              thumbs_up: after.thumbsUp,
              thumbs_down: after.thumbsDown,
              ...(cacheSnapshot.rejected !== undefined
                ? { rejected: after.thumbsDown }
                : {}),
              ...(after.boosted !== undefined
                ? { boosted: after.boosted }
                : {}),
            },
          ]).catch(() => undefined);
        }
      }
    } catch (err) {
      if (previousArticle) {
        if (removedOptimistically) {
          removedOptimistically = false;
          if (removalFocusGuard === pendingPaginationFocusGuard) {
            pendingPaginationFocusGuard = null;
          }
          const shouldRestoreRollbackFocus =
            Boolean(removalFocusGuard?.shouldRestore()) &&
            (articles.length === 0 ||
              isFocusWithin(() => emptyState) ||
              isFocusWithin(() => sentinelEl) ||
              document.activeElement === document.body);
          if (!articles.some((a: Article) => a.id === articleId)) {
            const next = [...articles];
            next.splice(
              Math.min(articleIndex, next.length),
              0,
              previousArticle,
            );
            if (shouldRestoreRollbackFocus) {
              skipEffectFocusCapture = true;
            }
            try {
              articles = next;
            } finally {
              skipEffectFocusCapture = false;
            }
          }
          if (liveOnlyArticleIds.has(articleId)) {
            onLiveArticleVisibilityChanged?.(articleId, true);
          } else if (!previousArticle.local_only) {
            onSnapshotCountDelta?.(1);
          }
          if (shouldRestoreRollbackFocus && removalFocusGuard) {
            await tick();
            const restoredIdx = articles.findIndex(
              (item: Article) => item.id === articleId,
            );
            if (restoredIdx >= 0) {
              focusedIndex = restoredIdx;
            }
            removalFocusGuard.restore(() => findArticleCardAnchor(articleId), {
              preventScroll: true,
            });
          }
        } else {
          articles = articles.map((item: Article) =>
            item.id === articleId ? previousArticle : item,
          );
          await restoreInPlaceFocus(true);
        }
      }
      if (!isUnauthorizedError(err)) {
        console.error('Action failed', err);
        addToast(resolveTriageErrorToastMessage(err, 'Action failed'), 'error');
      }
    } finally {
      const { [articleId]: _pending, ...rest } = pendingArticleIds;
      pendingArticleIds = rest;
      if (removedOptimistically) {
        void tick().then(maybeLoadMore);
      } else if (inPlaceFocusGuard?.hadFocus) {
        await restoreInPlaceFocus(true);
      }
    }
  }

  async function markPositionalAsRead(
    anchorArticleId: string,
    direction: PositionalDirection,
  ) {
    const targetIds = selectPositionalUnreadArticleIds(
      articles,
      anchorArticleId,
      direction,
      pendingArticleIds,
    );
    if (targetIds.length === 0) {
      addToast(
        direction === 'above'
          ? 'No unread articles above'
          : 'No unread articles below',
        'info',
      );
      return;
    }

    const targetIdSet = new SvelteSet<string>(targetIds);
    const effectiveRemoveOnUnsave = Boolean(savedOnly || removeOnUnsave);
    const previousEntries: Array<{
      article: Article;
      index: number;
      nextArticle: Article;
      targetedClusterMemberIds: string[];
    }> = [];
    const previousSnapshots = new SvelteMap<string, OfflineArticle>();
    const removedIds = new SvelteSet<string>();
    const updatedById = new SvelteMap<string, Article>();

    for (let idx = 0; idx < articles.length; idx += 1) {
      const item = articles[idx];
      if (!item) continue;
      const representativeTargeted = targetIdSet.has(item.id);
      const targetedClusterMemberIds: string[] = [];
      if (item.clusterMembers?.length) {
        for (const member of item.clusterMembers) {
          if (member.id !== item.id && targetIdSet.has(member.id)) {
            targetedClusterMemberIds.push(member.id);
          }
        }
      }
      if (!representativeTargeted && targetedClusterMemberIds.length === 0) {
        continue;
      }
      const baseNextArticle = representativeTargeted
        ? applyTriageActionToArticle(item, 'read')
        : item;
      const targetedMemberIdSet = new SvelteSet<string>(
        targetedClusterMemberIds,
      );
      const nextArticle: Article =
        baseNextArticle.clusterMembers?.length && targetedMemberIdSet.size > 0
          ? {
              ...baseNextArticle,
              clusterMembers: baseNextArticle.clusterMembers.map((member) =>
                targetedMemberIdSet.has(member.id)
                  ? { ...member, read: true }
                  : member,
              ),
            }
          : baseNextArticle;
      previousEntries.push({
        article: item,
        index: idx,
        nextArticle,
        targetedClusterMemberIds,
      });
      if (representativeTargeted) {
        previousSnapshots.set(item.id, toOfflineArticle(item));
      }
      const shouldRemove = matchesArticleFilter
        ? !matchesArticleFilter(nextArticle)
        : shouldRemoveArticleFromStream('read', {
            unreadOnly: isUnreadOnlyView,
            savedOnly,
            historyOnly: isHistoryView,
            removeOnUnsave: effectiveRemoveOnUnsave,
            removeOnRestore,
            keepHiddenCards,
          });
      if (shouldRemove) {
        removedIds.add(item.id);
      } else {
        updatedById.set(item.id, nextArticle);
      }
    }

    if (previousEntries.length === 0) return;

    const nextPending: Record<string, boolean> = { ...pendingArticleIds };
    for (const id of targetIds) {
      nextPending[id] = true;
    }
    pendingArticleIds = nextPending;

    const anchorCard =
      typeof document !== 'undefined'
        ? document.getElementById(`article-${anchorArticleId}`)
        : null;
    const anchorFocusGuard = anchorCard ? createFocusGuard(anchorCard) : null;
    const hadRemovals = removedIds.size > 0;

    skipEffectFocusCapture = true;
    try {
      articles = articles.reduce<Article[]>((acc, item) => {
        if (removedIds.has(item.id)) return acc;
        const updated = updatedById.get(item.id);
        acc.push(updated ?? item);
        return acc;
      }, []);
    } finally {
      skipEffectFocusCapture = false;
    }

    const nextAnchorIndex = articles.findIndex(
      (item: Article) => item.id === anchorArticleId,
    );
    if (nextAnchorIndex >= 0) {
      focusedIndex = nextAnchorIndex;
    }

    let snapshotRemovedCount = 0;
    for (const entry of previousEntries) {
      if (!removedIds.has(entry.article.id)) continue;
      if (liveOnlyArticleIds.has(entry.article.id)) {
        onLiveArticleVisibilityChanged?.(entry.article.id, false);
      } else if (!entry.article.local_only) {
        snapshotRemovedCount += 1;
      }
    }
    if (snapshotRemovedCount > 0) {
      onSnapshotCountDelta?.(-snapshotRemovedCount);
    }

    if (anchorFocusGuard?.hadFocus) {
      await tick();
      if (
        typeof document !== 'undefined' &&
        isBodyOrMissingFocus(document.activeElement, document)
      ) {
        anchorFocusGuard.restore(() => findArticleCardAnchor(anchorArticleId), {
          preventScroll: true,
        });
      }
    }

    const restoreBatchEntries = async (
      idsToRestore?: string[],
      options?: { updateCache?: boolean; isUndo?: boolean },
    ) => {
      const filterSet = idsToRestore
        ? new SvelteSet<string>(idsToRestore)
        : null;
      const entriesToRestore = previousEntries
        .map((entry) => {
          const restoreRepresentative =
            !filterSet || filterSet.has(entry.article.id);
          const restoredMemberIdSet = new SvelteSet<string>(
            entry.targetedClusterMemberIds.filter(
              (id) => !filterSet || filterSet.has(id),
            ),
          );
          if (!restoreRepresentative && restoredMemberIdSet.size === 0) {
            return null;
          }
          return { entry, restoreRepresentative, restoredMemberIdSet };
        })
        .filter(
          (
            item,
          ): item is {
            entry: (typeof previousEntries)[number];
            restoreRepresentative: boolean;
            restoredMemberIdSet: SvelteSet<string>;
          } => item !== null,
        );
      if (entriesToRestore.length === 0) return;

      const buildRestoredArticle = (
        entry: (typeof previousEntries)[number],
        restoreRepresentative: boolean,
        restoredMemberIdSet: SvelteSet<string>,
        currentArticle: Article | undefined,
      ): Article => {
        const baseArticle = restoreRepresentative
          ? entry.article
          : (currentArticle ?? entry.nextArticle);
        if (!baseArticle.clusterMembers?.length) return baseArticle;
        const previousMembersById = new SvelteMap<string, ClusterMember>(
          (entry.article.clusterMembers ?? []).map((member) => [
            member.id,
            member,
          ]),
        );
        const currentMembersById = new SvelteMap<string, ClusterMember>(
          (
            currentArticle?.clusterMembers ??
            entry.nextArticle.clusterMembers ??
            []
          ).map((member) => [member.id, member]),
        );
        return {
          ...baseArticle,
          clusterMembers: baseArticle.clusterMembers.map((member) => {
            if (restoredMemberIdSet.has(member.id)) {
              const prevMember = previousMembersById.get(member.id);
              return prevMember
                ? { ...member, read: prevMember.read }
                : { ...member, read: false };
            }
            const currentMember = currentMembersById.get(member.id);
            return currentMember
              ? { ...member, read: currentMember.read }
              : member;
          }),
        };
      };

      const currentArticlesById = new SvelteMap<string, Article>(
        articles.map((item: Article) => [item.id, item]),
      );
      if (options?.updateCache) {
        const cacheSnapshots: OfflineArticle[] = [];
        const restoredTopLevelIds = new SvelteSet<string>();
        const restoredPairs: Array<{
          restoredArticle: Article;
          restoredMemberIdSet: SvelteSet<string>;
        }> = [];
        for (const item of entriesToRestore) {
          const restoredArticle = buildRestoredArticle(
            item.entry,
            item.restoreRepresentative,
            item.restoredMemberIdSet,
            currentArticlesById.get(item.entry.article.id),
          );
          cacheSnapshots.push(toOfflineArticle(restoredArticle));
          restoredTopLevelIds.add(restoredArticle.id);
          restoredPairs.push({
            restoredArticle,
            restoredMemberIdSet: item.restoredMemberIdSet,
          });
        }
        const restoredMemberMutations: Array<{
          articleId: string;
          type: 'read' | 'unread';
        }> = [];
        const seenMemberIds = new SvelteSet<string>();
        for (const { restoredArticle, restoredMemberIdSet } of restoredPairs) {
          for (const member of restoredArticle.clusterMembers ?? []) {
            if (
              restoredMemberIdSet.has(member.id) &&
              !restoredTopLevelIds.has(member.id) &&
              !seenMemberIds.has(member.id)
            ) {
              seenMemberIds.add(member.id);
              restoredMemberMutations.push({
                articleId: member.id,
                type: member.read ? 'read' : 'unread',
              });
            }
          }
        }
        if (cacheSnapshots.length > 0) {
          void cacheArticles(offlineScope(), cacheSnapshots).catch(
            () => undefined,
          );
        }
        if (restoredMemberMutations.length > 0) {
          void applyMutationsToCachedArticles(
            offlineScope(),
            restoredMemberMutations,
          ).catch(() => undefined);
        }
      }
      if (liveUpdatesDisposed) return;

      const toastActionFocused = isToastActionFocused();
      const focusInInterimRegion =
        isFocusWithin(() => emptyState) || isFocusWithin(() => sentinelEl);
      const restoreFocusGuard =
        options?.isUndo &&
        toastActionFocused &&
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement
          ? createFocusGuard(document.activeElement)
          : focusInInterimRegion
            ? createFocusGuard([() => emptyState, () => sentinelEl])
            : anchorFocusGuard?.shouldRestore()
              ? anchorFocusGuard
              : null;

      const next = [...articles];
      const sortedEntries = [...entriesToRestore].sort(
        (a, b) => a.entry.index - b.entry.index,
      );
      let snapshotRestoredCount = 0;
      let changedArticles = false;

      for (const {
        entry,
        restoreRepresentative,
        restoredMemberIdSet,
      } of sortedEntries) {
        const existingIdx = next.findIndex(
          (item: Article) => item.id === entry.article.id,
        );
        if (existingIdx >= 0) {
          next[existingIdx] = buildRestoredArticle(
            entry,
            restoreRepresentative,
            restoredMemberIdSet,
            next[existingIdx],
          );
          changedArticles = true;
        } else if (restoreRepresentative || restoredMemberIdSet.size > 0) {
          const maxInsertIdx =
            direction === 'above'
              ? (() => {
                  const anchorIdx = next.findIndex(
                    (item: Article) => item.id === anchorArticleId,
                  );
                  return anchorIdx >= 0 ? anchorIdx : next.length;
                })()
              : next.length;
          const restoredArticle = buildRestoredArticle(
            entry,
            restoreRepresentative,
            restoredMemberIdSet,
            undefined,
          );
          next.splice(Math.min(entry.index, maxInsertIdx), 0, restoredArticle);
          changedArticles = true;
        }
        if (removedIds.has(entry.article.id)) {
          removedIds.delete(entry.article.id);
          if (liveOnlyArticleIds.has(entry.article.id)) {
            onLiveArticleVisibilityChanged?.(entry.article.id, true);
          } else if (!entry.article.local_only) {
            snapshotRestoredCount += 1;
          }
        }
      }

      if (!changedArticles) return;

      if (restoreFocusGuard) {
        skipEffectFocusCapture = true;
      }
      try {
        articles = next;
      } finally {
        skipEffectFocusCapture = false;
      }

      if (snapshotRestoredCount > 0) {
        onSnapshotCountDelta?.(snapshotRestoredCount);
      }

      const restoredAnchorIdx = articles.findIndex(
        (item: Article) => item.id === anchorArticleId,
      );
      if (restoredAnchorIdx >= 0) {
        focusedIndex = restoredAnchorIdx;
      }

      if (restoreFocusGuard) {
        await tick();
        const fallbackFocusId =
          restoredAnchorIdx >= 0
            ? anchorArticleId
            : sortedEntries[0]?.entry.article.id;
        if (fallbackFocusId) {
          restoreFocusGuard.restore(
            () => findArticleCardAnchor(fallbackFocusId),
            { preventScroll: true },
          );
        }
      }
    };

    const reconcileAfterStates = (
      afterByArticleId: Awaited<
        ReturnType<typeof executeBatchReadTriage>
      >['afterByArticleId'],
    ) => {
      if (Object.keys(afterByArticleId).length === 0) return;
      articles = articles.map((item: Article) => {
        const after = afterByArticleId[item.id];
        const hasClusterAfter = Boolean(
          item.clusterMembers?.some((member) => afterByArticleId[member.id]),
        );
        if (!after && !hasClusterAfter) return item;
        const nextClusterMembers = item.clusterMembers?.length
          ? item.clusterMembers.map((member) => {
              const memberAfter = afterByArticleId[member.id];
              return memberAfter
                ? { ...member, read: memberAfter.read }
                : member;
            })
          : item.clusterMembers;
        if (!after) {
          return {
            ...item,
            clusterMembers: nextClusterMembers,
          };
        }
        return {
          ...item,
          read: after.read,
          saved: after.saved,
          hidden: after.hidden,
          thumbs_up: after.thumbsUp,
          thumbs_down: after.thumbsDown,
          ...(item.rejected !== undefined
            ? { rejected: after.thumbsDown }
            : {}),
          ...(after.boosted !== undefined ? { boosted: after.boosted } : {}),
          ...(!after.hidden ? { hide_on_open: false, hide_reason: null } : {}),
          ...(nextClusterMembers ? { clusterMembers: nextClusterMembers } : {}),
        };
      });
    };

    try {
      const result = await executeBatchReadTriage({
        articleIds: targetIds,
        scope: offlineScope(),
        previousSnapshots,
        onUndo: async (restoredIds) => {
          await restoreBatchEntries(restoredIds, {
            updateCache: true,
            isUndo: true,
          });
        },
      });

      reconcileAfterStates(result.afterByArticleId);
    } catch (err) {
      const committedSet =
        err instanceof BatchReadTriageError &&
        err.committedArticleIds.length > 0
          ? new SvelteSet<string>(err.committedArticleIds)
          : null;
      const rollbackIds = committedSet
        ? targetIds.filter((id) => !committedSet.has(id))
        : targetIds;
      await restoreBatchEntries(rollbackIds, {
        updateCache: false,
        isUndo: false,
      });
      if (err instanceof BatchReadTriageError && committedSet) {
        reconcileAfterStates(err.afterByArticleId);
      }
      if (
        !isUnauthorizedError(err) &&
        !(err instanceof BatchReadTriageError && err.toastShown)
      ) {
        console.error('Batch mark as read failed', err);
        addToast(resolveTriageErrorToastMessage(err, 'Action failed'), 'error');
      }
    } finally {
      const remainingPending: Record<string, boolean> = {};
      for (const [id, value] of Object.entries(pendingArticleIds)) {
        if (!targetIdSet.has(id)) {
          remainingPending[id] = value;
        }
      }
      pendingArticleIds = remainingPending;
      if (hadRemovals) {
        void tick().then(maybeLoadMore);
      }
    }
  }

  function syncFocusedIndexFromDom(): void {
    const active =
      typeof document !== 'undefined' &&
      document.activeElement instanceof Element
        ? document.activeElement
        : null;
    const cardEl = active?.closest<HTMLElement>('[data-article-id]');
    const activeId = cardEl?.dataset.articleId;
    if (!activeId) return;
    const domIndex = articleIds.indexOf(activeId);
    if (domIndex >= 0) {
      focusedIndex = domIndex;
    }
  }

  function focusArticleCardLink(articleId: string): void {
    if (typeof document === 'undefined') return;
    document
      .getElementById(`article-${articleId}`)
      ?.querySelector<HTMLElement>('a.article-card-link')
      ?.focus({ preventScroll: true });
  }

  async function openFocusedCardSnoozeMenu(article: Article): Promise<boolean> {
    if (typeof document === 'undefined') return false;
    const card = document.getElementById(`article-${article.id}`);
    const details = card?.querySelector<HTMLDetailsElement>(
      '[data-article-overflow]',
    );
    if (!details) return false;

    armOverflowFocusScrollGuard();
    closeOpenOverflowMenus(document, {
      except: details,
      restoreFocusSummary: false,
    });
    document
      .querySelectorAll<HTMLDetailsElement>('[data-article-overflow][open]')
      .forEach((other) => {
        if (other !== details) {
          closeDisclosureMenu(other, { focusSummary: false });
        }
      });

    overflowRestoreCardFocusId = article.id;
    details.open = true;
    details.setAttribute('open', '');
    openOverflowArticleId = article.id;
    applyOverflowMenuLayout(
      article.id,
      computeOverflowLayoutForDetails(details, article),
    );

    await tick();
    details
      .querySelector<HTMLButtonElement>(
        '[data-article-snooze-menu] button:not(:disabled)',
      )
      ?.focus({ preventScroll: true });
    return true;
  }

  function handleCloseMenu(menu: unknown): void {
    if (!(menu instanceof Element) || typeof document === 'undefined') return;
    const active = document.activeElement;
    const focusWasInside = Boolean(active && menu.contains(active));
    overflowRestoreCardFocusId = null;
    closeDisclosureMenu(menu, { focusSummary: false });
    overflowDismissalGuard.reset();
    lastOverflowFocusGuardAt = null;
    if (openOverflowArticleId !== null) {
      openOverflowArticleId = null;
      overflowMenuPlacements = {};
      overflowMenuMaxHeights = {};
    }
    if (focusWasInside) {
      menu
        .closest('article')
        ?.querySelector<HTMLElement>('a.article-card-link')
        ?.focus({ preventScroll: true });
    }
  }

  function handleShortcut(e: ShortcutKeyEvent): boolean {
    const allowRepeat = !e.shiftKey && (e.key === 'j' || e.key === 'k');
    if (!canTriggerSingleKeyShortcut(e, { allowRepeat })) {
      return false;
    }

    syncFocusedIndexFromDom();

    if (e.shiftKey) {
      if ((e.key === 'A' || e.key === 'a') && onMarkAllRead) {
        e.preventDefault();
        onMarkAllRead();
        return true;
      }
      if (focusedIndex < 0 || !articles[focusedIndex]) {
        return false;
      }
      const focusedArticle = articles[focusedIndex];
      if (e.key === 'S' || e.key === 's') {
        e.preventDefault();
        void sendArticleToExternalService(focusedArticle);
        return true;
      }
      if (e.key === 'K' || e.key === 'k') {
        e.preventDefault();
        void markPositionalAsRead(focusedArticle.id, 'above');
        return true;
      }
      if (e.key === 'J' || e.key === 'j') {
        e.preventDefault();
        void markPositionalAsRead(focusedArticle.id, 'below');
        return true;
      }
      return false;
    }

    if (e.key === ' ') {
      const targetEl =
        e.target instanceof Element
          ? e.target
          : typeof document !== 'undefined' &&
              document.activeElement instanceof Element
            ? document.activeElement
            : null;
      const cardLink = targetEl?.closest('a.article-card-link');
      const cardEl = cardLink?.closest<HTMLElement>('[data-article-id]');
      const cardId = cardEl?.dataset.articleId;
      const targetArticle = cardId
        ? articles.find((item: Article) => item.id === cardId)
        : undefined;
      if (!targetArticle) return false;
      e.preventDefault();
      void openArticle(targetArticle);
      return true;
    }

    if (e.key === 'j' || e.key === 'k') {
      if (articleIds.length === 0) return false;
      e.preventDefault();
      if (focusedIndex < 0) {
        focusedIndex = 0;
      } else {
        const direction = e.key === 'j' ? 1 : -1;
        focusedIndex = Math.max(
          0,
          Math.min(focusedIndex + direction, articleIds.length - 1),
        );
      }
      const card = document.getElementById(
        `article-${articleIds[focusedIndex]}`,
      );
      card
        ?.querySelector<HTMLElement>('a.article-card-link')
        ?.focus({ preventScroll: true });
      card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return true;
    }

    if (focusedIndex < 0 || !articles[focusedIndex]) {
      return false;
    }

    const focusedArticle = articles[focusedIndex];
    if (e.key === 'e') {
      e.preventDefault();
      void toggleArticleExpanded(focusedArticle);
      return true;
    }
    if (e.key === 'o') {
      e.preventDefault();
      void openArticle(focusedArticle);
      return true;
    }
    if (e.key === 'b') {
      e.preventDefault();
      void openArticle(focusedArticle, { forceTab: true, backgroundTab: true });
      return true;
    }
    if (e.key === 'v') {
      e.preventDefault();
      void openArticle(focusedArticle, { forceTab: true });
      return true;
    }
    if (e.key === 'c') {
      const targetDiscussionHref = resolveMergedDiscussionUrl(focusedArticle);
      if (!targetDiscussionHref) return false;
      e.preventDefault();
      window.open(targetDiscussionHref, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (e.key === 't') {
      if (
        !enableTagging ||
        isSyntheticFallback ||
        browserOffline ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        return false;
      }
      const editor = tagEditorsByArticleId[focusedArticle.id];
      if (!editor) return false;
      e.preventDefault();
      void editor.openEditor({ scrollIntoView: true });
      return true;
    }
    if (e.key === 'z') {
      const card =
        typeof document !== 'undefined'
          ? document.getElementById(`article-${focusedArticle.id}`)
          : null;
      if (!card?.querySelector('[data-article-overflow]')) {
        return false;
      }
      e.preventDefault();
      void openFocusedCardSnoozeMenu(focusedArticle);
      return true;
    }
    if (e.key === 'h') {
      const actions = cardTriageActions(focusedArticle);
      if (!actions.canHide && !actions.canRestore) return false;
      e.preventDefault();
      void interact(focusedArticle.id, 'hide');
      return true;
    }
    if (e.key === 's') {
      e.preventDefault();
      void interact(focusedArticle.id, 'save');
      return true;
    }
    if (e.key === 'm') {
      e.preventDefault();
      void interact(focusedArticle.id, focusedArticle.read ? 'unread' : 'read');
      return true;
    }
    if (e.key === 'l') {
      e.preventDefault();
      void interact(focusedArticle.id, isBoostReview ? 'boost' : 'thumbs_up');
      return true;
    }
    if (e.key === 'x') {
      if (!cardTriageActions(focusedArticle).canDislike) return false;
      e.preventDefault();
      void interact(focusedArticle.id, 'thumbs_down');
      return true;
    }
    return false;
  }

  async function shareArticle(article: Article) {
    await shareArticleLink(
      { title: article.title, url: articleExternalHref(article) },
      'Link copied',
    );
  }

  function currentStreamOrigin(): string {
    if (streamOrigin) {
      return validateStreamOrigin(streamOrigin) ?? '/';
    }
    return (
      validateStreamOrigin(
        `${pageStore.url.pathname}${pageStore.url.search}`,
      ) ?? '/'
    );
  }

  function currentQueuePagination(): ReaderQueuePagination | null {
    if (queuePagination !== undefined) {
      return queuePagination;
    }
    if (!showInfiniteScroll) {
      return null;
    }
    return {
      kind: 'articles',
      nextCursor: hasMore ? nextCursor : null,
      limit: 25,
      ...(initialPage > 1 ? { initialPage } : {}),
      page: Math.max(1, page, initialPage),
      feedId,
      params: { ...loadMoreSearchParams },
    };
  }

  function writeReaderQueue(): ReaderQueue | null {
    if (suppressStorageWrites) return null;
    try {
      const queue = normalizeReaderQueue({
        ids: articles
          .filter((item: Article) => !item.local_only)
          .map((item: Article) => item.id),
        source: currentStreamOrigin(),
        scope: offlineScope(),
        pagination: currentQueuePagination(),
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

  function articleMode(article: Article): string {
    return article.feed_open_mode || effectiveArticleOpenMode();
  }

  function readerAppHref(article: Article): string {
    return buildReaderArticleHref(article.id, {
      mode: 'app',
      from: currentStreamOrigin(),
    });
  }

  function articleExternalHref(article: Article): string {
    return resolveArticlePrimaryExternalUrl(article) || article.url;
  }

  function articleHref(article: Article): string {
    const mode = articleMode(article);
    return mode === 'tab'
      ? articleExternalHref(article)
      : buildReaderArticleHref(article.id, {
          from: currentStreamOrigin(),
        });
  }

  function handleArticleLinkActivation(
    event: MouseEvent,
    article: Article,
  ): void {
    const resolution = resolveCardLinkClickAction(event, {
      selection:
        typeof window !== 'undefined' &&
        typeof window.getSelection === 'function'
          ? window.getSelection()
          : null,
      now: Date.now(),
      lastSwipeTime,
      articleOpenMode: articleMode(article),
    });

    if (resolution.action === 'ignore') return;
    if (resolution.action === 'prevent-default') {
      event.preventDefault();
      return;
    }
    if (resolution.action === 'allow-new-tab') {
      if (resolution.writeQueue) {
        writeReaderQueue();
      }
      if (resolution.recordExternalOpen) {
        void openArticle(article, { forceTab: true, nativeTab: true });
      }
      return;
    }

    event.preventDefault();
    void openArticle(article);
  }

  function handleClusterMemberLinkClick(
    event: MouseEvent,
    leadArticle: Article,
    member: ClusterMember,
  ): void {
    event.stopPropagation();
    if (event.defaultPrevented) return;
    if (event.button !== 0 || event.altKey) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey) {
      writeReaderQueue();
      return;
    }
    event.preventDefault();
    void openArticle(leadArticle, {
      forceReader: true,
      clusterMember: {
        leadArticleId: leadArticle.id,
        member,
      },
    });
  }

  function handleCardBodyActivation(event: MouseEvent, article: Article): void {
    const resolution = resolveCardBodyClickAction(event, {
      selection:
        typeof window !== 'undefined' &&
        typeof window.getSelection === 'function'
          ? window.getSelection()
          : null,
      now: Date.now(),
      lastSwipeTime,
      articleOpenMode: articleMode(article),
    });

    if (resolution.action === 'ignore') return;

    event.preventDefault();
    if (resolution.action === 'open-new-tab') {
      if (resolution.writeQueue) {
        writeReaderQueue();
      }
      window.open(articleHref(article), '_blank', 'noopener,noreferrer');
      if (resolution.recordExternalOpen) {
        void openArticle(article, { forceTab: true, nativeTab: true });
      }
      return;
    }

    void openArticle(article);
  }

  function bindCardBody(node: HTMLElement, initialArticle: Article) {
    let currentArticle = initialArticle;

    const onMouseDown = (event: MouseEvent) => {
      if (shouldPreventCardBodyMiddleMouseDown(event)) {
        event.preventDefault();
      }
    };
    const onClick = (event: MouseEvent) => {
      handleCardBodyActivation(event, currentArticle);
    };
    const onAuxClick = (event: MouseEvent) => {
      handleCardBodyActivation(event, currentArticle);
    };

    node.addEventListener('mousedown', onMouseDown);
    node.addEventListener('click', onClick);
    node.addEventListener('auxclick', onAuxClick);

    return {
      update(nextArticle: Article) {
        currentArticle = nextArticle;
      },
      destroy() {
        node.removeEventListener('mousedown', onMouseDown);
        node.removeEventListener('click', onClick);
        node.removeEventListener('auxclick', onAuxClick);
      },
    };
  }

  const brokenThumbnails = new SvelteSet<string>();
  let rankingArticle = $state<Pick<Article, 'id' | 'title'> | null>(null);
  const tagEditorsByArticleId: Record<
    string,
    ReturnType<typeof ArticleTagEditor> | undefined
  > = Object.create(null);
  let overflowRestoreCardFocusId: string | null = null;
  let openOverflowArticleId = $state<string | null>(null);
  let overflowMenuPlacements = $state<Record<string, OverflowMenuPlacement>>(
    {},
  );
  let overflowMenuMaxHeights = $state<Record<string, number>>({});
  let lastMenuPointerDownScrollTop: number | null = null;
  let lastMenuPointerDownAt = 0;
  let lastOverflowFocusGuardAt: number | null = null;
  const overflowDismissalGuard = createOverflowMenuDismissalGuard();

  function armOverflowFocusScrollGuard(): void {
    lastOverflowFocusGuardAt = performance.now();
  }

  function clearClosedOverflowMenuState(articleId?: string): void {
    if (articleId === undefined) {
      openOverflowArticleId = null;
      overflowMenuPlacements = {};
      overflowMenuMaxHeights = {};
      return;
    }
    if (openOverflowArticleId === articleId) {
      openOverflowArticleId = null;
    }
    if (overflowMenuPlacements[articleId] !== undefined) {
      const { [articleId]: _removedPlacement, ...restPlacements } =
        overflowMenuPlacements;
      overflowMenuPlacements = restPlacements;
    }
    if (overflowMenuMaxHeights[articleId] !== undefined) {
      const { [articleId]: _removedMaxHeight, ...restMaxHeights } =
        overflowMenuMaxHeights;
      overflowMenuMaxHeights = restMaxHeights;
    }
  }

  function markThumbnailBroken(
    articleId: string,
    imageUrl: string | null | undefined,
  ): void {
    const key = getThumbnailKey(articleId, imageUrl);
    if (key) {
      brokenThumbnails.add(key);
    }
  }

  function monitorThumbnailImage(
    node: HTMLImageElement,
    params: { articleId: string; imageUrl: string },
  ) {
    let current = params;
    if (isBrokenThumbnailElement(node)) {
      markThumbnailBroken(current.articleId, current.imageUrl);
    }
    return {
      update(next: { articleId: string; imageUrl: string }) {
        current = next;
        if (isBrokenThumbnailElement(node)) {
          markThumbnailBroken(current.articleId, current.imageUrl);
        }
      },
    };
  }

  function measureMobileNavHeight(containerBottom: number): number {
    const effectiveBottom = Math.min(window.innerHeight, containerBottom);
    let height = 0;
    for (const bar of document.querySelectorAll<HTMLElement>(
      '.mobile-core-nav, .mobile-status-strip',
    )) {
      const rect = bar.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) continue;
      height = Math.max(height, effectiveBottom - rect.top);
    }
    return height;
  }

  function computeOverflowLayoutForDetails(
    details: HTMLDetailsElement,
    article?: Article,
  ): OverflowMenuLayout {
    const summary = details.querySelector<HTMLElement>('summary');
    const menu = details.querySelector<HTMLElement>('[role="group"]');
    const mainContent =
      document.getElementById('main-content') ??
      scrollContainerEl ??
      details.closest('main');
    const triggerRect = (summary ?? details).getBoundingClientRect();
    const actions = article ? cardTriageActions(article) : null;
    const hasMobileTriageItem = actions
      ? actions.canRestore || actions.canHide
      : !savedOnly;
    const fallbackMenuHeight =
      getOverflowFallbackMenuHeight({
        savedOnly: !hasMobileTriageItem,
        isDesktop: window.innerWidth >= 768,
        includeReaderLink: Boolean(article && articleMode(article) === 'tab'),
      }) +
      (article ? resolveOverflowMenuDiscussionHeightAllowance(article) : 0);
    const measuredMenuHeight = menu
      ? Math.max(
          menu.scrollHeight + (menu.offsetHeight - menu.clientHeight),
          menu.getBoundingClientRect().height,
          menu.offsetHeight,
        )
      : 0;
    const menuHeight = measuredMenuHeight || fallbackMenuHeight;
    const mainRect = mainContent?.getBoundingClientRect();
    const containerBottom = mainRect?.bottom ?? window.innerHeight;

    return resolveOverflowMenuLayout({
      triggerTop: triggerRect.top,
      triggerBottom: triggerRect.bottom,
      menuHeight,
      viewportHeight: window.innerHeight,
      containerTop: mainRect?.top ?? 0,
      containerBottom,
      mobileNavHeight: measureMobileNavHeight(containerBottom),
    });
  }

  function applyOverflowMenuLayout(
    articleId: string,
    layout: OverflowMenuLayout,
  ): void {
    if (overflowMenuPlacements[articleId] !== layout.placement) {
      overflowMenuPlacements = {
        ...overflowMenuPlacements,
        [articleId]: layout.placement,
      };
    }
    if (overflowMenuMaxHeights[articleId] !== layout.maxHeight) {
      overflowMenuMaxHeights = {
        ...overflowMenuMaxHeights,
        [articleId]: layout.maxHeight,
      };
    }
  }

  function prepareOverflowPointerDown(
    event: PointerEvent,
    article: Article,
  ): void {
    lastMenuPointerDownScrollTop = scrollContainerEl?.scrollTop ?? null;
    lastMenuPointerDownAt = performance.now();
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details || details.open) return;
    applyOverflowMenuLayout(
      article.id,
      computeOverflowLayoutForDetails(details, article),
    );
  }

  function handleOverflowFocusIn(): void {
    armOverflowFocusScrollGuard();
  }

  function handleOverflowToggle(event: Event, article: Article): void {
    const details = event.currentTarget as HTMLDetailsElement | null;
    if (!details) return;

    if (!details.open) {
      clearClosedOverflowMenuState(article.id);
      return;
    }

    armOverflowFocusScrollGuard();
    closeOpenOverflowMenus(document, {
      except: details,
      restoreFocusSummary: false,
    });
    document
      .querySelectorAll<HTMLDetailsElement>('[data-article-overflow][open]')
      .forEach((other) => {
        if (other !== details) {
          closeDisclosureMenu(other, { focusSummary: false });
        }
      });

    openOverflowArticleId = article.id;
    applyOverflowMenuLayout(
      article.id,
      computeOverflowLayoutForDetails(details, article),
    );
  }

  let fallbackHydrationSeq = 0;

  async function appendCachedFallbackArticles(
    options: {
      replace?: boolean;
      allowEmpty?: boolean;
      expectedPaginationKey?: string;
    } = {},
  ): Promise<boolean> {
    if (!allowOfflineFallback) return false;
    const requestSeq = ++fallbackHydrationSeq;
    try {
      const rawCached = isHistoryView
        ? await getCachedHistoryArticles(offlineScope(), 50)
        : await getCachedArticles(offlineScope(), {
            limit: 150,
            savedOnly,
            visibleOnly: !savedOnly,
            showHidden: feedbackMode === 'boost',
            unreadOnly: effectiveOfflineUnreadOnly,
            ...(effectiveOfflineUnreadOnly && scrollMarkedReadIds.size > 0
              ? { preserveReadIds: [...scrollMarkedReadIds] }
              : {}),
            inProgressOnly,
            feedId,
            category: savedOnly ? '' : categoryFilter,
            feedCategoryById,
            sort: sortOrder,
          });
      const cached = matchesArticleFilter
        ? rawCached.filter((article) => matchesArticleFilter(article))
        : rawCached;
      if (
        liveUpdatesDisposed ||
        suppressStorageWrites ||
        (options.expectedPaginationKey !== undefined &&
          buildPaginationKey() !== options.expectedPaginationKey)
      ) {
        return false;
      }
      if (options.replace) {
        if (requestSeq !== fallbackHydrationSeq || effectiveHasLiveSnapshot) {
          return false;
        }
        if (cached.length === 0 && articles.length > 0 && !options.allowEmpty) {
          return false;
        }
        articles = cached;
        hydratedFromOfflineShelf = cached.length > 0;
        return cached.length > 0;
      }
      const seen = new SvelteSet<string>();
      for (const article of articles) {
        seen.add(article.id);
        if (article.clusterMembers?.length) {
          for (const member of article.clusterMembers) {
            seen.add(member.id);
          }
        }
      }
      const matching = cached.filter((article) => {
        if (seen.has(article.id)) return false;
        const effectiveArticle =
          article.feed_category === undefined &&
          article.feed_id &&
          feedCategoryById[article.feed_id] !== undefined
            ? { ...article, feed_category: feedCategoryById[article.feed_id] }
            : article;
        if (
          !savedOnly &&
          !matchesOfflineVisibility(effectiveArticle, {
            filter: isHistoryView ? 'history' : 'visible',
            category: categoryFilter,
            feedId,
            showHidden: feedbackMode === 'boost',
          })
        ) {
          return false;
        }
        if (feedId && article.feed_id !== feedId) return false;
        if (
          effectiveOfflineUnreadOnly &&
          article.read === true &&
          !scrollMarkedReadIds.has(article.id)
        ) {
          return false;
        }
        seen.add(article.id);
        return true;
      });
      if (matching.length > 0) {
        articles = [...articles, ...matching];
        return true;
      }
    } catch {
      // Ignore IndexedDB errors when offline fallback is unavailable.
    }
    return false;
  }

  const OFFLINE_SHELF_TOAST = 'Showing your saved offline reading shelf';

  function showOfflineShelfToast(): void {
    if (getToasts().some((toast) => toast.message === OFFLINE_SHELF_TOAST)) {
      return;
    }
    addToast(OFFLINE_SHELF_TOAST, 'info');
  }

  function clearOfflineShelfToast(): void {
    for (const toast of [...getToasts()]) {
      if (toast.message === OFFLINE_SHELF_TOAST) {
        removeToast(toast.id);
      }
    }
  }

  let wasSyntheticFallback = untrack(() => isSyntheticFallback);

  $effect(() => {
    if (effectiveHasLiveSnapshot) {
      fallbackHydrationSeq += 1;
      hydratedFromOfflineShelf = false;
      clearOfflineShelfToast();
    }
  });

  $effect(() => {
    const enteredFallback = isSyntheticFallback && !wasSyntheticFallback;
    const exitedFallback = !isSyntheticFallback && wasSyntheticFallback;
    wasSyntheticFallback = isSyntheticFallback;
    if (exitedFallback) {
      clearOfflineShelfToast();
      return;
    }
    if (enteredFallback && !effectiveHasLiveSnapshot && !hasMore) {
      void appendCachedFallbackArticles({
        replace: articles.length === 0,
      }).then((loadedFromCache) => {
        if (
          loadedFromCache &&
          isSyntheticFallback &&
          !effectiveHasLiveSnapshot
        ) {
          showOfflineShelfToast();
        }
      });
    }
  });

  async function applyPaginationFocus(
    focusGuard: FocusGuard | null,
    requestPaginationKey: string,
    options: {
      firstNewItemId?: string | null;
      failed?: boolean;
      manualRetry?: boolean;
      holdInterimFocus?: boolean;
    } = {},
  ): Promise<void> {
    loadingMore = false;
    retryingLoadMore = false;
    if (!focusGuard || buildPaginationKey() !== requestPaginationKey) return;
    await tick();
    if (buildPaginationKey() !== requestPaginationKey) return;
    if (!options.failed && options.holdInterimFocus && sentinelEl) {
      if (focusGuard.focusInterim(() => sentinelEl, { preventScroll: true })) {
        pendingPaginationFocusGuard = focusGuard;
      }
      return;
    }
    restorePaginationFocus({
      guard: focusGuard,
      ...(options.firstNewItemId !== undefined
        ? { firstNewItemId: options.firstNewItemId }
        : {}),
      ...(options.failed !== undefined ? { failed: options.failed } : {}),
      lastItemId: articles[articles.length - 1]?.id ?? null,
      resolveItemAnchor: (id) => findArticleCardAnchor(id),
      paginationButton: () => retryButtonEl,
      fallbackTarget: () =>
        options.failed || options.manualRetry
          ? findElementById('main-content')
          : (resolveEmptyStateFocusTarget() ?? findElementById('main-content')),
    });
    if (!options.failed) {
      syncFocusedIndexFromDom();
    }
  }

  async function handleLoadMoreFailure(
    focusGuard: FocusGuard | null,
    requestPaginationKey: string,
    logArgs: readonly unknown[],
    status?: number,
  ): Promise<void> {
    if (buildPaginationKey() !== requestPaginationKey) return;
    console.error(...logArgs);
    loadMoreError = true;
    if (status === 401) {
      markSessionExpired();
      loadMoreUnauthorized = true;
    } else if (allowOfflineFallback) {
      await appendCachedFallbackArticles({
        expectedPaginationKey: requestPaginationKey,
      });
    }
    await applyPaginationFocus(focusGuard, requestPaginationKey, {
      failed: true,
    });
  }

  async function loadMore(
    options: { manualRetry?: boolean; trigger?: HTMLElement | null } = {},
  ) {
    const { manualRetry = false, trigger = null } = options;
    const allowPageFallback = initialNextCursor === undefined && !nextCursor;
    if (
      loadingMore ||
      !hasMore ||
      (!nextCursor && !allowPageFallback) ||
      Object.keys(pendingArticleIds).length > 0
    )
      return;
    const focusGuard = manualRetry
      ? (() => {
          pendingPaginationFocusGuard = null;
          return createFocusGuard(trigger ?? retryButtonEl);
        })()
      : (() => {
          const pendingGuard = pendingPaginationFocusGuard;
          pendingPaginationFocusGuard = null;
          if (pendingGuard?.shouldRestore()) {
            return pendingGuard;
          }
          if (isFocusWithin(() => sentinelEl)) {
            return createFocusGuard(() => sentinelEl);
          }
          return null;
        })();
    const requestPaginationKey = buildPaginationKey();
    if (manualRetry) {
      retryingLoadMore = true;
    }
    loadingMore = true;
    loadMoreError = false;
    loadMoreUnauthorized = false;
    let advanced = false;
    try {
      const result = await fetchNextArticlesPage<Article>({
        articles,
        page,
        nextCursor,
        allowPageFallback,
        origin: window.location.origin,
        feedId,
        searchParams: loadMoreSearchParams,
        signal: AbortSignal.timeout(12_000),
      });
      if (requestPaginationKey !== buildPaginationKey()) return;

      if (result.ok) {
        clearSessionExpired();
        loadMoreUnauthorized = false;
        let appendedArticles = result.appendedArticles;
        if (appendedArticles.length > 0) {
          const visibilityFilter =
            !savedOnly && feedbackMode !== 'boost'
              ? isHistoryView
                ? 'history'
                : 'visible'
              : undefined;
          const reconciledArticles = (await reconcileArticlesWithOfflineState(
            offlineScope(),
            appendedArticles.map(toOfflineArticle),
            {
              savedOnly,
              unreadOnly: effectiveOfflineUnreadOnly,
              inProgressOnly,
              visibleOnly: visibilityFilter === 'visible',
              ...(visibilityFilter
                ? {
                    visibility: {
                      filter: visibilityFilter,
                      feedId,
                      category: categoryFilter,
                    },
                  }
                : {}),
              snapshotAt: activeSnapshotAt,
              ...(activeSnapshotRevision !== undefined
                ? { snapshotRevision: activeSnapshotRevision }
                : {}),
            },
          ).catch(() => appendedArticles)) as Article[];
          if (requestPaginationKey !== buildPaginationKey()) return;
          const filteredOutCount = Math.max(
            0,
            appendedArticles.length - reconciledArticles.length,
          );
          if ((savedOnly || isHistoryView) && filteredOutCount > 0) {
            onSnapshotCountDelta?.(-filteredOutCount);
          }
          appendedArticles = reconciledArticles;
        }
        const firstNewItemId = appendedArticles[0]?.id ?? null;
        articles =
          appendedArticles.length > 0
            ? [...articles, ...appendedArticles]
            : [...articles];
        page = result.page;
        nextCursor = result.nextCursor;
        hasMore = result.hasMore;
        advanced = result.advanced;
        writeReaderQueue();
        await applyPaginationFocus(focusGuard, requestPaginationKey, {
          firstNewItemId,
          manualRetry,
          holdInterimFocus:
            !manualRetry &&
            appendedArticles.length === 0 &&
            result.hasMore &&
            articles.length === 0,
        });
      } else {
        await handleLoadMoreFailure(
          focusGuard,
          requestPaginationKey,
          ['Failed to load more articles', result.status],
          result.status,
        );
      }
    } catch (err) {
      await handleLoadMoreFailure(focusGuard, requestPaginationKey, [err]);
    } finally {
      loadingMore = false;
      retryingLoadMore = false;
      if (
        advanced &&
        !loadMoreError &&
        !isRestoringScroll &&
        hasMore &&
        (articles.length === 0 || isNearBottom())
      ) {
        window.requestAnimationFrame(() => maybeLoadMore());
      }
    }
  }

  function resolveLiveDeltaWatermark(): number | null {
    const rawParam = loadMoreSearchParams.snapshotAt;
    const parsedParam =
      rawParam !== undefined && rawParam !== '' ? Number(rawParam) : NaN;
    let baseWatermark: number | null =
      Number.isFinite(parsedParam) && parsedParam >= 0
        ? Math.floor(parsedParam)
        : lastSnapshotAt;

    if (baseWatermark === null) {
      let maxFetchedAt = -1;
      for (const item of articles) {
        if (
          typeof item.fetched_at === 'number' &&
          Number.isFinite(item.fetched_at) &&
          item.fetched_at > maxFetchedAt
        ) {
          maxFetchedAt = Math.floor(item.fetched_at);
        }
      }
      baseWatermark = maxFetchedAt >= 0 ? maxFetchedAt : mountedAtWatermark;
    }

    if (liveOnlyArticleIds.size > 180 && baseWatermark !== null) {
      const liveFetchedDesc: number[] = [];
      for (const item of articles) {
        if (
          liveOnlyArticleIds.has(item.id) &&
          typeof item.fetched_at === 'number' &&
          Number.isFinite(item.fetched_at)
        ) {
          liveFetchedDesc.push(Math.floor(item.fetched_at));
        }
      }
      liveFetchedDesc.sort((a, b) => b - a);
      const cutoff = liveFetchedDesc[179];
      if (cutoff !== undefined && cutoff > baseWatermark) {
        return cutoff;
      }
    }

    return baseWatermark;
  }

  function scheduleLiveArticleFetch(delay = 300): void {
    if (
      !liveUpdates ||
      liveUpdatesDisposed ||
      liveArticleFetchTimer ||
      fetchingLiveArticles ||
      isRestoringScroll ||
      (!pendingLiveDeltaReconcile && pendingLiveArticleIds.size === 0)
    )
      return;

    liveArticleFetchTimer = setTimeout(() => {
      liveArticleFetchTimer = null;
      void fetchLiveArticles();
    }, delay);
  }

  async function fetchLiveArticles(
    options: { reconcileDelta?: boolean } = {},
  ): Promise<void> {
    if (options.reconcileDelta) {
      pendingLiveDeltaReconcile = true;
      if (liveArticleFetchTimer) {
        clearTimeout(liveArticleFetchTimer);
        liveArticleFetchTimer = null;
      }
      if (activeLiveFetchPromise) {
        await activeLiveFetchPromise;
      }
    }

    if (
      !liveUpdates ||
      liveUpdatesDisposed ||
      fetchingLiveArticles ||
      isRestoringScroll ||
      (!pendingLiveDeltaReconcile && pendingLiveArticleIds.size === 0)
    ) {
      return;
    }

    const isDeltaRequest = pendingLiveDeltaReconcile;
    pendingLiveDeltaReconcile = false;
    fetchingLiveArticles = true;
    const requestPaginationKey = buildPaginationKey();
    const controller = new AbortController();
    liveArticleRequestController = controller;
    const ids = Array.from(pendingLiveArticleIds).slice(0, 100);
    let nextBatchDelay = 300;
    for (const id of ids) pendingLiveArticleIds.delete(id);

    let runPromise: Promise<void> | null = null;
    runPromise = (async () => {
      try {
        const deltaWatermark = isDeltaRequest
          ? resolveLiveDeltaWatermark()
          : null;
        const renderedStateIds = isDeltaRequest
          ? articles
              .filter((item: Article) => !item.local_only && Boolean(item.id))
              .map((item: Article) => item.id)
              .slice(0, 500)
          : [];
        const url = buildLiveArticlesRequestUrl({
          origin: window.location?.origin ?? pageStore.url.origin,
          feedId,
          searchParams: loadMoreSearchParams,
          isDeltaRequest,
          deltaWatermark,
          liveOnlyIds: liveOnlyArticleIds,
          renderedStateIds,
          requestedIds: ids,
        });

        const response = await fetch(url.toString(), {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(12_000),
          ]),
        });
        if (
          !liveUpdates ||
          liveUpdatesDisposed ||
          requestPaginationKey !== buildPaginationKey()
        ) {
          return;
        }
        if (response.status === 401) {
          markSessionExpired();
          return;
        }
        if (!response.ok) {
          throw new Error(`Live article request failed: ${response.status}`);
        }
        clearSessionExpired();

        const data = (await response.json()) as {
          articles?: Article[];
          articleStates?: LiveArticleStateUpdate[];
        };
        if (
          !liveUpdates ||
          liveUpdatesDisposed ||
          requestPaginationKey !== buildPaginationKey()
        ) {
          return;
        }

        const rawSnapshotAt = Number(loadMoreSearchParams.snapshotAt);
        const effectiveSnapshotAt = Number.isFinite(rawSnapshotAt)
          ? rawSnapshotAt
          : (deltaWatermark ?? undefined);
        const preserveFocusedArticle = focusedIndex >= 0;
        const merged = mergeLiveArticles({
          existingArticles: articles,
          incomingArticles: Array.isArray(data.articles) ? data.articles : [],
          stateUpdates: Array.isArray(data.articleStates)
            ? data.articleStates
            : undefined,
          snapshotAt: effectiveSnapshotAt,
          focusedIndex,
          preserveFocusedArticle,
        });

        if (merged.newArticles.length > 0) {
          for (const id of merged.addedAfterSnapshot) {
            liveOnlyArticleIds.add(id);
          }
          if (merged.addedAfterSnapshot.length > 0) {
            onLiveArticlesAdded?.(merged.addedAfterSnapshot);
          }

          const previousScrollTop = scrollContainerEl?.scrollTop ?? 0;
          const previousScrollHeight = scrollContainerEl?.scrollHeight ?? 0;
          focusedIndex = merged.focusedIndex;
          articles = merged.articles;
          writeReaderQueue();
          await tick();

          if (
            !liveUpdatesDisposed &&
            scrollContainerEl &&
            !isRestoringScroll &&
            previousScrollTop > 0
          ) {
            if (
              document
                .querySelector('[data-article-overflow][open]')
                ?.contains(document.activeElement)
            ) {
              armOverflowFocusScrollGuard();
            }
            scrollContainerEl.scrollTop =
              previousScrollTop +
              (scrollContainerEl.scrollHeight - previousScrollHeight);
            resetScrollDirectionBaseline();
          }
        } else if (merged.updatedIds.length > 0) {
          articles = merged.articles;
          await tick();
        }
      } catch (error) {
        if (
          liveUpdates &&
          !liveUpdatesDisposed &&
          !controller.signal.aborted &&
          requestPaginationKey === buildPaginationKey()
        ) {
          console.error('Failed to load live articles', error);
          for (const id of ids) pendingLiveArticleIds.add(id);
          nextBatchDelay = 2000;
        }
      } finally {
        fetchingLiveArticles = false;
        if (liveArticleRequestController === controller) {
          liveArticleRequestController = null;
        }
        if (activeLiveFetchPromise === runPromise) {
          activeLiveFetchPromise = null;
        }
        if (
          liveUpdates &&
          !liveUpdatesDisposed &&
          (pendingLiveDeltaReconcile || pendingLiveArticleIds.size > 0)
        ) {
          scheduleLiveArticleFetch(nextBatchDelay);
        }
      }
    })();

    activeLiveFetchPromise = runPromise;
    await runPromise;
  }

  function handleNewArticles(event: Event): void {
    if (!liveUpdates || liveUpdatesDisposed) return;
    const ids = extractLiveArticleIds(
      (event as CustomEvent<{ ids?: unknown; feedId?: unknown }>).detail,
      feedId,
    );
    if (ids.length === 0) return;

    for (const id of ids) {
      pendingLiveArticleIds.add(id);
    }
    scheduleLiveArticleFetch();
  }

  function resolveStreamVisibilityFilter(): 'visible' | 'history' | undefined {
    if (savedOnly || feedbackMode === 'boost' || allowHiddenInStream) {
      return undefined;
    }
    return isHistoryView ? 'history' : 'visible';
  }

  async function reconcileStreamArticles(
    candidateArticles: Article[],
  ): Promise<Article[]> {
    if (candidateArticles.length === 0) return candidateArticles;
    const visibilityFilter = resolveStreamVisibilityFilter();
    const originalsById = new Map(
      candidateArticles.map((item) => [item.id, item]),
    );
    try {
      const reconciled = await reconcileArticlesWithOfflineState(
        offlineScope(),
        candidateArticles.map(toOfflineArticle),
        {
          savedOnly,
          unreadOnly: effectiveOfflineUnreadOnly,
          ...(effectiveOfflineUnreadOnly && scrollMarkedReadIds.size > 0
            ? { preserveReadIds: [...scrollMarkedReadIds] }
            : {}),
          inProgressOnly,
          visibleOnly: visibilityFilter === 'visible',
          ...(visibilityFilter
            ? {
                visibility: {
                  filter: visibilityFilter,
                  feedId,
                  category: categoryFilter,
                },
              }
            : {}),
          snapshotAt: activeSnapshotAt,
          ...(activeSnapshotRevision !== undefined
            ? { snapshotRevision: activeSnapshotRevision }
            : {}),
        },
      );
      return reconciled.map((updated) => {
        const base = originalsById.get(updated.id);
        if (!base) return updated as Article;
        return {
          ...base,
          ...updated,
          ...(base.rejected !== undefined && updated.rejected === undefined
            ? { rejected: Boolean(updated.thumbs_down) }
            : {}),
        } as Article;
      });
    } catch {
      return candidateArticles;
    }
  }

  async function reconcileMountedArticlesInPlace(): Promise<void> {
    if (
      liveUpdatesDisposed ||
      suppressStorageWrites ||
      articles.length === 0 ||
      isRestoringScroll
    ) {
      return;
    }
    const requestPaginationKey = buildPaginationKey();
    const preservedScrollTop = scrollContainerEl?.scrollTop ?? null;
    const previousArticles = articles;
    const reconciled = await reconcileStreamArticles(previousArticles);
    if (
      liveUpdatesDisposed ||
      suppressStorageWrites ||
      articles !== previousArticles ||
      requestPaginationKey !== buildPaginationKey()
    ) {
      return;
    }
    const keptIds = new Set(reconciled.map((item) => item.id));
    let snapshotDelta = 0;
    for (const prev of previousArticles) {
      if (keptIds.has(prev.id)) continue;
      if (liveOnlyArticleIds.has(prev.id)) {
        onLiveArticleVisibilityChanged?.(prev.id, false);
      } else if (!prev.local_only) {
        snapshotDelta -= 1;
      }
    }
    articles = reconciled;
    if (snapshotDelta !== 0) {
      onSnapshotCountDelta?.(snapshotDelta);
    }
    writeReaderQueue();
    await tick();
    if (
      !liveUpdatesDisposed &&
      scrollContainerEl &&
      preservedScrollTop !== null &&
      !isRestoringScroll &&
      scrollContainerEl.scrollTop !== preservedScrollTop
    ) {
      scrollContainerEl.scrollTop = preservedScrollTop;
      resetScrollDirectionBaseline();
    }
  }

  function readStoredQueueIds(): string[] {
    try {
      const rawQueue = sessionStorage.getItem(READER_QUEUE_STORAGE_KEY);
      if (!rawQueue) return [];
      const parsed = JSON.parse(rawQueue) as { ids?: unknown } | null;
      return Array.isArray(parsed?.ids)
        ? parsed.ids.filter((id): id is string => typeof id === 'string')
        : [];
    } catch {
      return [];
    }
  }

  function resolveVisibleTargetArticleId(
    targetArticleId?: string | null,
    orderedCandidateIds?: string[],
  ): string | null {
    const trimmed = targetArticleId?.trim();
    if (!trimmed) return null;
    const mountedSet = new Set(articles.map((item: Article) => item.id));
    if (mountedSet.has(trimmed)) return trimmed;
    const queueIds =
      orderedCandidateIds && orderedCandidateIds.length > 0
        ? orderedCandidateIds
        : readStoredQueueIds();
    const idx = queueIds.indexOf(trimmed);
    if (idx >= 0) {
      for (let i = idx + 1; i < queueIds.length; i += 1) {
        const candidate = queueIds[i];
        if (candidate && mountedSet.has(candidate)) return candidate;
      }
      for (let i = idx - 1; i >= 0; i -= 1) {
        const candidate = queueIds[i];
        if (candidate && mountedSet.has(candidate)) return candidate;
      }
    }
    return null;
  }

  function waitForScrollSettleFrame(): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(done, 20);
      if (
        typeof window !== 'undefined' &&
        typeof window.requestAnimationFrame === 'function'
      ) {
        window.requestAnimationFrame(() => {
          clearTimeout(timer);
          done();
        });
      }
    });
  }

  async function alignScrollToRestoreTarget(
    restoreState: ScrollRestoreState,
    orderedCandidateIds?: string[],
  ): Promise<string | null> {
    if (!scrollContainerEl) return null;
    const resolvedId = resolveVisibleTargetArticleId(
      restoreState.targetArticleId,
      orderedCandidateIds,
    );
    if (resolvedId) {
      const cardEl = document.getElementById(`article-${resolvedId}`);
      if (cardEl) {
        const cardIndex = articles.findIndex(
          (item: Article) => item.id === resolvedId,
        );
        const containerRect = scrollContainerEl.getBoundingClientRect();
        const cardRect = cardEl.getBoundingClientRect();
        let prevCardTop = cardRect.top;
        let prevScrollTop = scrollContainerEl.scrollTop;
        let prevScrollHeight = scrollContainerEl.scrollHeight;
        const rectOffset =
          cardRect.top - containerRect.top + scrollContainerEl.scrollTop;
        const computedOffset =
          rectOffset !== 0
            ? rectOffset
            : cardEl.offsetTop > 0
              ? cardEl.offsetTop
              : 0;
        if (computedOffset > 0 || cardIndex === 0) {
          scrollContainerEl.scrollTop = Math.max(0, Math.round(computedOffset));
          let settledFrames = 0;
          for (let pass = 0; pass < 12; pass += 1) {
            await waitForScrollSettleFrame();
            if (liveUpdatesDisposed || !scrollContainerEl) return resolvedId;
            const liveCardEl = document.getElementById(`article-${resolvedId}`);
            if (!liveCardEl) break;
            const nextContainerRect = scrollContainerEl.getBoundingClientRect();
            const nextCardTop = liveCardEl.getBoundingClientRect().top;
            const nextScrollHeight = scrollContainerEl.scrollHeight;
            if (
              nextCardTop === prevCardTop &&
              nextScrollHeight === prevScrollHeight &&
              scrollContainerEl.scrollTop !== prevScrollTop
            ) {
              break;
            }
            const delta = nextCardTop - nextContainerRect.top;
            if (Math.abs(delta) <= 2) {
              settledFrames += 1;
              if (settledFrames >= 2) {
                break;
              }
              continue;
            }
            settledFrames = 0;
            prevCardTop = nextCardTop;
            prevScrollTop = scrollContainerEl.scrollTop;
            prevScrollHeight = nextScrollHeight;
            const targetScrollTop = Math.max(
              0,
              Math.round(scrollContainerEl.scrollTop + delta),
            );
            if (targetScrollTop === scrollContainerEl.scrollTop) {
              break;
            }
            scrollContainerEl.scrollTop = targetScrollTop;
          }
          await waitForScrollSettleFrame();
          return resolvedId;
        }
        cardEl.scrollIntoView?.({ block: 'start' });
        if (scrollContainerEl.scrollTop === 0 && restoreState.scrollTop > 0) {
          scrollContainerEl.scrollTop = restoreState.scrollTop;
        }
        await waitForScrollSettleFrame();
        return resolvedId;
      }
    }
    scrollContainerEl.scrollTop = restoreState.scrollTop;
    await waitForScrollSettleFrame();
    return null;
  }

  async function resumeScrollPosition(trigger?: HTMLElement | null) {
    const targetState = pendingRestoreState ?? readScrollRestoreState();
    if (!targetState || loadingMore || isRestoringScroll) return;
    const focusGuard = createFocusGuard(trigger ?? retryButtonEl);
    const requestPaginationKey = buildPaginationKey();
    loadingMore = true;
    resumingScrollRestore = true;
    isRestoringScroll = true;
    loadMoreError = false;
    loadMoreUnauthorized = false;

    try {
      const storedQueueIds = readStoredQueueIds();
      const priorQueueIds =
        pendingRestoreQueueIds.length > storedQueueIds.length
          ? pendingRestoreQueueIds
          : storedQueueIds;
      const candidateOrderIds = [...priorQueueIds];
      const baseArticles =
        partialRestoreFallbackIds.size > 0
          ? articles.filter(
              (item: Article) => !partialRestoreFallbackIds.has(item.id),
            )
          : [...articles];
      partialRestoreFallbackIds.clear();

      if (targetState.page > page && hasMore && nextCursor) {
        const baseCount = baseArticles.length;
        const restored = await restoreArticlesThroughPage({
          articles: baseArticles,
          page,
          targetPage: targetState.page,
          hasMore,
          nextCursor,
          origin: window.location.origin,
          feedId,
          searchParams: loadMoreSearchParams,
          createSignal: () => AbortSignal.timeout(12_000),
        });
        if (requestPaginationKey !== buildPaginationKey()) return;
        const seenCandidateIds = new SvelteSet(candidateOrderIds);
        for (const item of restored.articles) {
          if (!seenCandidateIds.has(item.id)) {
            seenCandidateIds.add(item.id);
            candidateOrderIds.push(item.id);
          }
        }

        const newlyFetched = restored.articles.slice(baseCount);
        const reconciledNew =
          newlyFetched.length > 0
            ? await reconcileStreamArticles(newlyFetched)
            : [];
        const seenIds = new SvelteSet(
          baseArticles.map((item: Article) => item.id),
        );
        const dedupedNew = reconciledNew.filter((item) => {
          if (seenIds.has(item.id)) return false;
          seenIds.add(item.id);
          return true;
        });
        articles = [...baseArticles, ...dedupedNew];
        page = restored.page;
        nextCursor = restored.nextCursor;
        hasMore = restored.hasMore;

        if (restored.error && restored.page < targetState.page) {
          const unauthorized = restored.status === 401 || isSessionExpired();
          loadMoreError = true;
          if (unauthorized) {
            markSessionExpired();
            loadMoreUnauthorized = true;
          }
          pendingRestoreState = targetState;
          try {
            sessionStorage.setItem(
              getScrollRestoreKey(),
              JSON.stringify(targetState),
            );
          } catch {
            // Ignore storage errors.
          }
          if (!unauthorized && allowOfflineFallback) {
            const beforeFallbackIds = new Set(
              articles.map((item: Article) => item.id),
            );
            await appendCachedFallbackArticles();
            for (const item of articles) {
              if (!beforeFallbackIds.has(item.id)) {
                partialRestoreFallbackIds.add(item.id);
              }
            }
          }
          writeReaderQueue();
          loadingMore = false;
          resumingScrollRestore = false;
          await tick();
          restorePaginationFocus({
            guard: focusGuard,
            failed: true,
            lastItemId: articles[articles.length - 1]?.id ?? null,
            resolveItemAnchor: (id) => findArticleCardAnchor(id),
            paginationButton: () => retryButtonEl,
            fallbackTarget: () => findElementById('main-content'),
          });
          return;
        }
      } else {
        articles = baseArticles;
      }

      pendingRestoreState = null;
      pendingRestoreQueueIds = [];
      loadMoreError = false;
      loadMoreUnauthorized = false;
      writeReaderQueue();
      loadingMore = false;
      resumingScrollRestore = false;
      await tick();
      if (!liveUpdatesDisposed && scrollContainerEl) {
        const resolvedTargetId = resolveVisibleTargetArticleId(
          targetState.targetArticleId,
          candidateOrderIds,
        );
        restorePaginationFocus({
          guard: focusGuard,
          firstNewItemId: resolvedTargetId,
          lastItemId:
            resolvedTargetId ?? articles[articles.length - 1]?.id ?? null,
          resolveItemAnchor: (id) => findArticleCardAnchor(id),
          paginationButton: () => retryButtonEl,
          fallbackTarget: () => findElementById('main-content'),
        });
        const alignedId = await alignScrollToRestoreTarget(
          targetState,
          candidateOrderIds,
        );
        if (!alignedId && scrollContainerEl) {
          scrollContainerEl.scrollTop = targetState.scrollTop;
          await waitForScrollSettleFrame();
        }
        clearScrollRestoreState();
      }
    } finally {
      loadingMore = false;
      resumingScrollRestore = false;
      isRestoringScroll = false;
      resetScrollDirectionBaseline();
      if (!pendingRestoreState && !loadMoreError) {
        maybeLoadMore();
      }
      scheduleLiveArticleFetch(50);
    }
  }

  async function refreshLiveStream(): Promise<void> {
    if (
      !liveUpdates ||
      liveUpdatesDisposed ||
      liveRefreshInFlight ||
      isRestoringScroll ||
      navigator.onLine === false ||
      Object.keys(pendingArticleIds).length > 0
    ) {
      return;
    }

    if (
      effectiveHasLiveSnapshot &&
      (page > 1 ||
        (scrollContainerEl?.scrollTop ?? 0) > 0 ||
        pendingRestoreState !== null ||
        offlineRemovedArticles.size > 0)
    ) {
      invalidateReaderCounts();
      if (pendingLiveArticleIds.size > 0) {
        scheduleLiveArticleFetch(50);
      }
      return;
    }

    const now = Date.now();
    if (now - lastLiveRefreshAt < LIVE_REFRESH_COOLDOWN_MS) {
      return;
    }

    lastLiveRefreshAt = now;
    liveRefreshInFlight = true;
    try {
      await fetchLiveArticles({ reconcileDelta: true });
      if (!liveUpdates || liveUpdatesDisposed) {
        return;
      }
      await invalidate('app:reader-counts');
    } catch (error) {
      console.error('Failed to refresh live article stream', error);
    } finally {
      liveRefreshInFlight = false;
    }
  }

  function handleLiveVisibilityChange(): void {
    if (document.visibilityState === 'visible') {
      void refreshLiveStream();
    }
  }

  function handleLiveWake(): void {
    if (document.visibilityState === 'visible') {
      void refreshLiveStream();
    }
  }

  $effect(() => {
    if (!isMounted || !liveUpdates) {
      if (liveArticleFetchTimer) {
        clearTimeout(liveArticleFetchTimer);
        liveArticleFetchTimer = null;
      }
      liveArticleRequestController?.abort();
      liveArticleRequestController = null;
      return;
    }

    window.addEventListener('feed-me-maybe:new-articles', handleNewArticles);
    window.addEventListener('feed-me-maybe:sse-reconnected', handleLiveWake);
    window.addEventListener('online', handleLiveWake);
    document.addEventListener('visibilitychange', handleLiveVisibilityChange);

    if (pendingLiveArticleIds.size > 0) {
      scheduleLiveArticleFetch(50);
    }

    return () => {
      window.removeEventListener(
        'feed-me-maybe:new-articles',
        handleNewArticles,
      );
      window.removeEventListener(
        'feed-me-maybe:sse-reconnected',
        handleLiveWake,
      );
      window.removeEventListener('online', handleLiveWake);
      document.removeEventListener(
        'visibilitychange',
        handleLiveVisibilityChange,
      );
    };
  });

  function isNearBottom(): boolean {
    if (!scrollContainerEl) return false;
    return (
      scrollContainerEl.scrollTop + scrollContainerEl.clientHeight >=
      scrollContainerEl.scrollHeight - 600
    );
  }

  function maybeLoadMore() {
    if (isRestoringScroll || loadMoreError) return;
    if (hasMore && !loadingMore && (articles.length === 0 || isNearBottom())) {
      void loadMore();
    }
  }

  onMount(() => {
    liveUpdatesDisposed = false;
    isMounted = true;
    const unsubscribeSessionAuth = subscribeSessionAuth((expired) => {
      if (!expired && loadMoreUnauthorized) {
        loadMoreUnauthorized = false;
      }
    });

    const handleOfflineArticleUpdated = (event: Event) => {
      const updated = (event as CustomEvent<OfflineArticle | undefined>).detail;
      if (!updated?.id) return;
      const existingIndex = articles.findIndex(
        (item: Article) => item.id === updated.id,
      );
      const baseArticle =
        existingIndex >= 0
          ? articles[existingIndex]
          : offlineRemovedArticles.get(updated.id)?.article;
      if (!baseArticle) return;

      const wasHiddenOrRejected = Boolean(
        baseArticle.hidden || baseArticle.rejected || baseArticle.thumbs_down,
      );
      const merged: Article = {
        ...baseArticle,
        read: updated.read,
        ...(updated.read_at !== undefined ? { read_at: updated.read_at } : {}),
        saved: updated.saved,
        hidden: updated.hidden,
        ...(updated.hide_on_open !== undefined
          ? { hide_on_open: updated.hide_on_open }
          : {}),
        ...(updated.thumbs_up !== undefined
          ? { thumbs_up: updated.thumbs_up }
          : {}),
        thumbs_down: updated.thumbs_down,
        ...(updated.rejected !== undefined
          ? { rejected: updated.rejected }
          : baseArticle.rejected !== undefined
            ? { rejected: updated.thumbs_down }
            : {}),
        ...(baseArticle.boosted !== undefined || updated.boosted !== undefined
          ? { boosted: updated.boosted }
          : {}),
        ...(updated.reading_progress_ratio !== undefined
          ? { reading_progress_ratio: updated.reading_progress_ratio }
          : {}),
        ...(updated.reading_checkpoint_heading_id !== undefined
          ? {
              reading_checkpoint_heading_id:
                updated.reading_checkpoint_heading_id,
            }
          : {}),
        ...(updated.reading_checkpoint_heading_text !== undefined
          ? {
              reading_checkpoint_heading_text:
                updated.reading_checkpoint_heading_text,
            }
          : {}),
        ...(updated.reading_checkpoint_updated_at !== undefined
          ? {
              reading_checkpoint_updated_at:
                updated.reading_checkpoint_updated_at,
            }
          : {}),
      };

      const preserveScrollMarkedCard =
        scrollMarkedReadIds.has(updated.id) &&
        merged.read &&
        !merged.hidden &&
        !merged.rejected &&
        !merged.thumbs_down &&
        !(Boolean(savedOnly || removeOnUnsave) && !merged.saved);

      const shouldRemoveUpdated = preserveScrollMarkedCard
        ? false
        : matchesArticleFilter
          ? !matchesArticleFilter(merged)
          : shouldRemoveOfflineUpdatedArticle(updated, {
              unreadOnly: effectiveOfflineUnreadOnly,
              savedOnly,
              historyOnly: isHistoryView,
              feedbackMode,
              allowHidden: allowHiddenInStream,
              removeOnUnsave: Boolean(savedOnly || removeOnUnsave),
              removeOnRestore,
              keepHiddenCards,
              wasHiddenOrRejected,
            });

      if (shouldRemoveUpdated) {
        if (existingIndex >= 0) {
          const removedItem = articles[existingIndex];
          offlineRemovedArticles.set(updated.id, {
            article: removedItem,
            index: existingIndex,
          });
          articles = articles.filter((item: Article) => item.id !== updated.id);
          if (liveOnlyArticleIds.has(updated.id)) {
            onLiveArticleVisibilityChanged?.(updated.id, false);
          } else if (!removedItem.local_only) {
            onSnapshotCountDelta?.(-1);
          }
        }
      } else if (existingIndex >= 0) {
        articles = articles.map((item: Article) =>
          item.id === updated.id ? merged : item,
        );
      } else {
        const restoredEntry = offlineRemovedArticles.get(updated.id);
        if (restoredEntry) {
          offlineRemovedArticles.delete(updated.id);
          if (
            articles.length === 0 &&
            (isFocusWithin(() => emptyState) || isFocusWithin(() => sentinelEl))
          ) {
            pendingFocusRestoreArticleId = updated.id;
          }
          const next = [...articles];
          next.splice(Math.min(restoredEntry.index, next.length), 0, merged);
          articles = next;
          if (liveOnlyArticleIds.has(updated.id)) {
            onLiveArticleVisibilityChanged?.(updated.id, true);
          } else if (!restoredEntry.article.local_only) {
            onSnapshotCountDelta?.(1);
          }
        }
      }
    };
    window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      handleOfflineArticleUpdated,
    );

    const handleOfflineArticlesChanged = () => {
      if (
        liveUpdatesDisposed ||
        suppressStorageWrites ||
        effectiveHasLiveSnapshot ||
        hasMore ||
        !(isSyntheticFallback || navigator.onLine === false)
      ) {
        return;
      }
      void appendCachedFallbackArticles({
        replace: true,
        allowEmpty: hydratedFromOfflineShelf,
      }).then((loadedFromCache) => {
        if (
          loadedFromCache &&
          (isSyntheticFallback || navigator.onLine === false) &&
          !effectiveHasLiveSnapshot &&
          !liveUpdatesDisposed
        ) {
          showOfflineShelfToast();
        }
      });
    };
    window.addEventListener(
      'feed-me-maybe:offline-articles-changed',
      handleOfflineArticlesChanged,
    );

    const handleOfflineSyncReconciled = (event: Event) => {
      if (liveUpdatesDisposed || suppressStorageWrites) return;
      const detailScope = (event as CustomEvent<{ scope?: string } | undefined>)
        .detail?.scope;
      if (detailScope && detailScope !== offlineScope()) return;
      void reconcileMountedArticlesInPlace();
    };
    window.addEventListener(
      OFFLINE_SYNC_RECONCILED_EVENT,
      handleOfflineSyncReconciled,
    );

    const handlePrivateDataCleared = () => {
      rankingArticle = null;
      suppressStorageWrites = true;
      fallbackHydrationSeq += 1;
      hydratedFromOfflineShelf = false;
      if (scrollWriteTimeout) {
        clearTimeout(scrollWriteTimeout);
        scrollWriteTimeout = null;
      }
      articles = [];
      expandedArticleIds.clear();
      expandedArticleBodies.clear();
      deferredImageArticleIds.clear();
      clearOfflineShelfToast();
    };
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      handlePrivateDataCleared,
    );

    streamDensity = readStreamDensity();
    const handleStreamDensityChanged = (event?: Event) => {
      if (!isStreamDensityStorageEvent(event)) return;
      streamDensity = resolveStreamDensityFromEvent(event);
    };
    window.addEventListener('storage', handleStreamDensityChanged);
    window.addEventListener(
      STREAM_DENSITY_CHANGED_EVENT,
      handleStreamDensityChanged,
    );

    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onCloseMenu: handleCloseMenu,
      onShortcut: handleShortcut,
    });
    const onWindowPointerDown = (event: PointerEvent) => {
      const openMenus = Array.from(
        document.querySelectorAll<HTMLDetailsElement>(
          '[data-article-overflow][open]',
        ),
      );
      const dismissed = overflowDismissalGuard.handlePointerDown(
        event,
        openMenus,
      );
      if (dismissed) {
        lastOverflowFocusGuardAt = null;
        for (const menu of openMenus) {
          closeDisclosureMenu(menu, { focusSummary: false });
        }
        clearClosedOverflowMenuState();
      }
    };
    const onWindowPointerUp = () => {
      overflowDismissalGuard.handlePointerUp();
    };
    const onWindowPointerCancel = () => {
      overflowDismissalGuard.handlePointerCancel();
    };
    const onWindowClickCapture = (event: MouseEvent) => {
      overflowDismissalGuard.shouldSuppressClick(event);
    };
    window.addEventListener('pointerdown', onWindowPointerDown, true);
    window.addEventListener('pointerup', onWindowPointerUp, true);
    window.addEventListener('pointercancel', onWindowPointerCancel, true);
    window.addEventListener('click', onWindowClickCapture, true);
    window.addEventListener('auxclick', onWindowClickCapture, true);
    scrollContainerEl = document.querySelector('main');

    const isOfflineFallback = navigator.onLine === false || isSyntheticFallback;
    const shouldHydrateFallback =
      allowOfflineFallback &&
      !effectiveHasLiveSnapshot &&
      !hasMore &&
      (isSyntheticFallback ||
        (navigator.onLine === false && articles.length === 0));
    const fallbackHydrationPromise = shouldHydrateFallback
      ? appendCachedFallbackArticles({
          replace: isSyntheticFallback && articles.length === 0,
        }).then((loadedFromCache) => {
          if (
            loadedFromCache &&
            isOfflineFallback &&
            !effectiveHasLiveSnapshot &&
            !liveUpdatesDisposed
          ) {
            showOfflineShelfToast();
          }
          return loadedFromCache;
        })
      : null;

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && navigator.onLine !== false) {
        void refreshAll();
      }
    };

    window.addEventListener('pageshow', onPageShow);

    const onPageHide = () => {
      flushScrollRestoreWrite();
    };

    window.addEventListener('pagehide', onPageHide);

    let scrollRaf = 0;
    const onManualScrollIntent = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-article-overflow] [role="group"]')) {
        return;
      }
      lastOverflowFocusGuardAt = null;
    };
    const onScroll = () => {
      if (isRestoringScroll) {
        resetScrollDirectionBaseline();
        return;
      }
      const currentScrollTop = scrollContainerEl?.scrollTop ?? 0;
      const scrollDelta = currentScrollTop - lastObservedScrollTop;
      lastObservedScrollTop = currentScrollTop;
      if (scrollDelta > 0) {
        isScrollingDown = true;
      } else if (scrollDelta < 0) {
        isScrollingDown = false;
      }
      if (scrollDelta !== 0 && pendingScrollReadIds.size > 0) {
        scheduleScrollReadFlush();
      }
      const isStalePreTapScroll =
        lastMenuPointerDownScrollTop !== null &&
        performance.now() - lastMenuPointerDownAt < 500 &&
        scrollContainerEl?.scrollTop === lastMenuPointerDownScrollTop;
      if (!isStalePreTapScroll) {
        lastMenuPointerDownScrollTop = null;
        closeOpenOverflowMenus(document, {
          isRestoringScroll,
          focusScrollGuardArmedAt: lastOverflowFocusGuardAt,
          now: performance.now(),
        });
        if (
          openOverflowArticleId !== null &&
          !document.querySelector('[data-article-overflow][open]')
        ) {
          clearClosedOverflowMenuState();
        }
      }
      if (scrollRaf) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = 0;
        scheduleScrollRestoreWrite();
        maybeLoadMore();
      });
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (isRestoringScroll) return;
        if (entries[0].isIntersecting) {
          maybeLoadMore();
        }
      },
      { root: scrollContainerEl, rootMargin: '400px' },
    );

    if (scrollContainerEl) {
      resetScrollDirectionBaseline();
      scrollContainerEl.addEventListener('wheel', onManualScrollIntent, {
        passive: true,
      });
      scrollContainerEl.addEventListener('touchmove', onManualScrollIntent, {
        passive: true,
      });
      scrollContainerEl.addEventListener('scroll', onScroll, { passive: true });
    }

    if (sentinelEl) observer.observe(sentinelEl);

    const restoreScrollPosition = async () => {
      // Read the snapshot before a scroll event can overwrite it.
      const restoreState = readScrollRestoreState();
      if (!restoreState || !scrollContainerEl) return;

      isRestoringScroll = true;
      try {
        await tick();
        if (liveUpdatesDisposed || !scrollContainerEl) return;
        const priorQueueIds = readStoredQueueIds();
        let candidateOrderIds = priorQueueIds;
        let partialRestoreFailed = false;
        if (fallbackHydrationPromise) {
          await fallbackHydrationPromise;
        } else if (restoreState.page > page && hasMore && nextCursor) {
          const baseCount = articles.length;
          const restored = await restoreArticlesThroughPage({
            articles,
            page,
            targetPage: restoreState.page,
            hasMore,
            nextCursor,
            origin: window.location.origin,
            feedId,
            searchParams: loadMoreSearchParams,
            createSignal: () => AbortSignal.timeout(12_000),
          });
          if (priorQueueIds.length === 0) {
            candidateOrderIds = restored.articles.map(
              (item: Article) => item.id,
            );
          }
          const newlyFetched = restored.articles.slice(baseCount);
          const reconciledNew =
            newlyFetched.length > 0
              ? await reconcileStreamArticles(newlyFetched)
              : [];
          const reconciledBase = await reconcileStreamArticles(
            restored.articles.slice(0, baseCount),
          );
          const seenReconciled = new SvelteSet<string>();
          const mergedReconciled: Article[] = [];
          for (const item of [...reconciledBase, ...reconciledNew]) {
            if (seenReconciled.has(item.id)) continue;
            seenReconciled.add(item.id);
            mergedReconciled.push(item);
          }
          articles = mergedReconciled;
          page = restored.page;
          nextCursor = restored.nextCursor;
          hasMore = restored.hasMore;
          if (restored.error) {
            const unauthorized = restored.status === 401 || isSessionExpired();
            loadMoreError = true;
            if (unauthorized) {
              markSessionExpired();
              loadMoreUnauthorized = true;
            }
            if (restored.page < restoreState.page) {
              partialRestoreFailed = true;
              pendingRestoreState = restoreState;
              pendingRestoreQueueIds = [...candidateOrderIds];
              try {
                sessionStorage.setItem(
                  getScrollRestoreKey(),
                  JSON.stringify(restoreState),
                );
              } catch {
                // Ignore storage failures.
              }
              if (!unauthorized && allowOfflineFallback) {
                const beforeFallbackIds = new Set(
                  articles.map((item: Article) => item.id),
                );
                await appendCachedFallbackArticles();
                partialRestoreFallbackIds.clear();
                for (const item of articles) {
                  if (!beforeFallbackIds.has(item.id)) {
                    partialRestoreFallbackIds.add(item.id);
                  }
                }
              }
            } else if (!unauthorized && allowOfflineFallback) {
              await appendCachedFallbackArticles();
            }
          }
          writeReaderQueue();
        } else if (articles.length > 0 && effectiveHasLiveSnapshot) {
          if (priorQueueIds.length === 0) {
            candidateOrderIds = articles.map((item: Article) => item.id);
          }
          articles = await reconcileStreamArticles(articles);
          writeReaderQueue();
        }
        await tick();
        if (!liveUpdatesDisposed && scrollContainerEl) {
          if (!partialRestoreFailed) {
            pendingRestoreState = null;
            pendingRestoreQueueIds = [];
            partialRestoreFallbackIds.clear();
            await alignScrollToRestoreTarget(restoreState, candidateOrderIds);
            clearScrollRestoreState();
          }
        }
      } finally {
        isRestoringScroll = false;
        resetScrollDirectionBaseline();
        if (!pendingRestoreState) {
          maybeLoadMore();
        }
        scheduleLiveArticleFetch(50);
      }
    };

    void restoreScrollPosition();

    return () => {
      isMounted = false;
      unsubscribeSessionAuth();
      liveUpdatesDisposed = true;
      if (liveArticleFetchTimer) {
        clearTimeout(liveArticleFetchTimer);
        liveArticleFetchTimer = null;
      }
      liveArticleRequestController?.abort();
      liveArticleRequestController = null;
      window.removeEventListener(
        'feed-me-maybe:new-articles',
        handleNewArticles,
      );
      window.removeEventListener(
        'feed-me-maybe:sse-reconnected',
        handleLiveWake,
      );
      window.removeEventListener('online', handleLiveWake);
      document.removeEventListener(
        'visibilitychange',
        handleLiveVisibilityChange,
      );
      window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        handleOfflineArticleUpdated,
      );
      window.removeEventListener(
        'feed-me-maybe:offline-articles-changed',
        handleOfflineArticlesChanged,
      );
      window.removeEventListener(
        OFFLINE_SYNC_RECONCILED_EVENT,
        handleOfflineSyncReconciled,
      );
      window.removeEventListener(
        OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
        handlePrivateDataCleared,
      );
      if (liveArticleFetchTimer) {
        clearTimeout(liveArticleFetchTimer);
        liveArticleFetchTimer = null;
      }
      window.removeEventListener('storage', handleStreamDensityChanged);
      window.removeEventListener(
        STREAM_DENSITY_CHANGED_EVENT,
        handleStreamDensityChanged,
      );
      unregisterShortcuts?.();
      overflowDismissalGuard.reset();
      window.removeEventListener('pointerdown', onWindowPointerDown, true);
      window.removeEventListener('pointerup', onWindowPointerUp, true);
      window.removeEventListener('pointercancel', onWindowPointerCancel, true);
      window.removeEventListener('click', onWindowClickCapture, true);
      window.removeEventListener('auxclick', onWindowClickCapture, true);
      if (scrollContainerEl) {
        scrollContainerEl.removeEventListener('wheel', onManualScrollIntent);
        scrollContainerEl.removeEventListener(
          'touchmove',
          onManualScrollIntent,
        );
        scrollContainerEl.removeEventListener('scroll', onScroll);
      }
      if (scrollRaf) window.cancelAnimationFrame(scrollRaf);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('pagehide', onPageHide);
      if (scrollWriteTimeout) {
        clearTimeout(scrollWriteTimeout);
        scrollWriteTimeout = null;
      }
      observer.disconnect();
      articleVisibilityObserver?.disconnect();
      articleVisibilityObserver = null;
      recentVisibleArticles = [];
      currentlyVisibleArticleIds.clear();
      articleElementsById.clear();
      resetScrollReadSessionState();
    };
  });

  let streamDensity = $state<StreamDensity>(DEFAULT_STREAM_DENSITY);
  const isCompact = $derived(streamDensity === 'compact');

  let touchStartX = 0;
  let touchStartY = 0;
  let lastSwipeTime = 0;
  let activeSwipeId = $state<string | null>(null);
  let activeSwipeOffset = $state(0);
  let swipeDirection = $state<CardSwipeDirection>('none');

  function handlePointerDown(e: PointerEvent, articleId: string) {
    if (overflowDismissalGuard.isArmed() || !shouldStartCardSwipe(e)) {
      return;
    }
    touchStartX = e.clientX;
    touchStartY = e.clientY;
    activeSwipeId = articleId;
    swipeDirection = 'undecided';
    activeSwipeOffset = 0;
  }

  function handlePointerMove(e: PointerEvent, articleId: string) {
    if (!e.isPrimary || activeSwipeId !== articleId) return;
    const dx = e.clientX - touchStartX;
    const dy = e.clientY - touchStartY;

    if (swipeDirection === 'undecided') {
      if (
        Math.abs(dx) < SWIPE_INTENT_THRESHOLD &&
        Math.abs(dy) < SWIPE_INTENT_THRESHOLD
      ) {
        return;
      }

      if (Math.abs(dx) > Math.abs(dy) * SWIPE_DIRECTION_RATIO) {
        swipeDirection = 'horizontal';
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer already ended.
        }
      } else {
        swipeDirection = 'vertical';
        activeSwipeId = null;
        activeSwipeOffset = 0;
        if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        }
        return;
      }
    }

    if (swipeDirection !== 'horizontal') return;

    const swipeArticle = articles.find(
      (item: Article) => item.id === articleId,
    );
    const swipeActions = swipeArticle ? cardTriageActions(swipeArticle) : null;
    const isHiddenCard = Boolean(swipeActions?.canRestore);
    const nextOffset = clampCardSwipeOffset(dx, {
      savedOnly,
      isBoostReview,
      canHide: swipeActions ? swipeActions.canHide : false,
      canSave: swipeActions ? swipeActions.canSave : false,
      canRestore: isHiddenCard,
      isHiddenCard,
    });
    if (nextOffset === 0 && activeSwipeOffset === 0) return;

    if (Math.abs(activeSwipeOffset - nextOffset) > 0.5) {
      if (nextOffset !== 0) {
        e.preventDefault();
      }
      activeSwipeOffset = nextOffset;
    }
  }

  function handlePointerUp(e: PointerEvent, articleId: string) {
    if (!e.isPrimary || activeSwipeId !== articleId) return;
    if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    }

    const dx = e.clientX - touchStartX;
    const dy = e.clientY - touchStartY;
    touchStartX = 0;
    touchStartY = 0;
    activeSwipeId = null;

    let triggeredAction = false;
    const swipeArticle = articles.find(
      (item: Article) => item.id === articleId,
    );
    const swipeActions = swipeArticle ? cardTriageActions(swipeArticle) : null;
    const isHiddenCard = Boolean(swipeActions?.canRestore);
    const isRejectedCard = Boolean(
      swipeArticle?.rejected || swipeArticle?.thumbs_down,
    );
    const action = swipeActions
      ? resolveCardSwipeAction({
          dx,
          dy,
          swipeDirection,
          savedOnly,
          isBoostReview,
          canHide: swipeActions.canHide,
          canDislike: swipeActions.canDislike,
          canSave: swipeActions.canSave,
          canRestore: isHiddenCard,
          isHiddenCard,
          isRejectedCard,
        })
      : null;
    if (action) {
      triggeredAction = true;
      void interact(articleId, action);
    }

    if (triggeredAction) {
      lastSwipeTime = Date.now();
    }

    swipeDirection = 'none';
    // Snap back
    activeSwipeOffset = 0;
  }

  function handlePointerCancel(_e: PointerEvent, articleId: string) {
    if (activeSwipeId === articleId) {
      activeSwipeId = null;
      swipeDirection = 'none';
      activeSwipeOffset = 0;
    }
  }
</script>

{#if articles.length === 0 && !loadingMore && !hasMore}
  <div
    class="glass-card stream-focus-region mt-16 p-8 text-center"
    bind:this={emptyState}
    role="region"
    aria-labelledby={emptyStateTitleId}
    tabindex="-1"
    in:fade={{ duration: 300 }}
  >
    <div
      class="mb-4 inline-flex h-14 w-14 items-center justify-center border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)]"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="26"
        height="26"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        style="color: var(--fmm-accent);"
      >
        <path d="M4 11a9 9 0 0 1 9 9" /><path
          d="M4 4a16 16 0 0 1 16 16"
        /><circle cx="5" cy="19" r="1" />
      </svg>
    </div>
    <p
      id={emptyStateTitleId}
      class="mb-2 text-lg font-medium text-[var(--fmm-ink)]"
    >
      {resolvedEmptyTitle}
    </p>
    <p class="section-subtitle mb-6">{resolvedEmptyMessage}</p>
    {#if resolvedEmptyCtaAction}
      <button
        type="button"
        onclick={(event) => resolvedEmptyCtaAction(event)}
        class="btn preset-filled-primary-500 inline-flex items-center gap-2"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <line x1="12" y1="5" x2="12" y2="19" /><line
            x1="5"
            y1="12"
            x2="19"
            y2="12"
          />
        </svg>
        {resolvedEmptyCtaLabel}
      </button>
    {:else if resolvedEmptyCtaHref}
      <a
        href={resolvedEmptyCtaHref}
        class="btn preset-filled-primary-500 inline-flex items-center gap-2 no-underline"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <line x1="12" y1="5" x2="12" y2="19" /><line
            x1="5"
            y1="12"
            x2="19"
            y2="12"
          />
        </svg>
        {resolvedEmptyCtaLabel}
      </a>
    {/if}
  </div>
{:else}
  <div
    class={['article-feed-grid', { 'article-feed-grid-compact': isCompact }]}
    data-stream-density={streamDensity}
  >
    {#each articles as article, i (article.id)}
      {const isPending = $derived(Boolean(pendingArticleIds[article.id]))}
      {const hasUnreadAbove = $derived(
        positionalUnreadBounds.first >= 0 && positionalUnreadBounds.first < i,
      )}
      {const hasUnreadBelow = $derived(positionalUnreadBounds.last > i)}
      {const cardActions = $derived(cardTriageActions(article))}
      {const isSaved = $derived(Boolean(savedOnly || article.saved))}
      {const isHiddenCard = $derived(Boolean(cardActions.canRestore))}
      {const swipeOffset = $derived(
        activeSwipeId === article.id ? activeSwipeOffset : 0,
      )}
      {const swipeIndicator = $derived(
        getCardSwipeIndicator({
          swipeOffset,
          saved: article.saved,
          savedOnly,
          isBoostReview,
          canHide: cardActions.canHide,
          canDislike: cardActions.canDislike,
          canSave: cardActions.canSave,
          canRestore: isHiddenCard,
          isHiddenCard,
        }),
      )}
      {const articleDate = $derived(
        isHistoryView
          ? article.read_at || article.published_at || article.fetched_at
          : article.published_at || article.fetched_at,
      )}
      {const highlightedSummary = $derived(getHighlightedExcerpt(article))}
      {const formattedSummary = $derived(
        highlightedSummary ||
          (article.summary ? getSpotlightedSummary(article) : ''),
      )}
      {const overflowPlacement = $derived(
        overflowMenuPlacements[article.id] ?? 'up',
      )}
      {const overflowMaxHeight = $derived(
        overflowMenuMaxHeights[article.id] ?? null,
      )}
      {const isOverflowOpen = $derived(openOverflowArticleId === article.id)}
      {const discussionHref = $derived(resolveMergedDiscussionUrl(article))}
      {const clusterMembers = $derived(article.clusterMembers ?? [])}
      {const clusterSiblingFeedCount = $derived(
        getClusterSiblingFeedCount(article),
      )}
      {const isClusterExpanded = $derived(expandedClusterIds.has(article.id))}
      {const isArticleExpanded = $derived(expandedArticleIds.has(article.id))}
      {const expandedBodyState = $derived(
        isArticleExpanded ? expandedArticleBodies.get(article.id) : undefined,
      )}
      {const inlineHtml = $derived(expandedBodyState?.content ?? '')}
      {const deferredInlineHtml = $derived(
        deferredImageArticleIds.has(article.id)
          ? deferImagesInSanitizedHtml(inlineHtml)
          : inlineHtml,
      )}
      {const showSavedProgress = $derived(
        isSaved &&
          typeof article.reading_progress_ratio === 'number' &&
          Number.isFinite(article.reading_progress_ratio) &&
          article.reading_progress_ratio >= 0.05 &&
          article.reading_progress_ratio < 0.95,
      )}
      {const readingProgressPercent = $derived(
        showSavedProgress
          ? Math.min(
              94,
              Math.max(
                5,
                Math.round((article.reading_progress_ratio ?? 0) * 100),
              ),
            )
          : null,
      )}
      {const readingProgressHeading = $derived(
        showSavedProgress
          ? article.reading_checkpoint_heading_text?.trim() || null
          : null,
      )}
      {const enclosureKind = $derived(
        normalizeEnclosureKind(article.enclosure_kind),
      )}
      {const enclosureDurationLabel = $derived(
        enclosureKind
          ? formatEnclosureDuration(article.enclosure_duration_seconds)
          : '',
      )}
      {const audioEnclosureUrl = $derived(
        enclosureKind === 'audio'
          ? safeEnclosureHttpUrl(article.enclosure_url)
          : null,
      )}
      {const readingTimeLabel = $derived(
        formatReadingTimeMinutes(article.reading_time_minutes),
      )}
      {const authorDisplay = $derived(article.author?.trim() || '')}
      {const authorSearchHref = $derived(buildAuthorSearchHref(article.author))}
      {const hasCardMedia = $derived(
        !isCompact &&
          Boolean(
            article.image_url &&
            shouldShowCardThumbnail(article, brokenThumbnails),
          ),
      )}
      <div
        in:fly={{ y: 8, duration: 200, easing: cubicOut }}
        class={[
          'article-card-wrapper relative overflow-x-clip',
          { 'z-[38]': isOverflowOpen, 'overflow-visible': isOverflowOpen },
        ]}
      >
        <!-- Swipe Action Indicators -->
        {#if swipeIndicator}
          <div
            class="pointer-events-none absolute inset-0 z-0 transition-opacity duration-200"
            style="background: {swipeIndicator.background}; opacity: {swipeIndicator.opacity};"
          >
            {#if swipeIndicator.direction === 'right'}
              <div class="flex h-full items-center justify-start px-6">
                <div class="flex items-center gap-2 text-white font-bold">
                  {#if swipeIndicator.label === 'Restore'}
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="20"
                      height="20"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                    >
                      <path
                        d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"
                      /><path d="M3 3v5h5" />
                    </svg>
                  {:else}
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="20"
                      height="20"
                      viewBox="0 0 24 24"
                      fill={swipeIndicator.willUnsave ? 'none' : 'currentColor'}
                      stroke="currentColor"
                      stroke-width="2"
                    >
                      <path
                        d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"
                      />
                    </svg>
                  {/if}
                  {swipeIndicator.label}
                </div>
              </div>
            {:else}
              <div class="flex h-full items-center justify-end px-6">
                <div class="flex items-center gap-2 text-white font-bold">
                  {swipeIndicator.label}
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                  >
                    <path d="M3 6h18" /><path
                      d="M19 6v14c1 1-1 2-2 2H7c-1 0-2-1-2-2V6"
                    /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                  </svg>
                </div>
              </div>
            {/if}
          </div>
        {/if}

        <article
          id="article-{article.id}"
          data-article-id={article.id}
          data-stream-density={streamDensity}
          {@attach fromAction(trackArticleVisibility, () => article.id)}
          onfocusin={() => (focusedIndex = i)}
          class={[
            isCompact
              ? 'glass-card glass-card-hover article-card article-card-compact group relative flex min-h-12 flex-col overflow-visible p-0'
              : i === 0
                ? `glass-card glass-card-hover article-card article-card-lead group relative flex flex-col overflow-visible p-0 ${hasCardMedia ? 'min-h-[240px] md:min-h-[320px] article-card-has-media' : 'min-h-[180px] md:min-h-[224px]'}`
                : `glass-card glass-card-hover article-card group relative flex min-h-[180px] flex-col overflow-visible p-0 md:min-h-[224px]${hasCardMedia ? ' article-card-has-media' : ''}`,
            {
              'article-swiping':
                activeSwipeId === article.id && swipeDirection === 'horizontal',
            },
          ]}
          style="touch-action: pan-y pinch-zoom; --swipe-offset: {swipeOffset}px;"
          onpointerdown={(e) => handlePointerDown(e, article.id)}
          onpointermove={(e) => handlePointerMove(e, article.id)}
          onpointerup={(e) => handlePointerUp(e, article.id)}
          onpointercancel={(e) => handlePointerCancel(e, article.id)}
        >
          {#if hasCardMedia && article.image_url}
            <div
              class="article-card-media pointer-events-none absolute inset-0 z-0 overflow-hidden bg-surface-950"
            >
              <img
                src={article.image_url}
                alt=""
                class="article-card-image h-full w-full object-cover opacity-90"
                loading={i < 2 ? 'eager' : 'lazy'}
                decoding="async"
                fetchpriority={i < 2 ? 'high' : 'low'}
                onerror={() =>
                  markThumbnailBroken(article.id, article.image_url)}
                {@attach fromAction(monitorThumbnailImage, () => ({
                  articleId: article.id,
                  imageUrl: article.image_url,
                }))}
              />
              <div class="article-card-scrim absolute inset-0"></div>
            </div>
          {/if}

          {#snippet clusterPanelBlock()}
            {#if clusterMembers.length > 0 && isClusterExpanded}
              <div
                transition:slide={{ duration: 180, easing: cubicOut }}
                id="cluster-sources-{article.id}"
                data-cluster-panel={article.id}
                data-card-action-cluster
                role="region"
                aria-label="Other feeds covering {article.title}"
                class={isCompact
                  ? 'mx-[var(--fmm-mobile-gutter)] mb-2 border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-3 py-2 text-xs text-[var(--fmm-ink-secondary)] md:mx-3.5'
                  : 'mb-2.5 border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-xs text-[var(--fmm-ink-secondary)]'}
              >
                <ul class="space-y-1.5">
                  {#each clusterMembers as member (member.id)}
                    <li
                      class="flex flex-wrap items-center justify-between gap-2"
                    >
                      <div class="flex min-w-0 items-center gap-2">
                        <a
                          href={buildReaderArticleHref(member.id, {
                            from: currentStreamOrigin(),
                          })}
                          class="inline-flex min-h-11 min-w-0 items-center py-2 font-medium text-[var(--fmm-ink)] underline-offset-2 hover:text-[var(--fmm-accent)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)] md:min-h-0 md:py-0"
                          onauxclick={(e) => {
                            e.stopPropagation();
                            if (e.button === 1 && !e.altKey) {
                              writeReaderQueue();
                            }
                          }}
                          onclick={(e) =>
                            handleClusterMemberLinkClick(e, article, member)}
                        >
                          <span class="truncate">
                            {member.feedTitle || 'Unknown'}
                          </span>
                        </a>
                        {#if member.read}
                          <span class="text-[10px] text-[var(--fmm-ink-muted)]">
                            Read
                          </span>
                        {/if}
                      </div>
                      {#if member.commentsUrl}
                        <a
                          href={member.commentsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          referrerpolicy="no-referrer"
                          class="inline-flex min-h-11 shrink-0 items-center gap-1 px-1.5 py-2 text-[11px] text-primary-300 underline-offset-2 hover:text-primary-200 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400 md:min-h-0 md:px-0 md:py-0"
                          aria-label="Discussion on {member.feedTitle ||
                            'Unknown'}"
                          onclick={(e) => e.stopPropagation()}
                        >
                          Discussion
                        </a>
                      {/if}
                    </li>
                  {/each}
                </ul>
              </div>
            {/if}
          {/snippet}

          {#snippet autoHideAttributionBlock()}
            {#if (isBoostReview || (article.hidden && article.hide_reason === 'preference_model')) && article.matched_features?.length}
              <div
                class={isCompact
                  ? 'relative z-20 px-[var(--fmm-mobile-gutter)] pb-2 md:px-3.5'
                  : 'relative z-20'}
              >
                <AutoHideAttribution
                  features={article.matched_features}
                  {archivingPrefId}
                  compact
                  offline={isSyntheticFallback}
                  onArchive={(feature, trigger) =>
                    void archivePreferenceFromCard(
                      feature,
                      article.id,
                      trigger,
                    )}
                />
              </div>
            {/if}
          {/snippet}

          {#snippet expandedArticleBodyBlock()}
            {#if isArticleExpanded}
              <div
                transition:slide={{ duration: 180, easing: cubicOut }}
                id="article-inline-body-{article.id}"
                data-inline-article-body={article.id}
                data-card-action-cluster
                role="region"
                aria-label="Expanded article content for {article.title}"
                class={isCompact
                  ? 'article-inline-panel relative z-10 border-t border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-[var(--fmm-mobile-gutter)] py-3.5 text-[var(--fmm-ink)] md:px-4 md:py-4'
                  : 'article-inline-panel relative z-10 border-t border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-[var(--fmm-mobile-gutter)] py-4 text-[var(--fmm-ink)] md:px-6 md:py-5'}
              >
                {#if !expandedBodyState || expandedBodyState.status === 'loading'}
                  <div
                    role="status"
                    aria-live="polite"
                    class="flex items-center gap-2.5 py-2 text-sm text-[var(--fmm-ink-muted)]"
                  >
                    <span
                      class="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--fmm-accent)] border-t-transparent"
                      aria-hidden="true"
                    ></span>
                    <span>Loading article…</span>
                  </div>
                {:else}
                  {#if expandedBodyState.notice}
                    <div
                      data-inline-article-notice
                      class="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-3 py-2 text-xs text-[var(--fmm-ink-secondary)]"
                    >
                      <span>{expandedBodyState.notice}</span>
                      <a
                        href={readerAppHref(article)}
                        class="font-medium text-[var(--fmm-accent)] underline underline-offset-2 hover:text-[var(--fmm-accent-fg)]"
                        onauxclick={(e) => {
                          e.stopPropagation();
                          if (e.button === 1 && !e.altKey) {
                            writeReaderQueue();
                          }
                        }}
                        onclick={(e) => {
                          e.stopPropagation();
                          if (e.button !== 0 || e.altKey) return;
                          if (e.metaKey || e.ctrlKey || e.shiftKey) {
                            writeReaderQueue();
                            return;
                          }
                          e.preventDefault();
                          void openArticle(article, { modeOverride: 'app' });
                        }}
                      >
                        Open full reader
                      </a>
                    </div>
                  {/if}

                  {#if deferredInlineHtml !== inlineHtml}
                    <button
                      type="button"
                      data-inline-show-images={article.id}
                      class="mb-3 inline-flex min-h-9 items-center border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-2.5 py-1 text-xs font-medium text-[var(--fmm-ink-secondary)] hover:text-[var(--fmm-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fmm-focus-ring)]"
                      onclick={(e) => {
                        e.stopPropagation();
                        e.currentTarget
                          .closest<HTMLElement>('[data-inline-article-body]')
                          ?.querySelector<HTMLElement>(
                            '[data-inline-open-reader]',
                          )
                          ?.focus({ preventScroll: true });
                        deferredImageArticleIds.delete(article.id);
                      }}
                    >
                      Show images
                    </button>
                  {/if}

                  {#if expandedBodyState.content}
                    <div
                      class="article-inline-body max-w-3xl text-sm leading-relaxed md:text-[0.9375rem]"
                      data-inline-article-html
                    >
                      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                      {@html deferredInlineHtml}
                    </div>
                  {/if}
                {/if}

                <div
                  data-inline-article-footer
                  class="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--fmm-rule)] pt-3"
                >
                  <a
                    href={readerAppHref(article)}
                    data-inline-open-reader={article.id}
                    class="inline-flex min-h-9 items-center gap-1.5 text-xs font-medium text-[var(--fmm-accent)] underline-offset-2 transition-colors hover:text-[var(--fmm-accent-fg)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fmm-focus-ring)]"
                    onauxclick={(e) => {
                      e.stopPropagation();
                      if (e.button === 1 && !e.altKey) {
                        writeReaderQueue();
                      }
                    }}
                    onclick={(e) => {
                      e.stopPropagation();
                      if (e.button !== 0 || e.altKey) return;
                      if (e.metaKey || e.ctrlKey || e.shiftKey) {
                        writeReaderQueue();
                        return;
                      }
                      e.preventDefault();
                      void openArticle(article, { modeOverride: 'app' });
                    }}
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
                      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" /><path
                        d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"
                      />
                    </svg>
                    <span>Open in reader</span>
                  </a>

                  <button
                    type="button"
                    data-inline-collapse={article.id}
                    class="inline-flex min-h-9 items-center gap-1.5 border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-2.5 py-1 text-xs font-medium text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fmm-focus-ring)]"
                    aria-label="Collapse {article.title}"
                    title="Collapse article (e)"
                    onmousedown={(e) => e.stopPropagation()}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      e.stopPropagation();
                      collapseArticleExpanded(article.id);
                    }}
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
                      <path d="m18 15-6-6-6 6" />
                    </svg>
                    <span>Collapse</span>
                  </button>
                </div>
              </div>
            {/if}
          {/snippet}

          <!-- Keep compact actions in the same stacking context as the inline panel. -->
          <div
            class={isCompact
              ? 'relative flex flex-col md:flex-row md:items-center md:gap-2'
              : 'contents'}
          >
            <div
              {@attach fromAction(bindCardBody, () => article)}
              class={isCompact
                ? 'article-card-body relative z-10 flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col justify-center gap-1 px-[var(--fmm-mobile-gutter)] py-2 md:flex-row md:items-center md:gap-2.5 md:px-3.5 md:py-1.5'
                : hasCardMedia
                  ? i === 0
                    ? 'article-card-body relative z-10 flex flex-1 cursor-pointer flex-col justify-between gap-10 px-[var(--fmm-mobile-gutter)] pt-3.5 md:gap-14 md:px-7 md:pt-5'
                    : 'article-card-body relative z-10 flex flex-1 cursor-pointer flex-col justify-between gap-7 px-[var(--fmm-mobile-gutter)] pt-3.5 md:gap-10 md:px-6 md:pt-4'
                  : i === 0
                    ? 'article-card-body relative z-10 flex flex-1 cursor-pointer flex-col px-[var(--fmm-mobile-gutter)] pt-5 md:px-7 md:pt-7'
                    : 'article-card-body relative z-10 flex flex-1 cursor-pointer flex-col px-[var(--fmm-mobile-gutter)] pt-4 md:px-6 md:pt-5'}
            >
              {#if isCompact}
                <div
                  class="flex min-w-0 flex-1 flex-col gap-1 md:flex-row md:items-center md:gap-2.5"
                >
                  <span
                    class="article-source-badge inline-flex w-fit max-w-[9rem] shrink-0 items-center truncate text-[11px] font-bold uppercase tracking-[0.06em]"
                    style="color: var(--fmm-accent);"
                  >
                    <span class="truncate">
                      {#if article.feed_title_highlight}
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html sanitizeHtml(article.feed_title_highlight)}
                      {:else}
                        {article.feed_title || 'Unknown'}
                      {/if}
                    </span>
                  </span>

                  <h2
                    id="article-title-{article.id}"
                    class={[
                      'min-w-0 flex-1 text-sm font-semibold leading-snug md:truncate',
                      { 'opacity-65': !isBoostReview && article.read },
                    ]}
                    style="color: var(--fmm-ink);"
                  >
                    <a
                      href={articleHref(article)}
                      target={articleMode(article) === 'tab'
                        ? '_blank'
                        : undefined}
                      rel={articleMode(article) === 'tab'
                        ? 'noopener noreferrer'
                        : undefined}
                      class="article-card-link article-card-title no-underline transition-colors focus-visible:outline-none"
                      onfocus={() => (focusedIndex = i)}
                      onauxclick={(e) =>
                        handleArticleLinkActivation(e, article)}
                      onclick={(e) => handleArticleLinkActivation(e, article)}
                    >
                      {#if article.title_highlight}
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html sanitizeHtml(article.title_highlight)}
                      {:else if effectiveKeywordSpotlights.length > 0}
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html getSpotlightedTitleHtml(article.title)}
                      {:else}
                        {article.title}
                      {/if}
                    </a>
                  </h2>

                  <div
                    class="flex shrink-0 flex-wrap items-center gap-2 text-xs"
                    style="color: var(--fmm-ink-muted);"
                  >
                    {#if authorSearchHref}
                      <a
                        href={authorSearchHref}
                        data-author-search-link
                        data-card-action
                        class="article-author-link inline-flex max-w-[9rem] min-w-0 items-center truncate text-[11px] font-medium underline-offset-2 transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                        title={`More articles by ${authorDisplay}`}
                        onmousedown={(e) => e.stopPropagation()}
                        onpointerdown={(e) => e.stopPropagation()}
                        onpointerup={(e) => e.stopPropagation()}
                        onauxclick={(e) => e.stopPropagation()}
                        onclick={(e) => e.stopPropagation()}
                      >
                        <span class="truncate">{authorDisplay}</span>
                      </a>
                    {/if}
                    {#if clusterMembers.length > 0}
                      <button
                        type="button"
                        data-cluster-toggle={article.id}
                        data-card-action
                        aria-expanded={isClusterExpanded}
                        aria-controls="cluster-sources-{article.id}"
                        class="article-cluster-badge inline-flex min-h-11 items-center gap-1 rounded-none px-2.5 py-2 text-[11px] font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)] md:min-h-0 md:px-2 md:py-0.5"
                        onpointerdown={(e) => e.stopPropagation()}
                        onpointerup={(e) => e.stopPropagation()}
                        onclick={(e) => {
                          e.stopPropagation();
                          toggleClusterExpanded(article.id);
                        }}
                      >
                        <span>
                          Also in {clusterSiblingFeedCount}
                          {clusterSiblingFeedCount === 1 ? 'feed' : 'feeds'}
                        </span>
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.25"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                          class={[
                            'transition-transform duration-150',
                            { 'rotate-180': isClusterExpanded },
                          ]}
                        >
                          <path d="m6 9 6 6 6-6" />
                        </svg>
                      </button>
                    {/if}
                    {#if showSavedProgress && readingProgressPercent !== null}
                      <span
                        data-reading-progress-cue
                        class="inline-flex max-w-[10rem] items-center gap-1 truncate border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2 py-0.5 text-[11px] font-medium text-[var(--fmm-accent-fg)]"
                        title={readingProgressHeading
                          ? `${readingProgressPercent}% · ${readingProgressHeading}`
                          : `${readingProgressPercent}% read`}
                      >
                        <span class="shrink-0 tabular-nums">
                          {readingProgressPercent}%
                        </span>
                        {#if readingProgressHeading}
                          <span aria-hidden="true" class="shrink-0 opacity-70">
                            ·
                          </span>
                          <span class="truncate">{readingProgressHeading}</span>
                        {/if}
                      </span>
                    {:else if !isBoostReview && article.read}
                      <span
                        class="article-read-cue inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fmm-ink-muted)]"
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
                          aria-hidden="true"
                        >
                          <path d="m5 12 4 4L19 6" />
                        </svg>
                        Read
                      </span>
                    {/if}
                    <span class="flex shrink-0 items-center gap-1 tabular-nums">
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                      >
                        <circle cx="12" cy="12" r="10" /><polyline
                          points="12 6 12 12 16 14"
                        />
                      </svg>
                      {timeAgo(articleDate)}
                    </span>
                    {#if enclosureKind}
                      <span
                        data-enclosure-badge
                        data-enclosure-kind={enclosureKind}
                        class="article-enclosure-badge inline-flex items-center gap-1 rounded-none px-1.5 py-0.5 text-[11px] font-medium"
                      >
                        {enclosureKind === 'video' ? 'Video' : 'Audio'}
                        {#if enclosureDurationLabel}
                          · {enclosureDurationLabel}
                        {/if}
                      </span>
                      {#if audioEnclosureUrl}
                        <span
                          data-audio-queue-actions
                          class="inline-flex items-center gap-1"
                        >
                          <button
                            type="button"
                            data-audio-queue-next
                            data-card-action
                            class="article-enclosure-badge inline-flex items-center gap-1 rounded-none px-1.5 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                            aria-label={`Play next: ${article.title}`}
                            onmousedown={(e) => e.stopPropagation()}
                            onpointerdown={(e) => e.stopPropagation()}
                            onpointerup={(e) => e.stopPropagation()}
                            onauxclick={(e) => e.stopPropagation()}
                            onclick={(e) =>
                              queueAudioFromCard(
                                e,
                                article,
                                audioEnclosureUrl,
                                'next',
                              )}
                          >
                            Play next
                          </button>
                          <button
                            type="button"
                            data-audio-queue-last
                            data-card-action
                            class="article-enclosure-badge inline-flex items-center gap-1 rounded-none px-1.5 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                            aria-label={`Add to Up Next: ${article.title}`}
                            onmousedown={(e) => e.stopPropagation()}
                            onpointerdown={(e) => e.stopPropagation()}
                            onpointerup={(e) => e.stopPropagation()}
                            onauxclick={(e) => e.stopPropagation()}
                            onclick={(e) =>
                              queueAudioFromCard(
                                e,
                                article,
                                audioEnclosureUrl,
                                'last',
                              )}
                          >
                            Add to Up Next
                          </button>
                        </span>
                      {/if}
                    {/if}
                    {#if readingTimeLabel}
                      <span
                        data-reading-time-cue
                        class="inline-flex items-center gap-1 tabular-nums opacity-85"
                      >
                        <span aria-hidden="true" class="opacity-60">·</span>
                        <span>{readingTimeLabel}</span>
                      </span>
                    {/if}
                  </div>
                  {#if enableTagging || (article.user_tags && article.user_tags.length > 0)}
                    <ArticleTagEditor
                      bind:this={tagEditorsByArticleId[article.id]}
                      articleId={article.id}
                      tags={article.user_tags ?? []}
                      suggestions={tagSuggestions}
                      compact
                      disabled={!enableTagging ||
                        isSyntheticFallback ||
                        browserOffline}
                      {onTagClick}
                      onClose={() => focusArticleCardLink(article.id)}
                      onTagsChange={(id, nextTags) => {
                        articles = articles.map((entry) =>
                          entry.id === id
                            ? { ...entry, user_tags: nextTags }
                            : entry,
                        );
                        onArticleTagsChange?.(id, nextTags);
                      }}
                    />
                  {/if}
                </div>
              {:else}
                <div
                  class={[
                    'article-card-meta flex flex-wrap items-center gap-x-2 gap-y-1 text-xs',
                    { 'mb-2': !hasCardMedia },
                  ]}
                  style={hasCardMedia
                    ? undefined
                    : 'color: var(--fmm-ink-muted);'}
                >
                  <span
                    class="article-source-badge inline-flex items-center text-[11px] font-bold uppercase tracking-[0.08em]"
                    style={hasCardMedia
                      ? undefined
                      : 'color: var(--fmm-accent);'}
                  >
                    <span>
                      {#if article.feed_title_highlight}
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html sanitizeHtml(article.feed_title_highlight)}
                      {:else}
                        {article.feed_title || 'Unknown'}
                      {/if}
                    </span>
                  </span>
                  {#if authorSearchHref}
                    <a
                      href={authorSearchHref}
                      data-author-search-link
                      data-card-action
                      class="article-author-link inline-flex max-w-[11rem] min-w-0 items-center truncate text-[11px] font-medium underline-offset-2 transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                      title={`More articles by ${authorDisplay}`}
                      onmousedown={(e) => e.stopPropagation()}
                      onpointerdown={(e) => e.stopPropagation()}
                      onpointerup={(e) => e.stopPropagation()}
                      onauxclick={(e) => e.stopPropagation()}
                      onclick={(e) => e.stopPropagation()}
                    >
                      <span class="truncate">{authorDisplay}</span>
                    </a>
                  {/if}
                  {#if clusterMembers.length > 0}
                    <button
                      type="button"
                      data-cluster-toggle={article.id}
                      data-card-action
                      aria-expanded={isClusterExpanded}
                      aria-controls="cluster-sources-{article.id}"
                      class="article-cluster-badge inline-flex min-h-11 items-center gap-1 rounded-none px-2.5 py-2 text-[11px] font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)] md:min-h-0 md:px-2 md:py-0.5"
                      onpointerdown={(e) => e.stopPropagation()}
                      onpointerup={(e) => e.stopPropagation()}
                      onclick={(e) => {
                        e.stopPropagation();
                        toggleClusterExpanded(article.id);
                      }}
                    >
                      <span>
                        Also in {clusterSiblingFeedCount}
                        {clusterSiblingFeedCount === 1 ? 'feed' : 'feeds'}
                      </span>
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2.25"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                        class={[
                          'transition-transform duration-150',
                          { 'rotate-180': isClusterExpanded },
                        ]}
                      >
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </button>
                  {/if}
                  <span class="flex items-center gap-1">
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                    >
                      <circle cx="12" cy="12" r="10" /><polyline
                        points="12 6 12 12 16 14"
                      />
                    </svg>
                    {timeAgo(articleDate)}
                  </span>
                  {#if enclosureKind}
                    <span
                      data-enclosure-badge
                      data-enclosure-kind={enclosureKind}
                      class="article-enclosure-badge inline-flex items-center gap-1 rounded-none px-1.5 py-0.5 text-[11px] font-medium"
                    >
                      {enclosureKind === 'video' ? 'Video' : 'Audio'}
                      {#if enclosureDurationLabel}
                        · {enclosureDurationLabel}
                      {/if}
                    </span>
                    {#if audioEnclosureUrl}
                      <span
                        data-audio-queue-actions
                        class="inline-flex items-center gap-1"
                      >
                        <button
                          type="button"
                          data-audio-queue-next
                          data-card-action
                          class="article-enclosure-badge inline-flex items-center gap-1 rounded-none px-1.5 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                          aria-label={`Play next: ${article.title}`}
                          onmousedown={(e) => e.stopPropagation()}
                          onpointerdown={(e) => e.stopPropagation()}
                          onpointerup={(e) => e.stopPropagation()}
                          onauxclick={(e) => e.stopPropagation()}
                          onclick={(e) =>
                            queueAudioFromCard(
                              e,
                              article,
                              audioEnclosureUrl,
                              'next',
                            )}
                        >
                          Play next
                        </button>
                        <button
                          type="button"
                          data-audio-queue-last
                          data-card-action
                          class="article-enclosure-badge inline-flex items-center gap-1 rounded-none px-1.5 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                          aria-label={`Add to Up Next: ${article.title}`}
                          onmousedown={(e) => e.stopPropagation()}
                          onpointerdown={(e) => e.stopPropagation()}
                          onpointerup={(e) => e.stopPropagation()}
                          onauxclick={(e) => e.stopPropagation()}
                          onclick={(e) =>
                            queueAudioFromCard(
                              e,
                              article,
                              audioEnclosureUrl,
                              'last',
                            )}
                        >
                          Add to Up Next
                        </button>
                      </span>
                    {/if}
                  {/if}
                  {#if readingTimeLabel}
                    <span
                      data-reading-time-cue
                      class="inline-flex items-center gap-1 tabular-nums opacity-85"
                    >
                      <span aria-hidden="true" class="opacity-60">·</span>
                      <span>{readingTimeLabel}</span>
                    </span>
                  {/if}
                  {#if showSavedProgress && readingProgressPercent !== null}
                    <span
                      data-reading-progress-cue
                      class="ml-auto inline-flex max-w-[16rem] items-center gap-1 truncate border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2 py-0.5 text-[11px] font-medium text-[var(--fmm-accent-fg)]"
                      title={readingProgressHeading
                        ? `${readingProgressPercent}% · ${readingProgressHeading}`
                        : `${readingProgressPercent}% read`}
                    >
                      <span class="shrink-0 tabular-nums">
                        {readingProgressPercent}%
                      </span>
                      {#if readingProgressHeading}
                        <span aria-hidden="true" class="shrink-0 opacity-70">
                          ·
                        </span>
                        <span class="truncate">{readingProgressHeading}</span>
                      {/if}
                    </span>
                  {:else if !isBoostReview && article.read}
                    <span
                      class="article-read-cue ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fmm-ink-muted)]"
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
                        aria-hidden="true"
                      >
                        <path d="m5 12 4 4L19 6" />
                      </svg>
                      Read
                    </span>
                  {/if}
                </div>

                <div class="flex flex-col">
                  {@render clusterPanelBlock()}

                  <h2
                    id="article-title-{article.id}"
                    class={[
                      i === 0
                        ? 'max-w-3xl text-2xl font-extrabold leading-tight tracking-tight md:text-3xl'
                        : 'max-w-3xl text-lg font-bold leading-snug tracking-tight md:text-xl',
                      { 'opacity-65': !isBoostReview && article.read },
                    ]}
                    style={hasCardMedia ? undefined : 'color: var(--fmm-ink);'}
                  >
                    <a
                      href={articleHref(article)}
                      target={articleMode(article) === 'tab'
                        ? '_blank'
                        : undefined}
                      rel={articleMode(article) === 'tab'
                        ? 'noopener noreferrer'
                        : undefined}
                      class="article-card-link article-card-title no-underline transition-colors focus-visible:outline-none"
                      onfocus={() => (focusedIndex = i)}
                      onauxclick={(e) =>
                        handleArticleLinkActivation(e, article)}
                      onclick={(e) => handleArticleLinkActivation(e, article)}
                    >
                      {#if article.title_highlight}
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html sanitizeHtml(article.title_highlight)}
                      {:else if effectiveKeywordSpotlights.length > 0}
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html getSpotlightedTitleHtml(article.title)}
                      {:else}
                        {article.title}
                      {/if}
                    </a>
                  </h2>

                  {#if formattedSummary && !isArticleExpanded}
                    <div
                      class={i === 0
                        ? 'article-card-summary mt-2 max-w-3xl line-clamp-3 text-sm leading-relaxed prose prose-sm md:text-[0.9375rem]'
                        : 'article-card-summary mt-1.5 max-w-3xl line-clamp-2 text-sm leading-relaxed prose prose-sm'}
                      style={hasCardMedia
                        ? undefined
                        : 'color: var(--fmm-ink-secondary);'}
                    >
                      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                      {@html formattedSummary}
                    </div>
                  {/if}

                  {@render autoHideAttributionBlock()}
                </div>
              {/if}
            </div>

            {#if !isCompact && (enableTagging || (article.user_tags && article.user_tags.length > 0))}
              <div
                class="relative z-30 px-[var(--fmm-mobile-gutter)] pt-2 md:px-5"
              >
                <ArticleTagEditor
                  bind:this={tagEditorsByArticleId[article.id]}
                  articleId={article.id}
                  tags={article.user_tags ?? []}
                  suggestions={tagSuggestions}
                  compact
                  disabled={!enableTagging ||
                    isSyntheticFallback ||
                    browserOffline}
                  {onTagClick}
                  onClose={() => focusArticleCardLink(article.id)}
                  onTagsChange={(id, nextTags) => {
                    articles = articles.map((entry) =>
                      entry.id === id
                        ? { ...entry, user_tags: nextTags }
                        : entry,
                    );
                    onArticleTagsChange?.(id, nextTags);
                  }}
                />
              </div>
            {/if}

            <div
              class={isCompact
                ? 'relative z-20 flex shrink-0 items-center justify-end gap-0.5 px-[var(--fmm-mobile-gutter)] pb-1.5 md:px-2 md:py-1'
                : 'relative z-20 mt-auto flex items-center justify-end gap-0.5 px-[var(--fmm-mobile-gutter)] pt-2 pb-2 md:gap-1 md:px-5 md:pt-4 md:pb-3.5'}
            >
              {#if isBoostReview}
                <div
                  role="presentation"
                  data-card-action-cluster
                  class="mr-auto flex items-center gap-0.5 md:gap-1"
                  onpointerdown={(e) => e.stopPropagation()}
                  onpointerup={(e) => e.stopPropagation()}
                  onclick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    class={[
                      'card-action-btn',
                      { 'card-action-btn-expanded': isArticleExpanded },
                    ]}
                    data-expand-article={article.id}
                    data-card-action
                    aria-expanded={isArticleExpanded}
                    aria-controls="article-inline-body-{article.id}"
                    aria-label={isArticleExpanded
                      ? `Collapse ${article.title}`
                      : `Expand ${article.title}`}
                    title={isArticleExpanded
                      ? 'Collapse article (e)'
                      : 'Expand article (e)'}
                    onmousedown={(e) => e.stopPropagation()}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onauxclick={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      e.stopPropagation();
                      void toggleArticleExpanded(article);
                    }}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                      class={[
                        'transition-transform duration-150',
                        { 'rotate-180': isArticleExpanded },
                      ]}
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                    <span class={isCompact ? 'hidden' : 'hidden md:inline'}>
                      {isArticleExpanded ? 'Collapse' : 'Expand'}
                    </span>
                  </button>
                  <ToggleButton
                    class="card-action-btn"
                    pressedClass="card-action-btn-saved"
                    disabled={isPending}
                    pressed={isSaved}
                    label="Save"
                    accessibleLabel={`Save ${article.title}`}
                    contextKey={article.title}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      e.stopPropagation();
                      void interact(article.id, 'save');
                    }}
                    title={isSaved ? 'Remove from Saved (s)' : 'Save (s)'}
                  >
                    {#snippet icon()}
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill={isSaved ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        stroke-width="2"
                        aria-hidden="true"
                      >
                        <path
                          d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"
                        />
                      </svg>
                    {/snippet}
                  </ToggleButton>
                </div>
                <div
                  role="presentation"
                  data-card-action-cluster
                  class="ml-auto flex items-center"
                  onpointerdown={(e) => e.stopPropagation()}
                  onpointerup={(e) => e.stopPropagation()}
                  onclick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    class="card-boost-btn inline-flex items-center gap-2 rounded-none border px-4 py-2 text-sm font-semibold text-[var(--fmm-accent-fg)] transition hover:border-primary-400/60 hover:bg-[var(--fmm-surface-active)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400/60 {article.thumbs_up ||
                    article.boosted
                      ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)]'
                      : 'border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)]'}"
                    aria-disabled={isPending}
                    aria-busy={isPending}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      if (guardAriaDisabledClick(e, isPending)) return;
                      e.stopPropagation();
                      void interact(article.id, 'boost');
                    }}
                    onkeydown={(e) => {
                      guardAriaDisabledKeydown(e, isPending);
                    }}
                    aria-label="Keep &amp; boost {article.title}"
                    title="Restore to feeds and strongly boost relevance"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill={article.thumbs_up || article.boosted
                        ? 'currentColor'
                        : 'none'}
                      stroke="currentColor"
                      stroke-width="2"
                      aria-hidden="true"
                    >
                      <path
                        d="m12 2 2.9 6.2L21 10l-6 3.8L16.7 20 12 16.7 7.3 20 8 13.8 2 10l6.1-1.8Z"
                      />
                    </svg>
                    Keep &amp; boost
                  </button>
                </div>
              {:else}
                <div
                  role="presentation"
                  data-card-action-cluster
                  class="flex items-center gap-0.5 md:mr-auto md:gap-1"
                  onpointerdown={(e) => e.stopPropagation()}
                  onpointerup={(e) => e.stopPropagation()}
                  onclick={(e) => e.stopPropagation()}
                >
                  {#if cardActions.canRestore}
                    <button
                      type="button"
                      class="card-action-btn card-action-desktop"
                      aria-disabled={isPending}
                      aria-busy={isPending}
                      onpointerdown={(e) => e.stopPropagation()}
                      onpointerup={(e) => e.stopPropagation()}
                      onclick={(e) => {
                        if (guardAriaDisabledClick(e, isPending)) return;
                        e.stopPropagation();
                        void interact(article.id, 'restore');
                      }}
                      onkeydown={(e) => {
                        guardAriaDisabledKeydown(e, isPending);
                      }}
                      aria-label="Restore {article.title}"
                      title="Restore article"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                      >
                        <path
                          d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"
                        /><path d="M3 3v5h5" />
                      </svg>
                      <span class={isCompact ? 'hidden' : undefined}>
                        Restore
                      </span>
                    </button>
                  {:else if cardActions.canHide}
                    <button
                      type="button"
                      class="card-action-btn card-action-desktop"
                      aria-disabled={isPending}
                      aria-busy={isPending}
                      onpointerdown={(e) => e.stopPropagation()}
                      onpointerup={(e) => e.stopPropagation()}
                      onclick={(e) => {
                        if (guardAriaDisabledClick(e, isPending)) return;
                        e.stopPropagation();
                        void interact(article.id, 'hide');
                      }}
                      onkeydown={(e) => {
                        guardAriaDisabledKeydown(e, isPending);
                      }}
                      aria-label="Hide {article.title}"
                      title="Hide article (h)"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="15"
                        height="15"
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
                      <span class={isCompact ? 'hidden' : undefined}>Hide</span>
                    </button>
                  {/if}
                  <button
                    type="button"
                    class={[
                      'card-action-btn',
                      { 'card-action-btn-expanded': isArticleExpanded },
                    ]}
                    data-expand-article={article.id}
                    data-card-action
                    aria-expanded={isArticleExpanded}
                    aria-controls="article-inline-body-{article.id}"
                    aria-label={isArticleExpanded
                      ? `Collapse ${article.title}`
                      : `Expand ${article.title}`}
                    title={isArticleExpanded
                      ? 'Collapse article (e)'
                      : 'Expand article (e)'}
                    onmousedown={(e) => e.stopPropagation()}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onauxclick={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      e.stopPropagation();
                      void toggleArticleExpanded(article);
                    }}
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      aria-hidden="true"
                      class={[
                        'transition-transform duration-150',
                        { 'rotate-180': isArticleExpanded },
                      ]}
                    >
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                    <span class={isCompact ? 'hidden' : 'hidden md:inline'}>
                      {isArticleExpanded ? 'Collapse' : 'Expand'}
                    </span>
                  </button>
                  <ToggleButton
                    class="card-action-btn"
                    pressedClass="card-action-btn-saved"
                    disabled={isPending}
                    pressed={isSaved}
                    label="Save"
                    accessibleLabel={`Save ${article.title}`}
                    labelClass={isCompact ? 'hidden' : 'hidden md:inline'}
                    contextKey={article.title}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      e.stopPropagation();
                      void interact(article.id, 'save');
                    }}
                    title={isSaved ? 'Remove from Saved (s)' : 'Save (s)'}
                  >
                    {#snippet icon()}
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill={isSaved ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        stroke-width="2"
                        aria-hidden="true"
                      >
                        <path
                          d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"
                        />
                      </svg>
                    {/snippet}
                  </ToggleButton>
                  {#if discussionHref}
                    <a
                      href={discussionHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerpolicy="no-referrer"
                      data-card-action
                      class="card-action-btn card-action-desktop no-underline"
                      aria-label="Discuss {article.title}"
                      title="Open discussion (c)"
                      onpointerdown={(e) => e.stopPropagation()}
                      onpointerup={(e) => e.stopPropagation()}
                      onclick={(e) => e.stopPropagation()}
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
                        <path
                          d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
                        />
                      </svg>
                      <span class={isCompact ? 'hidden' : 'hidden md:inline'}>
                        Discuss
                      </span>
                    </a>
                  {/if}
                </div>
                <div
                  role="presentation"
                  data-card-action-cluster
                  class="flex items-center gap-0.5 md:gap-1"
                  onpointerdown={(e) => e.stopPropagation()}
                  onpointerup={(e) => e.stopPropagation()}
                  onclick={(e) => e.stopPropagation()}
                >
                  <ToggleButton
                    class="card-action-btn"
                    pressedClass="card-action-btn-liked"
                    disabled={isPending}
                    onpointerdown={(e) => e.stopPropagation()}
                    onpointerup={(e) => e.stopPropagation()}
                    onclick={(e) => {
                      e.stopPropagation();
                      void interact(article.id, 'thumbs_up');
                    }}
                    pressed={Boolean(article.thumbs_up)}
                    label={`Like ${article.title}`}
                    iconOnly
                    contextKey={article.title}
                    title="Like article"
                  >
                    {#snippet icon()}
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill={article.thumbs_up ? 'currentColor' : 'none'}
                        stroke="currentColor"
                        stroke-width="2"
                        aria-hidden="true"
                      >
                        <path d="M7 10v12" />
                        <path
                          d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2h0a3.13 3.13 0 0 1 3 3.88Z"
                        />
                      </svg>
                    {/snippet}
                  </ToggleButton>
                  {#if cardActions.canDislike}
                    <button
                      type="button"
                      class={[
                        'card-action-btn',
                        {
                          'card-action-btn-disliked': Boolean(
                            article.thumbs_down || article.rejected,
                          ),
                        },
                      ]}
                      aria-disabled={isPending}
                      aria-busy={isPending}
                      onpointerdown={(e) => e.stopPropagation()}
                      onpointerup={(e) => e.stopPropagation()}
                      onclick={(e) => {
                        if (guardAriaDisabledClick(e, isPending)) return;
                        e.stopPropagation();
                        void interact(article.id, 'thumbs_down');
                      }}
                      onkeydown={(e) => {
                        guardAriaDisabledKeydown(e, isPending);
                      }}
                      aria-label="Dislike and hide {article.title}"
                      title="Dislike and hide article"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill={article.thumbs_down || article.rejected
                          ? 'currentColor'
                          : 'none'}
                        stroke="currentColor"
                        stroke-width="2"
                        aria-hidden="true"
                      >
                        <path d="M17 14V2" />
                        <path
                          d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22h0a3.13 3.13 0 0 1-3-3.88Z"
                        />
                      </svg>
                    </button>
                  {/if}
                  <details
                    class="relative"
                    data-article-overflow
                    onpointerdown={(e) =>
                      prepareOverflowPointerDown(e, article)}
                    onfocusin={handleOverflowFocusIn}
                    ontoggle={(e) => handleOverflowToggle(e, article)}
                    {@attach fromAction(disclosureMenu, () => ({
                      groupSelector: '[data-article-overflow]',
                      onOpenChange: (open) => {
                        if (!open) {
                          clearClosedOverflowMenuState(article.id);
                          if (overflowRestoreCardFocusId === article.id) {
                            overflowRestoreCardFocusId = null;
                          }
                        }
                      },
                      onEscapeClose: () => {
                        if (overflowRestoreCardFocusId !== article.id) {
                          return false;
                        }
                        overflowRestoreCardFocusId = null;
                        focusArticleCardLink(article.id);
                        return true;
                      },
                    }))}
                  >
                    <summary
                      class="card-action-btn list-none"
                      aria-label="More actions for {article.title}"
                      title="More actions"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="currentColor"
                        aria-hidden="true"
                      >
                        <circle cx="5" cy="12" r="1.5" />
                        <circle cx="12" cy="12" r="1.5" />
                        <circle cx="19" cy="12" r="1.5" />
                      </svg>
                    </summary>
                    <div
                      data-article-overflow-menu
                      class="absolute right-0 z-40 flex min-w-56 flex-col gap-0.5 overflow-y-auto overscroll-contain whitespace-nowrap border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] p-1 shadow-md {overflowPlacement ===
                      'down'
                        ? 'top-full mt-1.5'
                        : 'bottom-full mb-1.5'}"
                      role="group"
                      aria-label="Article actions"
                      style={overflowMaxHeight !== null
                        ? `max-height: ${overflowMaxHeight}px;`
                        : undefined}
                    >
                      {#if articleMode(article) === 'tab'}
                        <a
                          href={readerAppHref(article)}
                          class="article-menu-item no-underline"
                          aria-label="Open in reader {article.title}"
                          onauxclick={(e) => {
                            if (e.button === 1 && !e.altKey) {
                              closeDisclosureMenu(e.currentTarget, {
                                preventScroll: true,
                              });
                              writeReaderQueue();
                            }
                          }}
                          onclick={(e) => {
                            if (e.button !== 0 || e.altKey) return;
                            if (e.metaKey || e.ctrlKey || e.shiftKey) {
                              closeDisclosureMenu(e.currentTarget, {
                                preventScroll: true,
                              });
                              writeReaderQueue();
                              return;
                            }
                            e.preventDefault();
                            closeDisclosureMenu(e.currentTarget, {
                              focusSummary: false,
                            });
                            void openArticle(article, { modeOverride: 'app' });
                          }}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                          >
                            <path
                              d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"
                            /><path
                              d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"
                            />
                          </svg>
                          Open in reader
                        </a>
                      {/if}
                      {#if cardActions.canRestore}
                        <button
                          type="button"
                          class="article-menu-item article-menu-item-mobile md:hidden"
                          aria-label="Restore {article.title}"
                          disabled={isPending}
                          onclick={(e) => {
                            closeDisclosureMenu(e.currentTarget);
                            void interact(article.id, 'restore');
                          }}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                          >
                            <path
                              d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"
                            /><path d="M3 3v5h5" />
                          </svg>
                          Restore
                        </button>
                      {:else if cardActions.canHide}
                        <button
                          type="button"
                          class="article-menu-item article-menu-item-mobile md:hidden"
                          aria-label="Hide {article.title}"
                          disabled={isPending}
                          onclick={(e) => {
                            closeDisclosureMenu(e.currentTarget);
                            void interact(article.id, 'hide');
                          }}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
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
                          Hide
                        </button>
                      {/if}
                      {#if !browserOffline && !isSyntheticFallback && !article.local_only}
                        <button
                          type="button"
                          class="article-menu-item"
                          aria-haspopup="dialog"
                          aria-label="Ranking signals for {article.title}"
                          onclick={(event) => {
                            closeDisclosureMenu(event.currentTarget, {
                              preventScroll: true,
                            });
                            rankingArticle = {
                              id: article.id,
                              title: article.title,
                            };
                          }}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            aria-hidden="true"
                          >
                            <circle cx="12" cy="12" r="10" />
                            <path d="M12 11v5M12 8h.01" />
                          </svg>
                          Ranking signals
                        </button>
                      {/if}
                      <div
                        class="my-0.5 flex flex-col gap-0.5 border-y border-[var(--fmm-rule)] py-1"
                        role="group"
                        aria-label="Snooze {article.title}"
                        data-article-snooze-menu
                      >
                        {#if isArticleSnoozed(article.snoozed_until)}
                          <div
                            class="px-2.5 py-0.5 text-[11px] font-medium text-[var(--fmm-ink-secondary)]"
                          >
                            Snoozed until {formatArticleSnoozedUntil(
                              article.snoozed_until as number,
                            )}
                          </div>
                          <button
                            type="button"
                            class="article-menu-item"
                            aria-label="Unsnooze {article.title}"
                            disabled={isPending}
                            onclick={(e) => {
                              const restoreCardFocus =
                                overflowRestoreCardFocusId === article.id;
                              overflowRestoreCardFocusId = null;
                              closeDisclosureMenu(e.currentTarget, {
                                focusSummary: !restoreCardFocus,
                              });
                              if (restoreCardFocus) {
                                focusArticleCardLink(article.id);
                              }
                              unsnoozeArticle(article.id);
                            }}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              aria-hidden="true"
                            >
                              <circle cx="12" cy="12" r="9" />
                              <path d="M12 7v5l3 2" />
                            </svg>
                            Unsnooze
                          </button>
                        {:else}
                          <div
                            class="px-2.5 py-0.5 text-[11px] font-semibold tracking-wider text-[var(--fmm-ink-muted)] uppercase"
                          >
                            Snooze
                          </div>
                        {/if}
                        {#each ARTICLE_SNOOZE_PRESETS as preset (preset.id)}
                          <button
                            type="button"
                            class="article-menu-item"
                            data-article-snooze-preset={preset.id}
                            aria-label="{getArticleSnoozePresetLabel(
                              preset,
                            )} — Snooze {article.title}"
                            disabled={isPending}
                            onclick={(e) => {
                              const restoreCardFocus =
                                overflowRestoreCardFocusId === article.id;
                              overflowRestoreCardFocusId = null;
                              closeDisclosureMenu(e.currentTarget, {
                                focusSummary: !restoreCardFocus,
                              });
                              if (restoreCardFocus) {
                                focusArticleCardLink(article.id);
                              }
                              snoozeArticle(article.id, preset);
                            }}
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="15"
                              height="15"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              aria-hidden="true"
                            >
                              <circle cx="12" cy="13" r="8" />
                              <path d="M12 9v4l2 2" />
                              <path d="M5 3 2 6" />
                              <path d="m22 6-3-3" />
                            </svg>
                            {getArticleSnoozePresetLabel(preset)}
                          </button>
                        {/each}
                      </div>
                      {#if discussionHref}
                        <a
                          href={discussionHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          referrerpolicy="no-referrer"
                          class="article-menu-item no-underline"
                          aria-label="Open discussion for {article.title}"
                          onclick={(e) => {
                            closeDisclosureMenu(e.currentTarget);
                          }}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                          >
                            <path
                              d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
                            />
                          </svg>
                          Open discussion
                        </a>
                      {/if}
                      <button
                        type="button"
                        class="article-menu-item"
                        aria-label="Send to external service: {article.title}"
                        title="Send to external service (Shift+S)"
                        onclick={(e) => {
                          closeDisclosureMenu(e.currentTarget);
                          void sendArticleToExternalService(article);
                        }}
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M22 2 11 13" /><path
                            d="m22 2-7 20-4-9-9-4Z"
                          />
                        </svg>
                        Send to external service
                      </button>
                      <button
                        type="button"
                        class="article-menu-item"
                        aria-label="Share {article.title}"
                        onclick={(e) => {
                          closeDisclosureMenu(e.currentTarget);
                          void shareArticle(article);
                        }}
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <circle cx="18" cy="5" r="3" /><circle
                            cx="6"
                            cy="12"
                            r="3"
                          /><circle cx="18" cy="19" r="3" /><path
                            d="m8.6 13.5 6.8 4"
                          /><path d="m15.4 6.5-6.8 4" />
                        </svg>
                        Share
                      </button>
                      <button
                        type="button"
                        class="article-menu-item"
                        aria-label={article.read
                          ? `Mark as unread ${article.title}`
                          : `Mark as read ${article.title}`}
                        title={article.read
                          ? 'Mark as unread (m)'
                          : 'Mark as read (m)'}
                        disabled={isPending}
                        onclick={(e) => {
                          closeDisclosureMenu(e.currentTarget);
                          void interact(
                            article.id,
                            article.read ? 'unread' : 'read',
                          );
                        }}
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m5 12 4 4L19 6" />
                        </svg>
                        {article.read ? 'Mark as unread' : 'Mark as read'}
                      </button>
                      <button
                        type="button"
                        class="article-menu-item"
                        aria-label="Mark above as read {article.title}"
                        title="Mark above as read (Shift+K)"
                        disabled={!hasUnreadAbove}
                        onclick={(e) => {
                          closeDisclosureMenu(e.currentTarget);
                          void markPositionalAsRead(article.id, 'above');
                        }}
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m18 15-6-6-6 6" />
                          <path d="M5 5h14" />
                        </svg>
                        Mark above as read
                      </button>
                      <button
                        type="button"
                        class="article-menu-item"
                        aria-label="Mark below as read {article.title}"
                        title="Mark below as read (Shift+J)"
                        disabled={!hasUnreadBelow}
                        onclick={(e) => {
                          closeDisclosureMenu(e.currentTarget);
                          void markPositionalAsRead(article.id, 'below');
                        }}
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="16"
                          height="16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m6 9 6 6 6-6" />
                          <path d="M5 19h14" />
                        </svg>
                        Mark below as read
                      </button>
                      {#if article.feed_id}
                        {const muteAuthorName = $derived(
                          sanitizeMuteRuleValue(article.author),
                        )}
                        {const muteTags = $derived(
                          parseArticleTags(article.categories),
                        )}
                        {#if muteAuthorName || muteTags.length > 0}
                          <div
                            class="my-0.5 border-t border-[var(--fmm-rule)]"
                            role="separator"
                          ></div>
                          {#if muteAuthorName}
                            <button
                              type="button"
                              class="article-menu-item"
                              data-mute-author
                              aria-label="Mute author {muteAuthorName}"
                              title="Mute author: {muteAuthorName}"
                              disabled={Boolean(mutingRuleKey)}
                              onclick={(e) => {
                                closeDisclosureMenu(e.currentTarget);
                                void muteRuleFromCard(
                                  article,
                                  'author',
                                  muteAuthorName,
                                );
                              }}
                            >
                              <svg
                                xmlns="http://www.w3.org/2000/svg"
                                width="16"
                                height="16"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                class="shrink-0"
                                aria-hidden="true"
                              >
                                <circle cx="12" cy="12" r="10" />
                                <path d="m4.9 4.9 14.2 14.2" />
                              </svg>
                              <span class="max-w-48 truncate">
                                Mute author: {muteAuthorName}
                              </span>
                            </button>
                          {/if}
                          {#each muteTags as tag (tag)}
                            <button
                              type="button"
                              class="article-menu-item"
                              data-mute-tag={tag}
                              aria-label="Mute tag {tag}"
                              title="Mute tag: {tag}"
                              disabled={Boolean(mutingRuleKey)}
                              onclick={(e) => {
                                closeDisclosureMenu(e.currentTarget);
                                void muteRuleFromCard(article, 'tag', tag);
                              }}
                            >
                              <svg
                                xmlns="http://www.w3.org/2000/svg"
                                width="16"
                                height="16"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="2"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                class="shrink-0"
                                aria-hidden="true"
                              >
                                <path
                                  d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"
                                />
                                <circle
                                  cx="7.5"
                                  cy="7.5"
                                  r=".5"
                                  fill="currentColor"
                                />
                              </svg>
                              <span class="max-w-48 truncate">
                                Mute tag: {tag}
                              </span>
                            </button>
                          {/each}
                        {/if}
                      {/if}
                    </div>
                  </details>
                </div>
              {/if}
            </div>
          </div>
          {@render expandedArticleBodyBlock()}
          {#if isCompact}
            {@render clusterPanelBlock()}
            {@render autoHideAttributionBlock()}
          {/if}
          {#if showSavedProgress && readingProgressPercent !== null}
            <div
              data-reading-progress-bar
              role="progressbar"
              aria-label="Reading progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={readingProgressPercent}
              class="relative z-20 h-[3px] w-full overflow-hidden rounded-b-[inherit] bg-[var(--fmm-surface)]"
            >
              <div
                class="h-full bg-primary-500 transition-[width] duration-200"
                style="width: {readingProgressPercent}%;"
              ></div>
            </div>
          {/if}
        </article>
      </div>
    {/each}
  </div>

  {#if openingArticle}
    <div
      class="pointer-events-none fixed inset-x-0 top-20 z-[70] flex justify-center px-4"
    >
      <div
        class="flex items-center gap-3 border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] px-4 py-3 shadow-md"
        in:fade={{ duration: 160 }}
        out:fade={{ duration: 160 }}
      >
        <div
          class="h-4 w-4 animate-spin rounded-full border-2 border-[var(--fmm-accent)] border-t-transparent"
        ></div>
        <div class="flex flex-col">
          <span class="text-sm font-semibold text-[var(--fmm-ink)]">
            {openingArticle.label}
          </span>
          <span class="text-xs text-[var(--fmm-ink-muted)]">
            Please wait a moment.
          </span>
        </div>
      </div>
    </div>
  {/if}
{/if}

{#if rankingArticle}
  <RankingSignalsDialog
    article={rankingArticle}
    onClose={() => (rankingArticle = null)}
  />
{/if}

<!-- Keep the sentinel mounted when the current batch is triaged away. -->
{#if showInfiniteScroll || pendingRestoreState}
  <div
    bind:this={sentinelEl}
    class="stream-focus-region flex min-h-32 items-center justify-center"
    tabindex="-1"
    role={loadMoreError || retryingLoadMore ? undefined : 'status'}
    aria-live={loadMoreError || retryingLoadMore ? undefined : 'polite'}
    aria-atomic={loadMoreError || retryingLoadMore ? undefined : 'true'}
    aria-busy={loadingMore ||
      (articles.length === 0 && hasMore && !loadMoreError)}
  >
    {#if pendingRestoreState && (loadMoreError || resumingScrollRestore)}
      <div class="flex flex-col items-center gap-2 py-2">
        <PaginationControl
          bind:buttonEl={retryButtonEl}
          summary={`Stopped at page ${page} of ${pendingRestoreState.page} · ${articles.length} ${articles.length === 1 ? 'story' : 'stories'} loaded.`}
          label="Resume position"
          busyLabel="Resuming…"
          busyAnnouncement="Resuming your reading position."
          busy={loadingMore}
          disabled={Object.keys(pendingArticleIds).length > 0}
          error={loadMoreError
            ? loadMoreUnauthorized
              ? 'Session expired — sign in to restore your reading position.'
              : 'Could not restore your reading position.'
            : ''}
          onActivate={(button) => resumeScrollPosition(button)}
        />
        {#if loadMoreUnauthorized}
          <a
            data-load-more-signin
            href={buildSignInHref(
              pageStore.url.pathname,
              pageStore.url.search,
              pageStore.url.hash,
            )}
            class="btn btn-sm preset-filled-primary-500"
          >
            Sign in
          </a>
        {/if}
      </div>
    {:else if loadMoreError || retryingLoadMore}
      <div class="flex flex-col items-center gap-2 py-2">
        <PaginationControl
          bind:buttonEl={retryButtonEl}
          label="Retry"
          busyLabel="Loading…"
          busyAnnouncement="Loading more articles."
          busy={loadingMore}
          disabled={Object.keys(pendingArticleIds).length > 0}
          error={loadMoreError
            ? loadMoreUnauthorized
              ? 'Session expired — sign in to load more articles.'
              : 'Could not load more articles.'
            : ''}
          onActivate={(button) =>
            loadMore({ manualRetry: true, trigger: button })}
        />
        {#if loadMoreUnauthorized}
          <a
            data-load-more-signin
            href={buildSignInHref(
              pageStore.url.pathname,
              pageStore.url.search,
              pageStore.url.hash,
            )}
            class="btn btn-sm preset-filled-primary-500"
          >
            Sign in
          </a>
        {/if}
      </div>
    {:else if loadingMore || (articles.length === 0 && hasMore)}
      <div
        class="flex flex-col items-center gap-3 text-sm"
        style="color: var(--fmm-ink-secondary);"
      >
        <div class="flex items-center gap-2">
          <div
            class="h-2.5 w-2.5 animate-bounce rounded-full bg-primary-400 [animation-delay:-0.2s]"
          ></div>
          <div
            class="h-2.5 w-2.5 animate-bounce rounded-full bg-primary-400 [animation-delay:-0.1s]"
          ></div>
          <div
            class="h-2.5 w-2.5 animate-bounce rounded-full bg-primary-400"
          ></div>
        </div>
        <div class="flex items-center gap-3">
          <div
            class="h-4 w-4 animate-spin rounded-full border-2 border-primary-500 border-t-transparent"
          ></div>
          <span class="font-medium">Loading more articles...</span>
        </div>
      </div>
    {:else if !hasMore && articles.length > 0}
      <p class="text-sm" style="color: var(--fmm-ink-muted);">
        No more articles to show.
      </p>
    {/if}
  </div>
{/if}

<style>
  .stream-focus-region:focus {
    outline: 2px solid var(--fmm-focus-ring);
    outline-offset: 3px;
  }
  .article-card {
    transform: translate3d(var(--swipe-offset), 0, 0);
    transition:
      transform 0.3s cubic-bezier(0.4, 0, 0.2, 1),
      border-color 0.35s cubic-bezier(0.4, 0, 0.2, 1),
      box-shadow 0.35s cubic-bezier(0.4, 0, 0.2, 1);
  }

  .article-card.article-swiping {
    transition: none;
    will-change: transform;
    user-select: none;
  }

  .article-card :global(button),
  .article-card :global(a) {
    touch-action: manipulation;
  }

  .card-action-btn-expanded {
    color: var(--fmm-accent-fg);
  }

  .article-inline-body {
    color: var(--fmm-ink);
    overflow-wrap: anywhere;
  }

  .article-inline-body :global(p) {
    margin-bottom: 0.9rem;
  }

  .article-inline-body :global(p:last-child) {
    margin-bottom: 0;
  }

  .article-inline-body :global(a[href]) {
    color: var(--fmm-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .article-inline-body :global(ul),
  .article-inline-body :global(ol) {
    margin: 0.75rem 0;
    padding-left: 1.35rem;
  }

  .article-inline-body :global(ul) {
    list-style: disc;
  }

  .article-inline-body :global(ol) {
    list-style: decimal;
  }

  .article-inline-body :global(blockquote) {
    margin: 0.9rem 0;
    border-left: 2px solid var(--fmm-accent-rule);
    background: var(--fmm-surface-active);
    padding: 0.65rem 1rem;
    font-style: italic;
  }

  .article-inline-body :global(pre) {
    margin: 0.9rem 0;
    overflow-x: auto;
    border: 1px solid var(--fmm-rule);
    background: var(--fmm-canvas);
    padding: 0.75rem 0.9rem;
    font-size: 0.8125rem;
  }

  .article-inline-body :global(img[data-deferred-src]),
  .article-inline-body :global(img[data-deferred-srcset]) {
    display: none;
  }

  .article-inline-body :global(img) {
    margin: 0.75rem 0;
    max-width: 100%;
    height: auto;
  }

  .article-menu-item {
    display: flex;
    flex-shrink: 0;
    min-height: 2.75rem;
    width: 100%;
    align-items: center;
    gap: 0.75rem;
    border-radius: 0.25rem;
    padding: 0.5rem 0.75rem;
    color: var(--fmm-ink);
    text-align: left;
    text-decoration: none;
    font-size: 0.875rem;
  }

  .article-menu-item:hover {
    background: color-mix(in oklch, var(--color-primary-500) 14%, transparent);
  }

  .article-menu-item:focus-visible {
    background: color-mix(in oklch, var(--color-primary-500) 18%, transparent);
    outline: 2px solid var(--fmm-focus-ring);
    outline-offset: 2px;
  }

  .article-menu-item:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }

  @media (min-width: 768px) {
    .article-menu-item-mobile {
      display: none;
    }
  }

  [data-article-overflow] > summary::-webkit-details-marker {
    display: none;
  }

  @media (hover: hover) and (pointer: fine) {
    .article-card:hover:not(.article-swiping):not(.article-card-compact) {
      transform: translate3d(var(--swipe-offset), -2px, 0);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .article-card,
    .article-card-image,
    .article-card-title,
    .article-card :global(button) {
      transition: none !important;
    }
  }
</style>
