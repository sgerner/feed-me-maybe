<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { fade, fly } from 'svelte/transition';
  import { flushSync, getContext, onMount, tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import {
    beforeNavigate,
    goto,
    invalidate,
    refreshAll,
  } from '$app/navigation';
  import {
    closeDisclosureMenu,
    disclosureMenu,
    isDisclosureOpen,
  } from '#lib/utils/disclosure-menu.ts';
  import {
    createFocusGuard,
    focusContentElement,
    focusElement,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    isBodyOrMissingFocus,
    type FocusGuard,
  } from '#lib/utils/focus.ts';
  import {
    attachFocusTrap,
    handleFocusTrapKeydown,
  } from '#lib/utils/focus-trap.ts';
  import {
    canTriggerSingleKeyShortcut,
    getSingleKeyShortcutsEnabled,
    isInteractiveTarget,
    SHORTCUT_SHELL_CONTEXT_KEY,
    type ShortcutKeyEvent,
    type ShortcutShellContext,
  } from '#lib/utils/keyboard-shortcuts.ts';
  import {
    areLanguagesEquivalent,
    DEFAULT_PREFERRED_READING_LANGUAGE,
    formatLanguageName,
    getLanguageDirection,
    resolveArticleLanguage,
  } from '#lib/utils/language.ts';
  import {
    formatEnclosureDuration,
    formatEnclosureSize,
    parseEnclosureDuration,
    resolveReaderEnclosure,
  } from '#lib/utils/enclosure.ts';
  import {
    findActiveChapterIndex,
    getCachedPodcastChapters,
    parsePodcastChaptersJson,
    setCachedPodcastChapters,
    type PodcastChapter,
  } from '#lib/utils/podcast-chapters.ts';
  import {
    findActiveTranscriptCueIndex,
    getCachedPodcastTranscript,
    parsePodcastTranscriptApiPayload,
    setCachedPodcastTranscript,
    type PodcastTranscriptPayload,
  } from '#lib/utils/podcast-transcript.ts';
  import {
    clearAudioTimestampLinks,
    linkifyAudioTimestamps,
  } from '#lib/utils/podcast-timestamps.ts';
  import {
    normalizeAudioPlaybackRate,
    normalizeAudioSkipSeconds,
  } from '#lib/constants/audio-playback.ts';
  import {
    clearEnclosureResumePosition,
    ENCLOSURE_PLAYBACK_RATES,
    ENCLOSURE_RESUME_SAVE_INTERVAL_MS,
    isNearEnclosureCompletion,
    readEnclosureResumePosition,
    writeEnclosureResumePosition,
    type EnclosurePlaybackRate,
  } from '#lib/client/enclosure-playback.ts';
  import {
    enqueueAudioTrack,
    formatAudioTime,
    getAudioPlayerState,
    getAudioResumePosition,
    isAudioTrackActive,
    loadAndPlayAudio,
    pauseAudio,
    seekAudioBy,
    seekAudioTo,
    setAudioPlaybackRate,
    toggleAudioPlayPause,
  } from '#lib/stores/audio-player.svelte.ts';
  import {
    notifyPlaybackStarted,
    registerPlaybackSource,
  } from '#lib/utils/media-session.ts';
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
    findSpeechBlockIndexForNode,
    formatPausedSpeechStatus,
    formatSpeechJumpMenuLabels,
    formatSpeechJumpToolbarLabel,
    formatSpeechRate,
    formatSpokenBlockDescription,
    getAvailableSpeechVoices,
    groupSpeechVoicesByLanguage,
    isScrollViewportAtCompletion,
    isSpeechPreferenceStorageEvent,
    MAX_SPEECH_RATE,
    MIN_SPEECH_RATE,
    READER_SPEECH_DESCRIPTION_ID,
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
    getActiveSpeechEngine,
    getReaderSpeech,
    getSpeechChunkOptions,
    isReaderSpeechSupported,
    prepareReaderSpeech,
    type ReaderUtterance,
  } from '#lib/client/reader-speech.ts';
  import type { SpeechEngine } from '#lib/speech-engine.ts';
  import {
    cycleReaderProgressIndicator,
    DEFAULT_READER_TYPOGRAPHY,
    FONT_SCALE_STEP,
    isDefaultReaderTypography,
    isReaderTypographyStorageEvent,
    MAX_FONT_SCALE,
    MIN_FONT_SCALE,
    READER_COLUMN_WIDTH_OPTIONS,
    READER_FONT_FAMILY_OPTIONS,
    READER_LINE_SPACING_OPTIONS,
    READER_PROGRESS_INDICATOR_OPTIONS,
    READER_SURFACE_THEME_OPTIONS,
    READER_TYPOGRAPHY_CHANGED_EVENT,
    readReaderTypography,
    resetReaderTypography,
    resolveReaderTypographyCssVars,
    writeReaderTypography,
    type ReaderColumnWidth,
    type ReaderFontFamily,
    type ReaderLineSpacing,
    type ReaderProgressIndicator,
    type ReaderSurfaceTheme,
    type ReaderTypographyPreferences,
  } from '#lib/reader-typography.ts';
  import {
    deferElementImageSources,
    extractArticleHeadings,
    extractSameDocumentFragment,
    formatContent,
    formatReadingProgressPill,
    formatReadingTimeMinutes,
    parseSrcsetCandidates,
    renderContent,
    resolveReaderAnchorFocusTarget,
    restoreElementImageSources,
    shouldToggleReaderOutline,
    stripHtmlToText,
    type ReaderHeading,
  } from '#lib/utils/format.ts';
  import {
    computeParagraphWordDiff,
    computeWordDiff,
  } from '#lib/utils/article-diff.ts';
  import {
    buildArticleMarkdownFilename,
    serializeArticleToMarkdown,
    type ArticleMarkdownContentSource,
  } from '#lib/utils/article-markdown.ts';
  import {
    extractArticleImages,
    getCanonicalImageKey,
    normalizeArticleImageUrl,
    normalizeImageTitleText,
    resolveArticleImageCaption,
    shouldShowArticleHero,
    type ArticleImage,
  } from '#lib/utils/article-images.ts';
  import {
    buildAuthorSearchHref,
    extractArticleLinks,
    isLinkBlogArticle,
    resolveArticleDiscussionUrl,
    resolveArticleFeedPermalink,
    resolveArticlePrimaryExternalUrl,
    resolveDiscoverableLinkedSite,
    resolveRedditThreadPermalink,
    type ExtractedArticleLink,
    type ReaderSiblingCoverage,
  } from '#lib/utils/article-links.ts';
  import {
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';
  import {
    applyDomKeywordSpotlights,
    applyDomSearchHighlightsWithMatches,
    clearDomKeywordSpotlights,
    getReaderHighlightTermsFromOrigin,
    setActiveDomSearchHighlight,
  } from '#lib/utils/search-highlights.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import AutoHideAttribution from '#lib/components/AutoHideAttribution.svelte';
  import ArticleNoteEditor from '#lib/components/ArticleNoteEditor.svelte';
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
    buildSignInHref,
    clearSessionExpired,
    markSessionExpired,
    subscribeSessionAuth,
  } from '#lib/client/auth.ts';
  import { openUrlInBackgroundTab } from '#lib/client/article-card.ts';
  import { notifyOutboxChangedEvent } from '#lib/client/mutation-lifecycle.ts';
  import { shouldRecordArticleOpen } from '#lib/client/open-article.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    computeActiveHeadingId,
    computeCollapsedOutlineScrollTop,
    computeFootnotePopoverPosition,
    computeReturnTargetScrollTop,
    computeSpeechComfortBottomLimit,
    createReadingProgressCache,
    createScrollFrameCoalescer,
    extractReaderLinkFragment,
    filterReaderOutlineHeadings,
    findReaderFragmentTarget,
    focusOutlineHeadingLink,
    FOOTNOTE_POPOVER_SCROLL_DISMISS_PX,
    getReaderScrollBehavior,
    getUnmodifiedPrimaryClickTarget,
    hasNonCollapsedTextSelection,
    hasReachedSavedReadThreshold,
    hasDetourMovedManually,
    openClosedDetailsAncestors,
    pageReaderScrollContainer,
    READING_CHECKPOINT_DEBOUNCE_MS,
    resolveClickTargetElement,
    resolveFootnotePreview,
    hasUsableElementRect,
    resolveHeadingElements,
    resolveHeadingStepTargetId,
    resolveHighlightStepTargetId,
    resolveReaderStepShortcut,
    scrollElementIntoContainer,
    scrollElementTo,
    shouldShowResumeCheckpointBanner,
    type CachedHeadingEntry,
    type FootnotePopoverRectLike,
    type ReaderReturnSpot,
    type ReadingCheckpointData,
    type ScrollIntoContainerOptions,
    type SteppedTargetPosition,
  } from '#lib/client/reader-scroll.ts';
  import {
    applyArticleHighlights,
    extractBlockHighlightAnchor,
    extractReadableParagraphBlocks,
    findFirstVisibleParagraphIndex,
    formatReaderQuoteMarkdown,
    normalizeHighlightText,
    resolveReaderSelection,
  } from '#lib/client/reader-selection.ts';
  import {
    MAX_HIGHLIGHT_NOTE_LENGTH,
    type ArticleHighlight,
  } from '#lib/utils/article-highlights.ts';
  import {
    extractMutationWatermarkMetadata,
    hasMutationWatermarkPayload,
    recordMutationWatermarkAndRefreshIfRolledBack,
  } from '#lib/client/watermark-sync.ts';
  import {
    executeDetachedReaderTriage,
    persistReaderStateSnapshot,
    READER_TRIAGE_NAVIGATION_WAIT_MS,
    waitForInFlightReaderTriage,
    type ReaderStateSnapshot,
  } from '#lib/client/reader-triage.ts';
  import {
    canRestoreReaderArticle,
    deriveInitialReaderHideReason,
    executeArticleTriage,
    invalidateReaderCounts,
    resolveReaderInteraction,
    resolveReaderToggleRead,
    resolveTriageErrorToastMessage,
    sendArticleToExternalService,
    shareArticleLink,
    type ReaderHideReason,
  } from '#lib/client/triage.ts';
  import {
    applyMutationToArticle,
    hasSyntheticOfflineFallback,
  } from '#lib/offline/state.ts';
  import { getCachedOfflineGlobalSettings } from '#lib/offline/store.ts';
  import {
    applyMutationToCachedArticle,
    cacheArticles,
    enqueueOfflineMutation,
    getCachedArticleById,
    getCachedArticles,
    getOfflineMutations,
    isTransientHttpStatus,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    OFFLINE_OUTBOX_CHANGE_EVENT,
    recordSettledOnlineSave,
    type OfflineArticle,
    type OfflineReadingCheckpoint,
  } from '#lib/offline/index.ts';
  import {
    applyUpgradedReaderContent,
    formatAiSummaryFetchError,
    formatFullTextFetchError,
    OFFLINE_AI_SUMMARY_NOTICE,
    OFFLINE_FULL_TEXT_NOTICE,
    READER_CONTENT_FETCH_TIMEOUT_MS,
    READER_OFFLINE_ABORT_REASON,
    READER_SUMMARY_FETCH_TIMEOUT_MS,
    READER_TRANSLATE_FETCH_TIMEOUT_MS,
    type ArticleUpdatedEventDetail,
    type ReaderCrawlStatus,
  } from '#lib/client/reader-crawl.ts';
  import { page } from '$app/state';
  import {
    READER_FOCUS_CONTEXT_KEY,
    type ReaderFocusContext,
  } from '#lib/utils/sidebar-state.ts';
  import RedditComments from '#lib/components/RedditComments.svelte';
  import RelatedReading from '#lib/components/RelatedReading.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    applyQueuePageResponse,
    buildQueueNextPageRequest,
    buildReaderArticleHref,
    canSkipServerNeighbors,
    extendReaderQueue,
    extractSameOriginReferrer,
    getPaginationAttemptKey,
    getQueueDismissalChange,
    isArticleDismissedFromStream,
    isSavedStreamOrigin,
    MAX_OVERLAPPING_QUEUE_PAGES,
    parseStoredReaderQueue,
    queueCanLoadMore,
    READER_QUEUE_STORAGE_KEY,
    resolveReaderReturnPath,
    serializeReaderQueue,
    shouldPrefetchReaderQueue,
    streamOriginsMatch,
    validateStreamOrigin,
    type ReaderQueue,
  } from '#lib/reader-queue.ts';
  import {
    ARTICLE_SNOOZE_PRESETS,
    formatArticleSnoozedUntil,
    getArticleSnoozePresetLabel,
    isArticleSnoozed,
    type ArticleSnoozePreset,
  } from '#lib/article-snooze.ts';
  type InteractionType =
    | 'thumbs_up'
    | 'thumbs_down'
    | 'save'
    | 'hide'
    | 'read'
    | 'unread'
    | 'snooze'
    | 'unsnooze';
  type ArticleRevisionSnapshot = {
    id: string;
    title: string;
    summary: string;
    content: string;
    captured_at: number;
  };
  type ArticleData = {
    id: string;
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
    title: string;
    author?: string | null;
    categories?: string | null;
    user_tags?: string[];
    note?: string | null;
    note_updated_at?: string | null;
    summary?: string | null;
    content?: string | null;
    feed_content?: string | null;
    archive_content?: string | null;
    archive_title?: string | null;
    has_archive_content?: boolean | number | null;
    body_origin?: string | null;
    reading_time_minutes?: number | null;
    image_url?: string | null;
    enclosure_url?: string | null;
    enclosure_type?: string | null;
    enclosure_kind?: string | null;
    enclosure_length?: number | null;
    enclosure_duration_seconds?: number | null;
    enclosure_chapters_url?: string | null;
    enclosure_chapters_type?: string | null;
    enclosure_transcript_url?: string | null;
    enclosure_transcript_type?: string | null;
    language?: string | null;
    feed_title?: string | null;
    feed_url?: string | null;
    feed_site_url?: string | null;
    feed_category?: string | null;
    feed_language?: string | null;
    feed_enabled?: boolean | number | null;
    feed_use_proxy?: boolean | number | null;
    feed_open_mode?: string | null;
    feed_audio_playback_rate?: number | null;
    feed_audio_skip_intro_secs?: number | null;
    feed_audio_skip_outro_secs?: number | null;
    feed_css_selector?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    content_updated_at?: number | null;
    revision_count?: number | null;
    latest_revision?: ArticleRevisionSnapshot | null;
    feed_id?: string | null;
    read?: boolean | null;
    read_at?: number | null;
    ai_summary?: string | null;
    thumbs_up?: boolean | null;
    boosted?: boolean | number | null;
    thumbs_down?: boolean | null;
    saved?: boolean | null;
    hidden?: boolean | null;
    hide_reason?: ReaderHideReason | null;
    matched_features?: AutoHideAttributionFeature[];
    explicitly_hidden?: boolean | number | null;
    rejected?: boolean | null;
    archive_url?: string | null;
    feed_remove_selector?: string | null;
    reading_progress_ratio?: number | null;
    reading_checkpoint_heading_id?: string | null;
    reading_checkpoint_heading_text?: string | null;
    reading_checkpoint_updated_at?: number | null;
  };

  type ArticleTranslationData = {
    article_id: string;
    target_lang: string;
    source_lang: string | null;
    content_hash: string;
    translated_title: string;
    translated_html: string;
    model: string;
    created_at: number;
    updated_at: number;
  };

  let {
    data: pageData,
  }: {
    data: {
      article: ArticleData;
      allTags?: string[];
      effectiveMode?: 'app' | 'iframe' | 'proxy' | 'archive';
      neighbors?: { previous: string | null; next: string | null };
      returnPath?: string;
      archiveFailed?: boolean;
      markedReadOnOpen?: boolean;
      crawlStatus?: ReaderCrawlStatus;
      canSummarize?: boolean;
      preferredReadingLanguage?: string;
      cachedTranslation?: ArticleTranslationData | null;
      previousServerStateAt?: number | null;
      serverStateAt?: number | null;
      previousServerRevision?: number;
      serverRevision?: number;
      stateLineageId?: string | null;
      previousStateHistoryAnchor?: string | null;
      stateHistoryAnchor?: string | null;
      stateAnchorPresent?: boolean;
      readingCheckpoint?: ReadingCheckpointData | null;
      highlights?: ArticleHighlight[];
      siblingCoverage?: ReaderSiblingCoverage[];
      offlineFallback?: boolean;
    };
  } = $props();

  let offlineHydratedArticle = $state<ArticleData | null>(null);
  let lastPageDataArticleRef: ArticleData = untrack(() => pageData.article);
  let isNavigatorOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let linkDropDetected = $state(false);
  const cachedArticleIds = new SvelteSet<string>();
  let cachedArticleIdsLoaded = $state(false);
  let recordedOfflineOpenId: string | null = null;
  let lastOfflineModeToastKey: string | null = null;

  const isSyntheticReaderFallback = $derived(
    hasSyntheticOfflineFallback(page.data, pageData),
  );
  const isOfflineReader = $derived(
    isNavigatorOffline ||
      linkDropDetected ||
      isSyntheticReaderFallback ||
      offlineHydratedArticle !== null,
  );
  const article = $derived(offlineHydratedArticle ?? pageData.article);
  const authorSearchHref = $derived(buildAuthorSearchHref(article.author));
  const siblingCoverage = $derived<ReaderSiblingCoverage[]>(
    isOfflineReader || !Array.isArray(pageData.siblingCoverage)
      ? []
      : pageData.siblingCoverage,
  );
  const requestedMode = $derived.by<
    'app' | 'iframe' | 'proxy' | 'archive' | null
  >(() => {
    const urlMode = page.url.searchParams.get('mode');
    return urlMode === 'app' ||
      urlMode === 'iframe' ||
      urlMode === 'proxy' ||
      urlMode === 'archive'
      ? urlMode
      : null;
  });
  const rawResolvedMode = $derived.by(() => {
    if (requestedMode) {
      return requestedMode;
    }
    if (
      pageData.effectiveMode === 'app' ||
      pageData.effectiveMode === 'iframe' ||
      pageData.effectiveMode === 'proxy' ||
      pageData.effectiveMode === 'archive'
    ) {
      return pageData.effectiveMode;
    }
    if (
      article.feed_open_mode === 'app' ||
      article.feed_open_mode === 'iframe' ||
      article.feed_open_mode === 'proxy' ||
      article.feed_open_mode === 'archive'
    ) {
      return article.feed_open_mode;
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
  const mode = $derived(
    isOfflineReader &&
      (rawResolvedMode === 'proxy' || rawResolvedMode === 'archive')
      ? 'app'
      : rawResolvedMode,
  );
  const shortcutShell = getContext<ShortcutShellContext | undefined>(
    SHORTCUT_SHELL_CONTEXT_KEY,
  );
  const readerFocus = getContext<ReaderFocusContext | undefined>(
    READER_FOCUS_CONTEXT_KEY,
  );
  const openAddFeed = getContext<
    | ((initialUrl?: string, options?: { autoPreview?: boolean }) => void)
    | undefined
  >('openAddFeed');
  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const readerFocusActive = $derived(Boolean(readerFocus?.active));

  function toggleReaderFocusMode() {
    readerFocus?.toggleFocusMode();
  }

  // Reactive interaction state
  let liked = $state(untrack(() => Boolean(article.thumbs_up)));
  let boosted = $state(untrack(() => Boolean(article.boosted)));
  let disliked = $state(
    untrack(() => Boolean(article.thumbs_down || article.rejected)),
  );
  let saved = $state(untrack(() => Boolean(article.saved)));
  let hidden = $state(untrack(() => Boolean(article.hidden)));
  let snoozedUntil = $state<number | null>(
    untrack(() =>
      typeof (article as ArticleData & { snoozed_until?: number | null })
        .snoozed_until === 'number'
        ? ((article as ArticleData & { snoozed_until?: number | null })
            .snoozed_until ?? null)
        : null,
    ),
  );
  let lastSnoozeArticleId = untrack(() => article.id);
  let readerSnoozeOpen = $state(false);
  let readerSnoozeDetailsEl = $state<HTMLDetailsElement | null>(null);
  const isSnoozed = $derived(isArticleSnoozed(snoozedUntil));
  $effect(() => {
    const currentId = article.id;
    if (currentId !== lastSnoozeArticleId) {
      lastSnoozeArticleId = currentId;
      const raw = (article as ArticleData & { snoozed_until?: number | null })
        .snoozed_until;
      snoozedUntil = typeof raw === 'number' ? raw : null;
      readerSnoozeOpen = false;
    }
  });
  let explicitlyHidden = $state(
    untrack(() => Boolean(article.explicitly_hidden)),
  );
  let hideReason = $state<ReaderHideReason | null>(
    untrack(() => deriveInitialReaderHideReason(article)),
  );
  let matchedFeatures = $state<AutoHideAttributionFeature[]>(
    untrack(() =>
      Array.isArray(article.matched_features)
        ? [...article.matched_features]
        : [],
    ),
  );
  let archivingPrefId = $state<string | null>(null);
  let attributionStatusAnnouncement = $state('');
  let codeCopyStatusAnnouncement = $state('');
  let codeCopyAnnouncementTimer: ReturnType<typeof setTimeout> | null = null;
  let codeCopyAnnouncementGen = 0;
  let attributionBannerEl = $state<HTMLElement | null>(null);
  let restoreStoryBannerButtonEl = $state<HTMLButtonElement | null>(null);
  let attributionMemoryLinkEl = $state<HTMLAnchorElement | null>(null);
  const showAutoHideAttributionBanner = $derived(
    hideReason === 'preference_model' && matchedFeatures.length > 0,
  );
  const attributionMemoryHref = $derived(
    matchedFeatures.length > 0
      ? `/settings/memory?pref=${encodeURIComponent(matchedFeatures[0]!.id)}`
      : '/settings/memory',
  );
  let read = $state(untrack(() => Boolean(article.read)));
  let pendingActionsByArticle = $state<Record<string, InteractionType>>({});
  const pendingAction = $derived(pendingActionsByArticle[article.id] ?? null);
  let readerComponentMounted = true;
  $effect(() => {
    readerComponentMounted = true;
    return () => {
      readerComponentMounted = false;
    };
  });
  let iframeLoading = $state(true);
  let iframeNoticeDismissed = $state(false);
  let iframeEl = $state<HTMLIFrameElement | null>(null);
  let iframeNoticeDismissButtonEl = $state<HTMLButtonElement | null>(null);
  let iframeLoadingOverlayEl = $state<HTMLDivElement | null>(null);
  let iframeLoadingDismissButtonEl = $state<HTMLButtonElement | null>(null);
  let backToListLinkEl = $state<HTMLAnchorElement | null>(null);
  let previousArticleLinkEl = $state<HTMLAnchorElement | null>(null);
  let loadMoreNextButtonEl = $state<HTMLButtonElement | null>(null);
  let lightboxOpen = $state(false);
  let lightboxIndex = $state(0);
  let mediaPictureSources = $state<Record<number, string>>({});
  let inlineImageFallbacks = $state<Record<number, string>>({});
  let failedLightboxPrimary = $state<Record<number, string>>({});
  let articleTitleEl = $state<HTMLHeadingElement | null>(null);
  let articleContentEl = $state<HTMLDivElement | null>(null);
  let focusedParagraphIndex = $state(-1);
  let activeFocusedParagraphEl: HTMLElement | null = null;
  let readerAuthorEl = $state<HTMLSpanElement | null>(null);
  let readerArticleEl = $state<HTMLElement | null>(null);
  let readerMoreActionsEl = $state<HTMLDivElement | null>(null);
  let lightboxBackdropEl = $state<HTMLDivElement | null>(null);
  let lightboxPreviouslyFocused: HTMLElement | null = null;
  let readerMoreOpen = $state(false);
  let readerMoreDetailsEl = $state<HTMLDetailsElement | null>(null);
  let readerMoreSummaryEl = $state<HTMLElement | null>(null);
  let fetchFullTextButtonEl = $state<HTMLButtonElement | null>(null);
  let ttsControlsEl = $state<HTMLDivElement | null>(null);
  let ttsToggleButtonEl: HTMLButtonElement | null = null;
  let readAloudButtonEl: HTMLButtonElement | null = null;
  let moreListenButtonEl: HTMLButtonElement | null = null;
  let moreSpeechToggleButtonEl: HTMLButtonElement | null = null;
  let moreStopButtonEl: HTMLButtonElement | null = null;
  let moreSpeechNavGroupEl = $state<HTMLDivElement | null>(null);
  let readingProgress = $state(0);
  let fetchedContent = $state<string | null>(null);
  let fetchedAiSummary = $state<string | null | undefined>(undefined);
  let crawledImageUrl = $state<string | null>(null);
  let crawledReadingTimeMinutes = $state<number | null | undefined>(undefined);
  let crawlStatus = $state<ReaderCrawlStatus>(
    untrack(() => pageData.crawlStatus ?? 'idle'),
  );
  let fetchingContent = $state(false);
  let fetchContentError = $state('');
  let fetchContentUnauthorized = $state(false);
  let summarizing = $state(false);
  let summarizeError = $state('');
  let summarizeUnauthorized = $state(false);
  let summarizeErrorStatus = $state<number | null>(null);
  let summarizeRetryable = $state(true);
  let summarizeRetryAt = $state<number | null>(null);
  let lastSummarizeForce = $state(false);
  let summarizeController: AbortController | null = null;
  let summarizeArticleButtonEl = $state<HTMLButtonElement | null>(null);
  let activeTranslation = $state<ArticleTranslationData | null>(
    untrack(() => pageData.cachedTranslation ?? null),
  );
  let showTranslation = $state(false);
  let translating = $state(false);
  let translateError = $state('');
  let translateUnauthorized = $state(false);
  let translateErrorStatus = $state<number | null>(null);
  let translateRetryable = $state(true);
  let translateRetryAt = $state<number | null>(null);
  let lastTranslateForce = $state(false);
  let translateController: AbortController | null = null;
  let translateArticleButtonEl = $state<HTMLButtonElement | null>(null);

  function formatSummarizeRetryTime(retryAt: number | null): string | null {
    if (
      typeof retryAt !== 'number' ||
      !Number.isFinite(retryAt) ||
      retryAt <= Date.now()
    ) {
      return null;
    }
    try {
      return new Intl.DateTimeFormat(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(retryAt));
    } catch {
      return new Date(retryAt).toLocaleTimeString([], {
        hour: 'numeric',
        minute: '2-digit',
      });
    }
  }

  const summarizeErrorDisplay = $derived.by(() => {
    if (!summarizeError) return '';
    const retryAfter = formatSummarizeRetryTime(summarizeRetryAt);
    if (!retryAfter) return summarizeError;
    const trimmed = summarizeError.trim();
    const needsPeriod = !/[.!?]$/.test(trimmed);
    return `${trimmed}${needsPeriod ? '.' : ''} Try again after ${retryAfter}.`;
  });
  const translateErrorDisplay = $derived.by(() => {
    if (!translateError) return '';
    const retryAfter = formatSummarizeRetryTime(translateRetryAt);
    if (!retryAfter) return translateError;
    const trimmed = translateError.trim();
    const needsPeriod = !/[.!?]$/.test(trimmed);
    return `${trimmed}${needsPeriod ? '.' : ''} Try again after ${retryAfter}.`;
  });
  const readerSignInHref = $derived(
    buildSignInHref(page.url.pathname, page.url.search, page.url.hash),
  );
  let fullTextConfirmed = $state(
    untrack(() => article.body_origin === 'crawled'),
  );
  let readerUserTags = $state<string[]>(
    untrack(() => (Array.isArray(article.user_tags) ? article.user_tags : [])),
  );
  let readerAllTags = $state<string[]>(
    untrack(() => (Array.isArray(pageData.allTags) ? pageData.allTags : [])),
  );
  let tagEditor = $state<ReturnType<typeof ArticleTagEditor>>();
  let noteEditor = $state<ReturnType<typeof ArticleNoteEditor>>();
  let readerSnoozeRestoreMainFocus = false;
  let readerNoteOverride = $state<{
    articleId: string;
    note: string;
    updatedAt: string | null;
  } | null>(null);
  const effectiveReaderNote = $derived(
    readerNoteOverride?.articleId === article.id
      ? readerNoteOverride.note
      : article.note,
  );
  const effectiveReaderNoteUpdatedAt = $derived(
    readerNoteOverride?.articleId === article.id
      ? readerNoteOverride.updatedAt
      : article.note_updated_at,
  );
  let lastTaggedArticleId = untrack(() => article.id);

  $effect(() => {
    const incomingId = article.id;
    const incomingNote = article.note;
    const incomingNoteUpdatedAt = article.note_updated_at;
    void incomingNote;
    void incomingNoteUpdatedAt;
    if (incomingId !== lastTaggedArticleId) {
      lastTaggedArticleId = incomingId;
      readerUserTags = Array.isArray(article.user_tags)
        ? article.user_tags
        : [];
    }
    readerNoteOverride = null;
    if (Array.isArray(pageData.allTags)) {
      readerAllTags = pageData.allTags;
    }
  });
  let archiveSnapshotConfirmed = $state(false);
  let fetchedArchiveContent = $state<string | null>(null);
  let fetchedArchiveTitle = $state<string | null>(null);
  let fetchedArchiveUrl = $state<string | null>(null);
  type ReaderContentSource = 'feed' | 'full' | 'archive';
  let selectedContentSource = $state<ReaderContentSource | null>(null);
  let heroImageBroken = $state(false);
  let outlineHeadings = $state<ReaderHeading[]>([]);
  let outlineOpen = $state(false);
  let outlineNavEl = $state<HTMLElement | null>(null);
  let activeHeadingId = $state('');
  let readerOutlineButton = $state<HTMLButtonElement | null>(null);
  let readerOutlineList = $state<HTMLOListElement | null>(null);
  type ReaderLinkSaveState =
    | { kind: 'saving' }
    | {
        kind: 'saved' | 'duplicate';
        articleId: string;
        articleTitle?: string;
      }
    | { kind: 'error'; message: string };
  let articleLinks = $state<ExtractedArticleLink[]>([]);
  let linksPanelOpen = $state(false);
  let linksNavEl = $state<HTMLElement | null>(null);
  let readerLinksButton = $state<HTMLButtonElement | null>(null);
  let linkSaveStates = $state<Record<string, ReaderLinkSaveState>>({});
  let returnPillEl = $state<HTMLDivElement | null>(null);
  let progressPillEl = $state<HTMLButtonElement | null>(null);
  let loadFullTextController: AbortController | null = null;
  let activeArticleId = '';
  let activeEmbeddedUrl = '';
  let iframeLoadTimeout: ReturnType<typeof setTimeout> | null = null;
  let lastInvalidatedReadOpenId: string | null = null;
  let readerNavigationSeq = 0;
  let restoringScroll = false;
  let mainScrollEl: HTMLElement | null = null;
  let cachedHeadingElements: CachedHeadingEntry[] = [];
  let lockedOutlineHeadingId = '';
  let outlineScrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let outlineScrollMaxTimer: ReturnType<typeof setTimeout> | null = null;
  let programmaticScroll = false;
  let programmaticScrollMode: ScrollBehavior = 'auto';
  let programmaticScrollOrigin: number | null = null;
  let programmaticScrollLastTop: number | null = null;
  let programmaticScrollTarget: number | null = null;
  let programmaticScrollTimer: ReturnType<typeof setTimeout> | null = null;
  let anchorReturn = $state<ReaderReturnSpot | null>(null);
  let resumeCheckpoint = $state<ReadingCheckpointData | null>(null);
  let checkpointDismissedForId = $state<string | null>(null);
  let checkpointBannerEl = $state<HTMLDivElement | null>(null);
  let searchHighlightMatches = $state.raw<HTMLElement[]>([]);
  let activeSearchMatchIndex = $state(0);
  let searchHighlightsDismissedForId = $state<string | null>(null);
  let searchHighlightAutoScrolledForId: string | null = null;
  let searchMatchBarEl = $state<HTMLDivElement | null>(null);
  let checkpointSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCheckpointPayload: {
    articleId: string;
    ratio: number;
    headingId: string | null;
    headingText: string | null;
  } | null = null;
  let lastSentCheckpointSignature = '';
  let autoMarkedReadForId = $state<string | null>(null);

  function clearProgrammaticScroll(): void {
    programmaticScroll = false;
    programmaticScrollOrigin = null;
    programmaticScrollLastTop = null;
    programmaticScrollTarget = null;
    if (programmaticScrollTimer !== null) {
      clearTimeout(programmaticScrollTimer);
      programmaticScrollTimer = null;
    }
  }

  function beginProgrammaticScroll(
    behavior: ScrollBehavior = 'smooth',
    targetTop: number | null = null,
    scrollEl?: HTMLElement | null,
  ): void {
    clearProgrammaticScroll();
    programmaticScroll = true;
    programmaticScrollMode = behavior;
    programmaticScrollOrigin = scrollEl ? scrollEl.scrollTop : null;
    programmaticScrollLastTop = programmaticScrollOrigin;
    programmaticScrollTarget =
      targetTop !== null ? Math.round(targetTop) : null;
    const timeoutMs = behavior === 'auto' ? 80 : 900;
    if (behavior === 'smooth' && scrollEl) {
      scrollEl.addEventListener('scrollend', clearProgrammaticScroll, {
        once: true,
      });
    }
    programmaticScrollTimer = setTimeout(() => {
      programmaticScroll = false;
      programmaticScrollOrigin = null;
      programmaticScrollLastTop = null;
      programmaticScrollTarget = null;
      programmaticScrollTimer = null;
    }, timeoutMs);
  }

  function isOnProgrammaticTrajectory(currentTop: number): boolean {
    if (programmaticScrollTarget === null) return true;
    if (Math.abs(currentTop - programmaticScrollTarget) <= 2) return true;
    if (programmaticScrollMode === 'auto') return false;
    if (
      programmaticScrollOrigin === null ||
      programmaticScrollLastTop === null
    ) {
      return true;
    }
    if (programmaticScrollTarget >= programmaticScrollOrigin) {
      return (
        currentTop >= programmaticScrollLastTop - 2 &&
        currentTop <= programmaticScrollTarget + 2
      );
    }
    return (
      currentTop <= programmaticScrollLastTop + 2 &&
      currentTop >= programmaticScrollTarget - 2
    );
  }

  const EMBEDDED_FRAME_LOAD_TIMEOUT_MS = 4000;
  const READER_MODE_SWITCHES = [
    { mode: 'app', label: 'Reader' },
    { mode: 'iframe', label: 'Iframe' },
    { mode: 'proxy', label: 'Proxy' },
    { mode: 'archive', label: 'Archive' },
  ] as const;

  let queueState = $state<ReaderQueue | null>(null);
  let dismissedQueueIds = $state<string[]>([]);
  let referrerStream = $state<string | null>(null);
  let prefetchInFlight: Promise<void> | null = null;
  let prefetchingQueue = $state(false);
  let failedPrefetchKey = $state<string | null>(null);

  const isRelatedArticle = $derived(
    page.url.searchParams.get('related') === '1',
  );
  const rawFrom = $derived(page.url.searchParams.get('from'));
  const validatedFrom = $derived(validateStreamOrigin(rawFrom));
  // A detour can change the status of an existing queue member, but never
  // supplies stream navigation, pagination, or a new list scroll target.
  const readerQueue = $derived(isRelatedArticle ? null : queueState);
  const readerIndex = $derived(readerQueue?.ids.indexOf(article.id) ?? -1);

  const shouldFilterNeighborsToCache = $derived(
    isOfflineReader && cachedArticleIdsLoaded,
  );

  function isNeighborCandidateEligible(
    candidateId: string | null | undefined,
  ): candidateId is string {
    if (!candidateId || dismissedQueueIds.includes(candidateId)) {
      return false;
    }
    if (shouldFilterNeighborsToCache && !cachedArticleIds.has(candidateId)) {
      return false;
    }
    return true;
  }

  const previousId = $derived.by(() => {
    if (isRelatedArticle) return null;
    if (readerIndex >= 0 && readerQueue) {
      for (let idx = readerIndex - 1; idx >= 0; idx--) {
        const candidate = readerQueue.ids[idx];
        if (isNeighborCandidateEligible(candidate)) {
          return candidate;
        }
      }
      const hasPriorServerPages =
        !isOfflineReader &&
        readerQueue.pagination?.kind === 'articles' &&
        (readerQueue.pagination.initialPage ?? 1) > 1;
      if (!hasPriorServerPages) {
        return null;
      }
    }
    const fallbackPrev = pageData.neighbors?.previous ?? null;
    return fallbackPrev !== article.id &&
      isNeighborCandidateEligible(fallbackPrev) &&
      !(readerIndex >= 0 && (readerQueue?.ids.includes(fallbackPrev) ?? false))
      ? fallbackPrev
      : null;
  });

  const nextId = $derived.by(() => {
    if (isRelatedArticle) return null;
    if (readerIndex >= 0 && readerQueue) {
      for (let idx = readerIndex + 1; idx < readerQueue.ids.length; idx++) {
        const candidate = readerQueue.ids[idx];
        if (isNeighborCandidateEligible(candidate)) {
          return candidate;
        }
      }
      return null;
    }
    const fallbackNext = pageData.neighbors?.next ?? null;
    return fallbackNext !== article.id &&
      isNeighborCandidateEligible(fallbackNext)
      ? fallbackNext
      : null;
  });

  const canLoadMoreNext = $derived(
    Boolean(
      !isOfflineReader &&
      readerIndex >= 0 &&
      readerQueue &&
      queueCanLoadMore(readerQueue),
    ),
  );

  const returnPath = $derived(
    resolveReaderReturnPath({
      rawFrom,
      queueSource: readerQueue?.source ?? null,
      hasQueueMatch: readerIndex >= 0,
      referrer: referrerStream
        ? `http://feed-me-maybe.local${referrerStream}`
        : null,
      currentOrigin: 'http://feed-me-maybe.local',
    }),
  );

  const preservedFrom = $derived(
    validatedFrom ??
      (readerIndex >= 0 ? validateStreamOrigin(readerQueue?.source) : null) ??
      (rawFrom === null ? validateStreamOrigin(referrerStream) : null),
  );
  const readerHighlightTerms = $derived(
    getReaderHighlightTermsFromOrigin(preservedFrom),
  );
  const keywordSpotlightTerms = $derived<readonly string[]>(
    page.data.globalSettings?.keywordSpotlights ??
      getCachedOfflineGlobalSettings(offlineScope())?.keywordSpotlights ??
      [],
  );
  const searchHighlightsDismissed = $derived(
    searchHighlightsDismissedForId === article.id,
  );
  const searchMatchCount = $derived(searchHighlightMatches.length);
  const isSavedQueue = $derived(
    isSavedStreamOrigin(readerQueue?.source ?? preservedFrom),
  );
  const fullTextContent = $derived(
    fetchedContent ??
      (article.body_origin === 'crawled' ? (article.content ?? null) : null),
  );
  const feedHtmlContent = $derived.by(() => {
    if (article.feed_content?.trim()) return article.feed_content;
    if (article.body_origin !== 'crawled' && article.content?.trim()) {
      return article.content;
    }
    return null;
  });
  const archiveHtmlContent = $derived(
    fetchedArchiveContent ??
      (article.archive_content?.trim() ? article.archive_content : null),
  );
  const effectiveArchiveTitle = $derived(
    (fetchedArchiveTitle ?? article.archive_title ?? '').trim() || null,
  );
  const articleContent = $derived(
    fullTextContent ?? feedHtmlContent ?? article.content,
  );
  const heroImageUrl = $derived(crawledImageUrl ?? article.image_url ?? null);
  const effectiveReadingTimeMinutes = $derived(
    crawledReadingTimeMinutes !== undefined
      ? crawledReadingTimeMinutes
      : (article.reading_time_minutes ?? null),
  );
  const readingTimeLabel = $derived(
    formatReadingTimeMinutes(effectiveReadingTimeMinutes),
  );
  const effectiveArchiveUrl = $derived(
    fetchedArchiveUrl ?? (article.archive_url?.trim() || null) ?? undefined,
  );
  const hasLoadedFullText = $derived(
    Boolean(fetchedContent) ||
      fullTextConfirmed ||
      article.body_origin === 'crawled',
  );
  const hasLoadedArchiveSnapshot = $derived(
    archiveSnapshotConfirmed || Boolean(archiveHtmlContent),
  );
  const hasAvailableArchiveSnapshot = $derived(
    hasLoadedArchiveSnapshot || Boolean(article.has_archive_content),
  );
  const hasFeedHtmlSource = $derived(
    Boolean(feedHtmlContent || article.summary?.trim()),
  );
  const defaultContentSource = $derived<ReaderContentSource>(
    mode === 'archive' && hasLoadedArchiveSnapshot
      ? 'archive'
      : hasLoadedFullText
        ? 'full'
        : 'feed',
  );
  const activeContentSource = $derived<ReaderContentSource>(
    selectedContentSource ?? defaultContentSource,
  );
  const showSourceSwitcher = $derived.by(() => {
    const availableSources =
      (hasFeedHtmlSource ? 1 : 0) +
      (hasLoadedFullText ? 1 : 0) +
      (hasAvailableArchiveSnapshot ? 1 : 0);
    return (
      availableSources >= 2 ||
      mode === 'archive' ||
      Boolean(fetchContentError) ||
      crawlStatus === 'failed'
    );
  });
  const isArchiveActionMode = $derived(
    activeContentSource === 'archive' ||
      (mode === 'archive' && selectedContentSource === null),
  );
  const hasLoadedCurrentModeText = $derived(
    isArchiveActionMode ? hasLoadedArchiveSnapshot : hasLoadedFullText,
  );

  const activeBodyContent = $derived.by(() => {
    if (activeContentSource === 'archive') {
      return archiveHtmlContent ?? fullTextContent ?? feedHtmlContent ?? null;
    }
    if (activeContentSource === 'full') {
      return fullTextContent ?? feedHtmlContent ?? null;
    }
    return feedHtmlContent ?? null;
  });
  const isShowingTranslation = $derived(
    showTranslation && activeTranslation !== null,
  );
  const displayArticleTitle = $derived(
    isShowingTranslation && activeTranslation?.translated_title
      ? activeTranslation.translated_title
      : activeContentSource === 'archive' && effectiveArchiveTitle
        ? effectiveArchiveTitle
        : article.title,
  );
  let showArticleChanges = $state(false);
  let feedCommentaryOpen = $state(true);
  const revisionCount = $derived(
    typeof article.revision_count === 'number' &&
      Number.isFinite(article.revision_count) &&
      article.revision_count > 0
      ? Math.trunc(article.revision_count)
      : 0,
  );
  const latestRevision = $derived(article.latest_revision ?? null);
  const hasRevisionHistory = $derived(revisionCount > 0);
  const isFeedDiffSource = $derived(activeContentSource === 'feed');
  const canShowArticleChanges = $derived(
    hasRevisionHistory && latestRevision !== null && isFeedDiffSource,
  );
  const isShowingArticleChanges = $derived(
    showArticleChanges && canShowArticleChanges,
  );
  $effect(() => {
    if (!isFeedDiffSource && showArticleChanges) {
      showArticleChanges = false;
    }
  });
  const editedTimestamp = $derived(
    typeof article.content_updated_at === 'number' &&
      Number.isFinite(article.content_updated_at)
      ? article.content_updated_at
      : (latestRevision?.captured_at ?? null),
  );
  const editedDateLabel = $derived(
    editedTimestamp
      ? new Date(editedTimestamp).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : '',
  );
  const editedFullTimestamp = $derived(
    editedTimestamp ? new Date(editedTimestamp).toLocaleString() : '',
  );
  const titleDiffTokens = $derived.by(() => {
    if (!isShowingArticleChanges || !latestRevision) return null;
    return computeWordDiff(latestRevision.title, article.title);
  });
  const bodyDiffParagraphs = $derived.by(() => {
    if (!isShowingArticleChanges || !latestRevision) return null;
    const prevBody = latestRevision.content || latestRevision.summary || '';
    const currentBody = feedHtmlContent || article.summary || '';
    return computeParagraphWordDiff(prevBody, currentBody);
  });
  const isStandaloneSavedPage = $derived(
    article.feed_url === 'internal://saved-pages',
  );
  const parentFeedHref = $derived(
    isStandaloneSavedPage
      ? '/saved'
      : article.feed_id
        ? `/feeds/${encodeURIComponent(article.feed_id)}`
        : null,
  );
  const parentFeedSelectorSettingsHref = $derived(
    !isStandaloneSavedPage && article.feed_id
      ? `/feeds/${encodeURIComponent(article.feed_id)}?settings=1#feed-css-selector-help`
      : null,
  );
  const bodyUpgradedClientSide = $derived(
    fetchedContent !== null &&
      stripHtmlToText(fetchedContent) !== stripHtmlToText(article.content),
  );
  const visibleAiSummary = $derived(
    fetchedAiSummary !== undefined
      ? fetchedAiSummary
      : bodyUpgradedClientSide
        ? null
        : article.ai_summary,
  );
  const hasReadableArticleText = $derived(
    Boolean(
      stripHtmlToText(articleContent).trim() ||
      stripHtmlToText(article.summary).trim(),
    ),
  );
  const canManualSummarize = $derived(
    Boolean(pageData.canSummarize) &&
      mode !== 'iframe' &&
      mode !== 'proxy' &&
      hasReadableArticleText,
  );
  const canManualTranslate = $derived(
    mode !== 'iframe' && mode !== 'proxy' && hasReadableArticleText,
  );
  const preferredReadingLanguage = $derived(
    pageData.preferredReadingLanguage || DEFAULT_PREFERRED_READING_LANGUAGE,
  );
  const hasStaleSummaryAfterUpgrade = $derived(
    bodyUpgradedClientSide &&
      canManualSummarize &&
      !visibleAiSummary &&
      Boolean(article.ai_summary),
  );

  let typography = $state<ReaderTypographyPreferences>(
    typeof window !== 'undefined'
      ? readReaderTypography()
      : { ...DEFAULT_READER_TYPOGRAPHY },
  );
  let revealedHiddenImageKeys = $state<Record<string, boolean>>({});
  let heroImageRevealed = $state(false);
  let heroTriggerEl = $state<HTMLButtonElement | null>(null);
  let pendingRevealFocusKey: string | null = null;
  const fontScale = $derived(typography.fontScale);
  const readerTypographyVars = $derived(
    resolveReaderTypographyCssVars(typography),
  );
  const isDefaultTypography = $derived(isDefaultReaderTypography(typography));
  const progressPillDisplay = $derived.by(() => {
    const indicatorMode = typography.progressIndicator;
    if (indicatorMode === 'hidden') return null;
    return formatReadingProgressPill(
      readingProgress,
      effectiveReadingTimeMinutes,
      indicatorMode,
    );
  });
  const progressPillAriaLabel = $derived.by(() => {
    if (!progressPillDisplay) return '';
    const indicatorMode = typography.progressIndicator;
    const nextAction =
      indicatorMode === 'time-left'
        ? 'Click to show percentage.'
        : 'Click to hide progress indicator.';
    if (
      indicatorMode === 'time-left' &&
      !progressPillDisplay.isFallbackPercent
    ) {
      return `${progressPillDisplay.text} — reading progress (${progressPillDisplay.percent}%). ${nextAction}`;
    }
    return `${progressPillDisplay.text} — reading progress. ${nextAction}`;
  });
  const progressPillTitle = $derived(
    typography.progressIndicator === 'time-left'
      ? 'Show reading progress as percentage'
      : 'Hide reading progress indicator',
  );
  let speechState = $state<SpeechPlaybackState>('idle');
  let speechBlocks = $state<ReaderSpeechBlock[]>([]);
  let currentSpeechBlockIndex = $state(0);
  let speechRate = $state(DEFAULT_SPEECH_RATE);
  let availableVoices = $state<SpeechSynthesisVoice[]>([]);
  let preferredVoiceURI = $state('');
  let speechAutoAdvance = $state(DEFAULT_SPEECH_AUTO_ADVANCE);
  let pausedSpeechStatus = $state('');
  let speechLoading = $state(false);
  let speechFallbackShown = false;
  let speechEngine = $state<SpeechEngine>('device');
  let speechSessionToken = 0;
  let speechResumeCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSpeechElement: HTMLElement | null = null;
  let lastSpeechContentSignature = '';
  let speechCompletedNaturally = false;
  let speechCompletedScrollTop: number | null = null;
  let pendingSpeechAutoStart = false;
  let pendingSpeechStartGuard: FocusGuard | null = null;
  let isReaderDestroyed = false;

  const resolvedArticleLang = $derived(
    resolveArticleLanguage(article.language, article.feed_language) ??
      undefined,
  );
  const isForeignLanguageArticle = $derived(
    Boolean(
      resolvedArticleLang &&
      !areLanguagesEquivalent(resolvedArticleLang, preferredReadingLanguage),
    ),
  );
  const effectiveArticleLang = $derived(
    isShowingTranslation && activeTranslation?.target_lang
      ? activeTranslation.target_lang
      : resolvedArticleLang,
  );
  const effectiveArticleDir = $derived<'rtl' | 'ltr' | 'auto'>(
    isShowingTranslation && activeTranslation?.target_lang
      ? getLanguageDirection(activeTranslation.target_lang)
      : 'auto',
  );
  const translationSourceLabel = $derived(
    formatLanguageName(activeTranslation?.source_lang ?? resolvedArticleLang) ||
      activeTranslation?.source_lang ||
      resolvedArticleLang ||
      '',
  );
  const translationTargetLabel = $derived(
    formatLanguageName(
      activeTranslation?.target_lang ?? preferredReadingLanguage,
    ) ||
      activeTranslation?.target_lang ||
      preferredReadingLanguage,
  );
  // A new body makes any shown or in-flight translation stale. Translations requested afterwards
  // are of the new body, so this must not depend on activeTranslation.
  $effect(() => {
    if (!bodyUpgradedClientSide) return;
    void fetchedContent;
    untrack(() => {
      translateController?.abort();
      translateController = null;
      translating = false;
      activeTranslation = null;
      showTranslation = false;
    });
  });
  const resolvedEnclosure = $derived(resolveReaderEnclosure(article));
  const isAudioEnclosure = $derived(resolvedEnclosure?.kind === 'audio');
  const rootAudioState = getAudioPlayerState();
  const isCurrentAudioActive = $derived(
    Boolean(
      isAudioEnclosure &&
      resolvedEnclosure &&
      isAudioTrackActive(article.id, resolvedEnclosure.url),
    ),
  );
  const isCurrentAudioPlaying = $derived(
    isCurrentAudioActive && rootAudioState.isPlaying,
  );
  const isCurrentAudioMetadataReady = $derived(
    isCurrentAudioActive && rootAudioState.metadataReady,
  );
  const enclosureSizeLabel = $derived(
    formatEnclosureSize(resolvedEnclosure?.length),
  );
  let enclosureMediaEl = $state<HTMLMediaElement | null>(null);
  let enclosurePlaybackRate = $state<EnclosurePlaybackRate>(1);
  let enclosureLoadedDurationSeconds = $state<number | null>(null);
  let enclosureResumeRestoredKey = $state<string | null>(null);
  let lastEnclosureKey: string | null = null;
  let lastEnclosureResumeSavedAt = 0;
  const activeEnclosureKey = $derived(
    article.id && resolvedEnclosure?.url
      ? `${article.id}:${resolvedEnclosure.url}`
      : null,
  );
  const isEnclosureMetadataReady = $derived(
    activeEnclosureKey !== null &&
      enclosureResumeRestoredKey === activeEnclosureKey,
  );
  const isEnclosureSkipReady = $derived(
    isAudioEnclosure ? isCurrentAudioMetadataReady : isEnclosureMetadataReady,
  );
  const activeEnclosurePlaybackRate = $derived(
    isAudioEnclosure ? rootAudioState.playbackRate : enclosurePlaybackRate,
  );
  const enclosureDurationSeconds = $derived(
    parseEnclosureDuration(article.enclosure_duration_seconds) ??
      (isAudioEnclosure
        ? isCurrentAudioActive
          ? parseEnclosureDuration(rootAudioState.duration)
          : null
        : enclosureLoadedDurationSeconds),
  );
  const enclosureDurationLabel = $derived(
    formatEnclosureDuration(enclosureDurationSeconds),
  );
  const savedAudioResumePosition = $derived(
    isAudioEnclosure && article.id
      ? (getAudioResumePosition(article.id) ?? 0)
      : 0,
  );
  const displayedAudioTime = $derived(
    isCurrentAudioActive
      ? rootAudioState.currentTime
      : savedAudioResumePosition,
  );
  const displayedAudioDuration = $derived(
    isCurrentAudioActive
      ? (rootAudioState.duration ?? enclosureDurationSeconds ?? 0)
      : (enclosureDurationSeconds ?? 0),
  );
  let enclosurePlaybackErrorUrl = $state<string | null>(null);
  const hasEnclosurePlaybackError = $derived(
    isAudioEnclosure
      ? Boolean(isCurrentAudioActive && rootAudioState.error)
      : Boolean(
          resolvedEnclosure?.url &&
          enclosurePlaybackErrorUrl === resolvedEnclosure.url,
        ),
  );
  const audioPlaybackErrorMessage = $derived(
    isCurrentAudioActive ? rootAudioState.error : null,
  );
  let podcastChapters = $state<PodcastChapter[]>([]);
  let chaptersExpanded = $state(false);
  const activeChapterIndex = $derived(
    isAudioEnclosure && podcastChapters.length > 0
      ? findActiveChapterIndex(podcastChapters, displayedAudioTime)
      : -1,
  );
  const activeChapter = $derived(
    activeChapterIndex >= 0
      ? (podcastChapters[activeChapterIndex] ?? null)
      : null,
  );

  // Derived strings so unrelated article updates (save, vote) don't reload or collapse the list.
  const chaptersArticleId = $derived(article.id);
  const chaptersSourceUrl = $derived(
    isAudioEnclosure ? (article.enclosure_chapters_url?.trim() ?? '') : '',
  );

  $effect(() => {
    const currentArticleId = chaptersArticleId;
    const chaptersUrl = chaptersSourceUrl;
    if (!currentArticleId || !chaptersUrl) {
      podcastChapters = [];
      chaptersExpanded = false;
      return;
    }

    const cacheKey = `${currentArticleId}:${chaptersUrl}`;
    const cached = getCachedPodcastChapters(cacheKey);
    if (cached !== undefined) {
      podcastChapters = cached;
      chaptersExpanded = false;
      return;
    }

    podcastChapters = [];
    chaptersExpanded = false;

    const browserOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOfflineReader || browserOffline) {
      return;
    }

    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(
          `/api/articles/${encodeURIComponent(currentArticleId)}/chapters`,
          {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          },
        );
        if (controller.signal.aborted) return;
        if (res.status === 401) {
          markSessionExpired();
          return;
        }
        if (!res.ok) return;
        const payload: unknown = await res.json();
        if (controller.signal.aborted) return;
        const normalized = parsePodcastChaptersJson(payload);
        if (!normalized || normalized.chapters.length === 0) {
          podcastChapters = [];
          return;
        }
        setCachedPodcastChapters(cacheKey, normalized.chapters);
        if (!controller.signal.aborted) {
          podcastChapters = normalized.chapters;
        }
      } catch {
        // Hide chapters silently on network, abort, or JSON errors.
      }
    })();

    return () => {
      controller.abort();
    };
  });

  let podcastTranscript = $state<PodcastTranscriptPayload | null>(null);
  let transcriptExpanded = $state(false);
  let transcriptLoading = $state(false);
  let transcriptError = $state<string | null>(null);
  let transcriptSearchQuery = $state('');
  let transcriptLoadedKey = $state('');
  let transcriptFetchController: AbortController | null = null;
  let transcriptToggleEl = $state<HTMLButtonElement | null>(null);
  let transcriptRetryButtonEl = $state<HTMLButtonElement | null>(null);
  let transcriptSearchInputEl = $state<HTMLInputElement | null>(null);

  const transcriptArticleId = $derived(article.id);
  const transcriptSourceUrl = $derived(
    isAudioEnclosure ? (article.enclosure_transcript_url?.trim() ?? '') : '',
  );
  const normalizedTranscriptQuery = $derived(
    transcriptSearchQuery.trim().toLowerCase(),
  );
  const activeTranscriptCueIndex = $derived(
    isAudioEnclosure &&
      podcastTranscript?.timed &&
      podcastTranscript.cues.length > 0
      ? findActiveTranscriptCueIndex(podcastTranscript.cues, displayedAudioTime)
      : -1,
  );
  const filteredTranscriptCues = $derived.by(() => {
    const cues = podcastTranscript?.cues ?? [];
    if (!normalizedTranscriptQuery) {
      return cues.map((cue, index) => ({ cue, index }));
    }
    const matches: Array<{
      cue: PodcastTranscriptPayload['cues'][number];
      index: number;
    }> = [];
    for (let index = 0; index < cues.length; index++) {
      const cue = cues[index];
      const speakerMatches =
        cue.speaker?.toLowerCase().includes(normalizedTranscriptQuery) ?? false;
      const textMatches = cue.text
        .toLowerCase()
        .includes(normalizedTranscriptQuery);
      if (speakerMatches || textMatches) {
        matches.push({ cue, index });
      }
    }
    return matches;
  });

  $effect(() => {
    const currentArticleId = transcriptArticleId;
    const transcriptUrl = transcriptSourceUrl;
    transcriptFetchController?.abort();
    transcriptFetchController = null;
    transcriptExpanded = false;
    transcriptLoading = false;
    transcriptError = null;
    transcriptSearchQuery = '';

    if (!currentArticleId || !transcriptUrl) {
      podcastTranscript = null;
      transcriptLoadedKey = '';
      return;
    }

    const cacheKey = `${currentArticleId}:${transcriptUrl}`;
    const cached = getCachedPodcastTranscript(cacheKey);
    if (cached !== undefined) {
      podcastTranscript = cached;
      transcriptLoadedKey = cacheKey;
    } else {
      podcastTranscript = null;
      transcriptLoadedKey = '';
    }

    return () => {
      transcriptFetchController?.abort();
      transcriptFetchController = null;
    };
  });

  function loadPodcastTranscript(
    force = false,
    trigger?: HTMLElement | null,
  ): void {
    const currentArticleId = transcriptArticleId;
    const transcriptUrl = transcriptSourceUrl;
    if (!currentArticleId || !transcriptUrl) return;

    const cacheKey = `${currentArticleId}:${transcriptUrl}`;
    if (!force && transcriptLoadedKey === cacheKey && podcastTranscript) {
      return;
    }

    if (!force) {
      const cached = getCachedPodcastTranscript(cacheKey);
      if (cached !== undefined) {
        podcastTranscript = cached;
        transcriptLoadedKey = cacheKey;
        transcriptError = null;
        transcriptLoading = false;
        return;
      }
    }

    const browserOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOfflineReader || browserOffline) {
      transcriptLoading = false;
      transcriptError = 'Transcript is unavailable while offline.';
      return;
    }

    const focusGuard = force
      ? createFocusGuard(trigger ?? transcriptRetryButtonEl)
      : null;

    transcriptFetchController?.abort();
    const controller = new AbortController();
    transcriptFetchController = controller;
    transcriptLoading = true;
    transcriptError = null;

    void (async () => {
      let settled = false;
      try {
        const res = await fetch(
          `/api/articles/${encodeURIComponent(currentArticleId)}/transcript`,
          {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          },
        );
        if (controller.signal.aborted) return;
        if (res.status === 401) {
          markSessionExpired();
          transcriptLoading = false;
          transcriptError =
            'Session expired. Sign in again to load transcript.';
          settled = true;
          return;
        }
        if (!res.ok) {
          transcriptLoading = false;
          transcriptError = 'Unable to load transcript.';
          settled = true;
          return;
        }
        const payload: unknown = await res.json();
        if (controller.signal.aborted) return;
        const normalized = parsePodcastTranscriptApiPayload(payload);
        if (!normalized) {
          transcriptLoading = false;
          transcriptError = 'Unable to parse transcript.';
          settled = true;
          return;
        }
        setCachedPodcastTranscript(cacheKey, normalized);
        if (!controller.signal.aborted) {
          podcastTranscript = normalized;
          transcriptLoadedKey = cacheKey;
          transcriptLoading = false;
          transcriptError = null;
          settled = true;
        }
      } catch {
        if (!controller.signal.aborted) {
          transcriptLoading = false;
          transcriptError = 'Unable to load transcript.';
          settled = true;
        }
      } finally {
        if (transcriptFetchController === controller) {
          transcriptFetchController = null;
        }
        if (settled && !controller.signal.aborted && focusGuard?.hadFocus) {
          await tick();
          if (
            !controller.signal.aborted &&
            readerComponentMounted &&
            focusGuard.shouldRestore()
          ) {
            // The reader may have scrolled on while this was loading.
            focusGuard.restore(
              [
                () => transcriptSearchInputEl,
                () => transcriptRetryButtonEl,
                () => transcriptToggleEl,
              ],
              { preventScroll: true },
            );
          }
        }
      }
    })();
  }

  function handleToggleTranscript(): void {
    const nextExpanded = !transcriptExpanded;
    transcriptExpanded = nextExpanded;
    if (nextExpanded) {
      loadPodcastTranscript();
    }
  }

  $effect(() => {
    const currentArticleId = article.id;
    const currentUrl = resolvedEnclosure?.url ?? null;
    const currentMedia = enclosureMediaEl;
    const currentFeedDuration = parseEnclosureDuration(
      article.enclosure_duration_seconds,
    );
    if (enclosurePlaybackErrorUrl && enclosurePlaybackErrorUrl !== currentUrl) {
      enclosurePlaybackErrorUrl = null;
    }
    const nextKey =
      currentArticleId && currentUrl
        ? `${currentArticleId}:${currentUrl}`
        : null;
    if (nextKey !== lastEnclosureKey) {
      lastEnclosureKey = nextKey;
      enclosureLoadedDurationSeconds = null;
      enclosureResumeRestoredKey = null;
      lastEnclosureResumeSavedAt = 0;
    }
    return () => {
      if (currentMedia && currentArticleId && nextKey) {
        flushEnclosureResume(currentMedia, {
          articleId: currentArticleId,
          enclosureKey: nextKey,
          durationSeconds:
            currentFeedDuration ?? enclosureLoadedDurationSeconds,
        });
      }
    };
  });

  function applyEnclosurePlaybackRate(rate: EnclosurePlaybackRate) {
    if (isAudioEnclosure) {
      setAudioPlaybackRate(rate);
      return;
    }
    enclosurePlaybackRate = rate;
    if (enclosureMediaEl) {
      enclosureMediaEl.playbackRate = rate;
    }
  }

  function buildCurrentAudioTrack(enclosureUrl: string) {
    return {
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
    };
  }

  function handleAudioPlayToggle() {
    if (!resolvedEnclosure || resolvedEnclosure.kind !== 'audio') return;
    if (isCurrentAudioActive) {
      void toggleAudioPlayPause();
      return;
    }
    void loadAndPlayAudio(buildCurrentAudioTrack(resolvedEnclosure.url));
  }

  function handleAudioEnqueue(position: 'next' | 'last') {
    if (!resolvedEnclosure || resolvedEnclosure.kind !== 'audio') return;
    enqueueAudioTrack(buildCurrentAudioTrack(resolvedEnclosure.url), position);
  }

  function handleAudioSeekTo(seconds: number) {
    if (!resolvedEnclosure || resolvedEnclosure.kind !== 'audio') return;
    if (!Number.isFinite(seconds) || seconds < 0) return;
    void loadAndPlayAudio(buildCurrentAudioTrack(resolvedEnclosure.url), {
      startSeconds: seconds,
    });
  }

  async function handleBookmarkAudioTimestamp() {
    if (!isAudioEnclosure || isOfflineReader) return;
    await noteEditor?.insertTimestamp(displayedAudioTime);
  }

  function handleAudioSeekInput(event: Event) {
    if (isOfflineReader || !isCurrentAudioMetadataReady) return;
    const target = event.currentTarget as HTMLInputElement | null;
    if (!target) return;
    const nextTime = Number(target.value);
    if (Number.isFinite(nextTime)) {
      seekAudioTo(nextTime);
    }
  }

  function persistEnclosureResume(
    media: HTMLMediaElement,
    force = false,
    options?: {
      articleId?: string;
      enclosureKey?: string | null;
      durationSeconds?: number | null;
    },
  ) {
    const targetArticleId = options?.articleId ?? article.id;
    const targetKey = options?.enclosureKey ?? activeEnclosureKey;
    if (
      !targetArticleId ||
      !targetKey ||
      enclosureResumeRestoredKey !== targetKey
    ) {
      return;
    }
    const current = media.currentTime;
    if (!Number.isFinite(current)) return;
    const duration =
      Number.isFinite(media.duration) && media.duration > 0
        ? media.duration
        : (options?.durationSeconds ?? enclosureDurationSeconds);
    if (isNearEnclosureCompletion(current, duration)) {
      clearEnclosureResumePosition(targetArticleId);
      lastEnclosureResumeSavedAt = Date.now();
      return;
    }
    const now = Date.now();
    if (
      !force &&
      now - lastEnclosureResumeSavedAt < ENCLOSURE_RESUME_SAVE_INTERVAL_MS
    ) {
      return;
    }
    lastEnclosureResumeSavedAt = now;
    writeEnclosureResumePosition(
      targetArticleId,
      current,
      duration,
      undefined,
      now,
    );
  }

  function flushEnclosureResume(
    media: HTMLMediaElement | null = enclosureMediaEl,
    options?: {
      articleId?: string;
      enclosureKey?: string | null;
      durationSeconds?: number | null;
    },
  ) {
    if (!media) return;
    const targetKey = options?.enclosureKey ?? activeEnclosureKey;
    if (!targetKey || enclosureResumeRestoredKey !== targetKey) return;
    persistEnclosureResume(media, true, options);
  }

  function seekEnclosureBy(deltaSeconds: number) {
    if (isOfflineReader || !isEnclosureSkipReady) return;
    if (isAudioEnclosure) {
      seekAudioBy(deltaSeconds);
      return;
    }
    const media = enclosureMediaEl;
    if (!media) return;
    const current = Number.isFinite(media.currentTime) ? media.currentTime : 0;
    const rawDuration =
      Number.isFinite(media.duration) && media.duration > 0
        ? media.duration
        : null;
    const nextTime =
      rawDuration !== null
        ? Math.min(rawDuration, Math.max(0, current + deltaSeconds))
        : Math.max(0, current + deltaSeconds);
    media.currentTime = nextTime;
    persistEnclosureResume(media, true);
  }

  function handleEnclosureLoadedMetadata(event: Event) {
    const media = event.currentTarget as HTMLMediaElement | null;
    if (!media) return;
    media.playbackRate = enclosurePlaybackRate;
    const mediaDuration = parseEnclosureDuration(media.duration);
    if (mediaDuration !== null) {
      enclosureLoadedDurationSeconds = mediaDuration;
    }
    const currentKey = resolvedEnclosure
      ? `${article.id}:${resolvedEnclosure.url}`
      : null;
    if (!currentKey || enclosureResumeRestoredKey === currentKey) return;
    enclosureResumeRestoredKey = currentKey;
    const savedPosition = readEnclosureResumePosition(article.id);
    if (savedPosition === null) return;
    const effectiveDuration =
      Number.isFinite(media.duration) && media.duration > 0
        ? media.duration
        : enclosureDurationSeconds;
    if (isNearEnclosureCompletion(savedPosition, effectiveDuration)) {
      clearEnclosureResumePosition(article.id);
      return;
    }
    const clampedPosition =
      effectiveDuration !== null && effectiveDuration > 0
        ? Math.min(savedPosition, Math.max(0, effectiveDuration - 1))
        : savedPosition;
    if (clampedPosition >= 1) {
      media.currentTime = clampedPosition;
    }
  }

  function handleEnclosurePlay(event: Event) {
    pauseAudio();
    const media = event.currentTarget as HTMLMediaElement | null;
    if (media) {
      media.playbackRate = enclosurePlaybackRate;
    }
  }

  function handleEnclosureTimeUpdate(event: Event) {
    const media = event.currentTarget as HTMLMediaElement | null;
    if (media) {
      persistEnclosureResume(media, false);
    }
  }

  function handleEnclosurePauseOrSeeked(event: Event) {
    const media = event.currentTarget as HTMLMediaElement | null;
    if (media) {
      persistEnclosureResume(media, true);
    }
  }

  function handleEnclosureEnded() {
    if (article.id) {
      clearEnclosureResumePosition(article.id);
    }
  }

  const articleLangHint = $derived.by(() => {
    if (typeof document === 'undefined') return null;
    return (
      effectiveArticleLang ||
      articleContentEl?.getAttribute('lang') ||
      readerArticleEl?.getAttribute('lang') ||
      document.documentElement.lang ||
      null
    );
  });
  const groupedSpeechVoices = $derived(
    groupSpeechVoicesByLanguage(availableVoices, articleLangHint),
  );
  const selectedSpeechVoiceValue = $derived.by(() => {
    if (!preferredVoiceURI) return '';
    if (availableVoices.length === 0) return preferredVoiceURI;
    const matched = availableVoices.find(
      (voice) =>
        voice.voiceURI === preferredVoiceURI ||
        voice.name === preferredVoiceURI,
    );
    return matched ? matched.voiceURI || matched.name : '';
  });
  const hasPendingPreferredVoiceOption = $derived(
    Boolean(preferredVoiceURI && availableVoices.length === 0),
  );

  const activeSpeechDescription = $derived(
    formatSpokenBlockDescription(
      speechState,
      currentSpeechBlockIndex,
      speechBlocks.length,
    ),
  );
  const toolbarSpeechJumpLabel = $derived(
    formatSpeechJumpToolbarLabel(currentSpeechBlockIndex, speechBlocks.length),
  );
  const menuSpeechJumpLabels = $derived(
    formatSpeechJumpMenuLabels(currentSpeechBlockIndex, speechBlocks.length),
  );
  const atFirstSpeechBlock = $derived(currentSpeechBlockIndex <= 0);
  const atLastSpeechBlock = $derived(
    currentSpeechBlockIndex >= speechBlocks.length - 1,
  );
  const atMinSpeechRate = $derived(speechRate <= MIN_SPEECH_RATE);
  const atMaxSpeechRate = $derived(speechRate >= MAX_SPEECH_RATE);
  const isSpeechActive = $derived(speechState !== 'idle');
  const isSpeaking = $derived(speechState === 'speaking');
  const formattedSpeechRate = $derived(formatSpeechRate(speechRate));
  const speechToggleAriaLabel = $derived(
    isSpeaking ? 'Pause reading aloud' : 'Resume reading aloud',
  );
  const speechToggleTitle = $derived(
    isSpeaking ? 'Pause reading aloud (p)' : 'Resume reading aloud (p)',
  );
  const fetchFullTextInactive = $derived(
    fetchingContent || hasLoadedCurrentModeText,
  );

  type TtsButtonRefSlot =
    'ttsToggle' | 'readAloud' | 'moreListen' | 'moreSpeechToggle' | 'moreStop';
  type TtsSpeakerIconVariant = 'primary' | 'menu';
  type TtsTransportIconKind =
    'previous' | 'play' | 'pause' | 'next' | 'stop' | 'jump';
  type TtsRateDirection = 'down' | 'up';
  type TtsActionButtonSpec = {
    className: string;
    ariaLabel: string;
    title: string;
    onclick: () => void;
    inactive?: boolean;
    refSlot?: TtsButtonRefSlot;
    visibleLabel?: string;
    labelClass?: string;
    speakerVariant?: TtsSpeakerIconVariant;
    transportIcon?: TtsTransportIconKind;
    transportIconSize?: number;
    rateIcon?: TtsRateDirection;
    rateStrokeWidth?: number;
  };

  function assignTtsButtonRef(
    slot: TtsButtonRefSlot | undefined,
    node: HTMLButtonElement | null,
  ): void {
    if (!slot) return;
    if (slot === 'ttsToggle') ttsToggleButtonEl = node;
    else if (slot === 'readAloud') readAloudButtonEl = node;
    else if (slot === 'moreListen') moreListenButtonEl = node;
    else if (slot === 'moreSpeechToggle') moreSpeechToggleButtonEl = node;
    else if (slot === 'moreStop') moreStopButtonEl = node;
  }

  function registerTtsButton(
    node: HTMLButtonElement,
    initialSlot?: TtsButtonRefSlot,
  ) {
    let currentSlot = initialSlot;
    assignTtsButtonRef(currentSlot, node);
    return {
      update(nextSlot?: TtsButtonRefSlot) {
        if (nextSlot !== currentSlot) {
          assignTtsButtonRef(currentSlot, null);
          currentSlot = nextSlot;
          assignTtsButtonRef(currentSlot, node);
        }
      },
      destroy() {
        assignTtsButtonRef(currentSlot, null);
      },
    };
  }

  function stepSpeechRateDown(): void {
    adjustSpeechRate(-SPEECH_RATE_STEP);
  }

  function stepSpeechRateUp(): void {
    adjustSpeechRate(SPEECH_RATE_STEP);
  }

  const readingProgressCache = createReadingProgressCache();

  function saveArticleScrollProgress(
    targetArticleId: string,
    scrollTop: number,
    maxScroll: number,
  ): void {
    const movedManually =
      !programmaticScroll && hasDetourMovedManually(anchorReturn, scrollTop);
    if (anchorReturn && movedManually && !anchorReturn.resumedProgress) {
      anchorReturn.resumedProgress = true;
    }
    readingProgressCache.record(targetArticleId, scrollTop, maxScroll, {
      restoringScroll,
      paused: programmaticScroll || !movedManually,
    });
  }

  function cancelReadingCheckpoint(): void {
    pendingCheckpointPayload = null;
    if (checkpointSaveTimer !== null) {
      clearTimeout(checkpointSaveTimer);
      checkpointSaveTimer = null;
    }
  }

  function resolveCheckpointHeading(
    main: HTMLElement | null,
  ): { id: string; text: string } | null {
    if (activeHeadingId) {
      const matched = outlineHeadings.find(
        (heading) => heading.id === activeHeadingId,
      );
      if (matched) {
        return { id: matched.id, text: matched.text };
      }
    }
    if (cachedHeadingElements.length === 1 && outlineHeadings.length === 1) {
      const singleEl = cachedHeadingElements[0]?.element;
      const singleHeading = outlineHeadings[0];
      if (singleEl && singleHeading) {
        const mainTop = main?.getBoundingClientRect().top ?? 0;
        if (singleEl.getBoundingClientRect().top <= mainTop + 96) {
          return { id: singleHeading.id, text: singleHeading.text };
        }
      }
    }
    return null;
  }

  function queueOfflineReadingCheckpoint(
    articleId: string,
    checkpoint: OfflineReadingCheckpoint,
    options: { blockedStatus?: number; lastError?: string } = {},
  ): void {
    const scope = offlineScope();
    const snapshot =
      articleId === article.id ? (article as OfflineArticle) : undefined;
    void enqueueOfflineMutation(scope, {
      articleId,
      type: 'reading_checkpoint',
      checkpoint,
      queuedAt: checkpoint.updatedAt,
      ...(options.blockedStatus !== undefined
        ? { blockedStatus: options.blockedStatus }
        : {}),
      ...(snapshot ? { articleSnapshot: snapshot } : {}),
      ...(options.blockedStatus !== undefined
        ? { blockedStatus: options.blockedStatus }
        : {}),
      ...(options.lastError !== undefined
        ? { lastError: options.lastError }
        : {}),
    })
      .catch(() => undefined)
      .then(() => {
        if (options.blockedStatus === 401) {
          notifyOutboxChangedEvent(scope);
        }
      });
  }

  function flushReadingCheckpoint(options: { keepalive?: boolean } = {}): void {
    const payload = pendingCheckpointPayload;
    pendingCheckpointPayload = null;
    if (checkpointSaveTimer !== null) {
      clearTimeout(checkpointSaveTimer);
      checkpointSaveTimer = null;
    }
    if (!payload) return;
    const signature = `${payload.articleId}:${payload.ratio.toFixed(3)}:${payload.headingId ?? ''}`;
    if (signature === lastSentCheckpointSignature) return;
    lastSentCheckpointSignature = signature;
    const checkpoint: OfflineReadingCheckpoint = {
      ratio: payload.ratio,
      headingId: payload.headingId,
      headingText: payload.headingText,
      updatedAt: Date.now(),
    };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueOfflineReadingCheckpoint(payload.articleId, checkpoint);
      return;
    }
    const scope = offlineScope();
    void fetchWithCsrf('/api/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        articleId: payload.articleId,
        type: 'reading_checkpoint',
        ratio: checkpoint.ratio,
        headingId: checkpoint.headingId,
        headingText: checkpoint.headingText,
        updatedAt: checkpoint.updatedAt,
      }),
      ...(options.keepalive ? { keepalive: true } : {}),
    })
      .then((res) => {
        if (res.ok) {
          void applyMutationToCachedArticle(
            scope,
            payload.articleId,
            'reading_checkpoint',
            { checkpoint },
          ).catch(() => undefined);
          return;
        }
        if (res.status === 401) {
          markSessionExpired();
          queueOfflineReadingCheckpoint(payload.articleId, checkpoint, {
            blockedStatus: 401,
            lastError: 'Unauthorized',
          });
          return;
        }
        if (isTransientHttpStatus(res.status)) {
          queueOfflineReadingCheckpoint(payload.articleId, checkpoint);
        }
      })
      .catch(() => {
        queueOfflineReadingCheckpoint(payload.articleId, checkpoint);
      });
  }

  function scheduleReadingCheckpointSave(
    targetArticleId: string,
    ratio: number,
    main: HTMLElement | null,
  ): void {
    const normalizedRatio = Math.max(0, Math.min(1, Number(ratio.toFixed(4))));
    const heading = resolveCheckpointHeading(main);
    pendingCheckpointPayload = {
      articleId: targetArticleId,
      ratio: normalizedRatio,
      headingId: heading?.id ?? null,
      headingText: heading?.text ?? null,
    };
    if (checkpointSaveTimer !== null) {
      clearTimeout(checkpointSaveTimer);
    }
    checkpointSaveTimer = setTimeout(() => {
      checkpointSaveTimer = null;
      flushReadingCheckpoint();
    }, READING_CHECKPOINT_DEBOUNCE_MS);
  }

  function resumeFromCheckpoint(): void {
    const checkpoint = resumeCheckpoint;
    if (!checkpoint) return;
    const focusWasInsideBanner =
      typeof document !== 'undefined' &&
      Boolean(
        document.activeElement &&
        checkpointBannerEl?.contains(document.activeElement),
      );
    const currentArticleId = activeArticleId || article.id;
    checkpointDismissedForId = currentArticleId;
    cancelReadingCheckpoint();
    resumeCheckpoint = null;

    const behavior = getReaderScrollBehavior();
    const scrolledToHeading = Boolean(
      checkpoint.headingId &&
      scrollToReaderAnchor(checkpoint.headingId, {
        behavior,
        recordReturn: false,
      }),
    );

    const main = getMainScrollContainer();
    if (main) {
      const max = Math.max(0, main.scrollHeight - main.clientHeight);
      if (!scrolledToHeading) {
        const targetTop = Math.max(
          0,
          Math.min(max, Math.round(checkpoint.ratio * max)),
        );
        beginProgrammaticScroll(behavior, targetTop, main);
        scrollElementTo(main, targetTop, behavior);
        if (focusWasInsideBanner) {
          shortcutShell?.focusMainContent();
        }
      }
      const effectiveTop = scrolledToHeading
        ? (programmaticScrollTarget ?? main.scrollTop)
        : Math.max(0, Math.min(max, Math.round(checkpoint.ratio * max)));
      readingProgressCache.record(currentArticleId, effectiveTop, max);
      readingProgress =
        max > 0
          ? Math.round((effectiveTop / max) * 100)
          : Math.round(checkpoint.ratio * 100);
      if (!scrolledToHeading) {
        syncActiveHeading(main);
      }
      if (
        saved &&
        !read &&
        autoMarkedReadForId !== currentArticleId &&
        !pendingActionsByArticle[currentArticleId] &&
        hasReachedSavedReadThreshold(effectiveTop, max)
      ) {
        autoMarkedReadForId = currentArticleId;
        void autoMarkSavedArticleRead(currentArticleId);
      }
    } else if (focusWasInsideBanner) {
      shortcutShell?.focusMainContent();
    }
  }

  function dismissResumeCheckpoint(): void {
    if (!resumeCheckpoint) return;
    const focusWasInsideBanner =
      typeof document !== 'undefined' &&
      Boolean(
        document.activeElement &&
        checkpointBannerEl?.contains(document.activeElement),
      );
    checkpointDismissedForId = activeArticleId || article.id;
    resumeCheckpoint = null;
    if (focusWasInsideBanner) {
      shortcutShell?.focusMainContent();
    }
  }

  function updateProgress(): void {
    const main = getMainScrollContainer();
    if (!main || restoringScroll) return;
    const currentArticleId = activeArticleId || article.id;
    const max = Math.max(0, main.scrollHeight - main.clientHeight);
    readingProgress = max > 0 ? Math.round((main.scrollTop / max) * 100) : 0;
    let userScrolled = false;
    if (programmaticScroll) {
      const atTarget =
        programmaticScrollTarget !== null &&
        Math.abs(main.scrollTop - programmaticScrollTarget) <= 2;
      if (!isOnProgrammaticTrajectory(main.scrollTop)) {
        clearProgrammaticScroll();
        saveArticleScrollProgress(currentArticleId, main.scrollTop, max);
        userScrolled = true;
      } else if (atTarget) {
        clearProgrammaticScroll();
      } else {
        programmaticScrollLastTop = main.scrollTop;
      }
    } else {
      saveArticleScrollProgress(currentArticleId, main.scrollTop, max);
      userScrolled = true;
    }
    bumpOutlineLockSettleTimer();
    syncActiveHeading(main);

    if (footnotePopover) {
      if (
        Math.abs(main.scrollTop - footnotePopover.openedScrollTop) >=
        FOOTNOTE_POPOVER_SCROLL_DISMISS_PX
      ) {
        closeFootnotePopover({ restoreFocus: false });
      } else {
        updateFootnotePopoverPosition();
      }
    }

    if (selectionPopover) {
      if (
        Math.abs(main.scrollTop - selectionPopover.openedScrollTop) >=
        FOOTNOTE_POPOVER_SCROLL_DISMISS_PX
      ) {
        closeSelectionPopover();
      } else {
        updateSelectionPopoverPosition();
      }
    }

    if (userScrolled && anchorReturn === null && isReaderMode && max > 0) {
      const currentRatio = Math.max(0, Math.min(1, main.scrollTop / max));
      if (
        resumeCheckpoint !== null &&
        currentRatio >= resumeCheckpoint.ratio - 0.02
      ) {
        checkpointDismissedForId = currentArticleId;
        resumeCheckpoint = null;
      }
      if (resumeCheckpoint === null) {
        scheduleReadingCheckpointSave(currentArticleId, currentRatio, main);
      }
      if (saved) {
        if (
          !read &&
          autoMarkedReadForId !== currentArticleId &&
          !pendingActionsByArticle[currentArticleId] &&
          hasReachedSavedReadThreshold(main.scrollTop, max)
        ) {
          autoMarkedReadForId = currentArticleId;
          void autoMarkSavedArticleRead(currentArticleId);
        }
      }
    }
  }

  const scrollCoalescer = createScrollFrameCoalescer(updateProgress, {
    isRestoringScroll: () => restoringScroll,
  });

  beforeNavigate((navigation) => {
    if (
      readerQueue &&
      navigation?.to?.url.searchParams.get('related') === '1'
    ) {
      syncArticleListScrollState(
        readerQueue,
        article.id,
        dismissedQueueIds,
        returnPath,
      );
    }
    scrollCoalescer.cancel();
    readingProgressCache.flush();
    flushReadingCheckpoint({ keepalive: true });
  });

  async function restoreArticleScrollProgress(
    targetArticleId: string,
  ): Promise<void> {
    if (typeof document === 'undefined') return;
    scrollCoalescer.cancel();
    restoringScroll = true;
    await tick();
    if (isReaderMode && articleContentEl) {
      const extracted = extractArticleHeadings(articleContentEl);
      const filtered = filterReaderOutlineHeadings(
        articleContentEl,
        extracted,
        article.title,
      );
      cachedHeadingElements = resolveHeadingElements(
        articleContentEl,
        filtered,
      );
      if (
        filtered.length !== outlineHeadings.length ||
        filtered.some((h, idx) => h.id !== outlineHeadings[idx]?.id)
      ) {
        outlineHeadings = filtered;
      }
      await tick();
    }
    const main = getMainScrollContainer();
    if (!main) {
      restoringScroll = false;
      return;
    }
    main.scrollLeft = 0;
    const rawHash =
      typeof window !== 'undefined' ? (window.location?.hash ?? '') : '';
    const fragmentFromHash = rawHash
      ? extractSameDocumentFragment(rawHash, article.url, effectiveArchiveUrl)
      : null;
    const scrolledToHash = Boolean(
      fragmentFromHash &&
      scrollToReaderAnchor(fragmentFromHash, {
        behavior: 'auto',
        recordReturn: false,
      }),
    );
    if (!scrolledToHash) {
      const savedProgress = readingProgressCache.get(targetArticleId);
      const cachedArticleCheckpoint: ReadingCheckpointData | null =
        article.id === targetArticleId &&
        typeof (article as OfflineArticle).reading_progress_ratio === 'number'
          ? {
              ratio: (article as OfflineArticle).reading_progress_ratio!,
              headingId:
                (article as OfflineArticle).reading_checkpoint_heading_id ??
                null,
              headingText:
                (article as OfflineArticle).reading_checkpoint_heading_text ??
                null,
              updatedAt:
                (article as OfflineArticle).reading_checkpoint_updated_at ?? 0,
            }
          : null;
      const serverCheckpoint =
        article.id === targetArticleId
          ? (pageData.readingCheckpoint ?? cachedArticleCheckpoint)
          : null;
      if (
        isReaderMode &&
        checkpointDismissedForId !== targetArticleId &&
        shouldShowResumeCheckpointBanner(serverCheckpoint, savedProgress)
      ) {
        resumeCheckpoint = serverCheckpoint;
      } else {
        resumeCheckpoint = null;
      }
      const max = Math.max(0, main.scrollHeight - main.clientHeight);
      const hasSavedPosition = Boolean(
        savedProgress &&
        (savedProgress.scrollTop > 0 || savedProgress.ratio > 0),
      );
      const shouldAutoScrollToFirstMatch =
        !hasSavedPosition &&
        !resumeCheckpoint &&
        isReaderMode &&
        !searchHighlightsDismissed &&
        searchHighlightMatches.length > 0 &&
        searchHighlightAutoScrolledForId !== targetArticleId;
      searchHighlightAutoScrolledForId = targetArticleId;

      if (shouldAutoScrollToFirstMatch) {
        activeSearchMatchIndex = 0;
        const firstMatch = setActiveDomSearchHighlight(
          searchHighlightMatches,
          0,
        );
        if (firstMatch) {
          scrollSearchMatchIntoView(firstMatch);
        }
      } else {
        let nextTop = 0;
        if (hasSavedPosition && savedProgress) {
          const targetTop =
            max > 0 && savedProgress.ratio > 0
              ? Math.round(savedProgress.ratio * max)
              : savedProgress.scrollTop;
          nextTop = Math.max(0, Math.min(max || targetTop, targetTop));
        }
        beginProgrammaticScroll('auto', nextTop, main);
        main.scrollTop = nextTop;
      }
    } else {
      resumeCheckpoint = null;
      searchHighlightAutoScrolledForId = targetArticleId;
    }
    const updatedMax = Math.max(0, main.scrollHeight - main.clientHeight);
    readingProgress =
      updatedMax > 0 ? Math.round((main.scrollTop / updatedMax) * 100) : 0;
    syncActiveHeading(main);
    restoringScroll = false;
  }

  const ARTICLE_LIST_SCROLL_KEY_PREFIX = 'feed-me-maybe:article-list-scroll:';

  function resolveSteppedTargetArticleId(
    queue: ReaderQueue,
    currentId: string,
    dismissed: readonly string[],
  ): string | null {
    const trimmed = currentId.trim();
    if (!trimmed) return null;
    if (!dismissed.includes(trimmed)) return trimmed;
    const idx = queue.ids.indexOf(trimmed);
    if (idx >= 0) {
      for (let i = idx + 1; i < queue.ids.length; i += 1) {
        const candidate = queue.ids[i];
        if (candidate && !dismissed.includes(candidate)) return candidate;
      }
      for (let i = idx - 1; i >= 0; i -= 1) {
        const candidate = queue.ids[i];
        if (candidate && !dismissed.includes(candidate)) return candidate;
      }
    }
    return trimmed;
  }

  function syncArticleListScrollState(
    queue: ReaderQueue | null,
    currentId: string,
    dismissed: readonly string[],
    explicitOrigin?: string | null,
  ): void {
    if (!queue || queue.pagination?.kind !== 'articles') return;
    const queueOrigin = validateStreamOrigin(queue.source);
    const resolvedExplicit = explicitOrigin
      ? validateStreamOrigin(explicitOrigin)
      : null;
    const origins: string[] = [];
    if (queueOrigin) origins.push(queueOrigin);
    if (
      resolvedExplicit &&
      queueOrigin &&
      !origins.includes(resolvedExplicit) &&
      streamOriginsMatch(resolvedExplicit, queueOrigin)
    ) {
      origins.push(resolvedExplicit);
    }
    if (origins.length === 0) return;

    const limit = Math.max(1, Math.floor(queue.pagination.limit ?? 25));
    const initialPage = Math.max(
      1,
      Math.floor(queue.pagination.initialPage ?? 1),
    );
    const trackedPage = Math.max(
      initialPage,
      Math.floor(queue.pagination.page ?? initialPage),
    );
    const targetArticleId = resolveSteppedTargetArticleId(
      queue,
      currentId,
      dismissed,
    );
    const targetIdx = targetArticleId ? queue.ids.indexOf(targetArticleId) : -1;
    const currentIdx = queue.ids.indexOf(currentId);
    const effectiveIdx = targetIdx >= 0 ? targetIdx : currentIdx;
    const positionalPage =
      effectiveIdx >= 0
        ? initialPage + Math.floor(effectiveIdx / limit)
        : trackedPage;
    const steppedPage = Math.max(1, trackedPage, positionalPage);

    for (const origin of origins) {
      const storageKey = `${ARTICLE_LIST_SCROLL_KEY_PREFIX}${origin}`;
      try {
        let scrollTop = 0;
        const existingRaw = sessionStorage.getItem(storageKey);
        if (existingRaw) {
          const parsed = JSON.parse(existingRaw) as {
            scrollTop?: unknown;
          } | null;
          if (
            typeof parsed?.scrollTop === 'number' &&
            Number.isFinite(parsed.scrollTop) &&
            parsed.scrollTop >= 0
          ) {
            scrollTop = parsed.scrollTop;
          }
        }
        sessionStorage.setItem(
          storageKey,
          JSON.stringify({
            scrollTop,
            page: steppedPage,
            ...(targetArticleId ? { targetArticleId } : {}),
          }),
        );
      } catch {
        // Ignore restricted sessionStorage errors
      }
    }
  }

  function persistReaderQueue(
    queue: ReaderQueue | null,
    nextDismissed: readonly string[],
  ): void {
    if (!queue) return;
    try {
      const serialized = serializeReaderQueue({
        ids: queue.ids,
        dismissedIds: [...nextDismissed],
        source: queue.source,
        scope: queue.scope ?? offlineScope(),
        pagination: queue.pagination ?? null,
      });
      if (serialized) {
        sessionStorage.setItem(READER_QUEUE_STORAGE_KEY, serialized);
      }
    } catch {
      // Ignore storage errors
    }
  }

  async function prefetchNextQueuePage(): Promise<void> {
    if (prefetchInFlight) return prefetchInFlight;
    if (!readerQueue || !queueCanLoadMore(readerQueue)) return;
    const attemptKey = getPaginationAttemptKey(readerQueue, article.id);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      failedPrefetchKey = attemptKey;
      return;
    }

    const snapshotQueue = readerQueue;
    const requestUrl = buildQueueNextPageRequest(
      snapshotQueue,
      dismissedQueueIds,
    );
    if (!requestUrl) return;

    failedPrefetchKey = null;
    prefetchingQueue = true;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const response = await fetch(requestUrl, {
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) {
          if (response.status === 401) {
            markSessionExpired();
          }
          failedPrefetchKey = attemptKey;
          return;
        }
        clearSessionExpired();
        const payload: unknown = await response.json();
        if (
          !readerQueue ||
          !streamOriginsMatch(readerQueue.source, snapshotQueue.source)
        ) {
          return;
        }
        const previousIdsLength = readerQueue.ids.length;
        const updatedQueue = applyQueuePageResponse(
          readerQueue,
          payload,
          dismissedQueueIds,
        );
        failedPrefetchKey = null;
        queueState = updatedQueue;
        persistReaderQueue(updatedQueue, dismissedQueueIds);
        if (updatedQueue.ids.length > previousIdsLength) {
          syncArticleListScrollState(
            updatedQueue,
            article.id,
            dismissedQueueIds,
          );
        }
      } catch {
        failedPrefetchKey = attemptKey;
      } finally {
        if (prefetchInFlight === task) {
          prefetchInFlight = null;
          prefetchingQueue = false;
        }
      }
    })();

    prefetchInFlight = task;
    return task;
  }

  async function handleLoadMoreNext(options?: {
    autoStartSpeech?: boolean;
    trigger?: HTMLElement | null;
  }): Promise<boolean> {
    const focusGuard = createFocusGuard(
      options?.trigger ?? loadMoreNextButtonEl,
    );
    if (nextId) {
      readerNavigationSeq += 1;
      const navigated = await navigateToReaderNeighbor(nextId, options);
      if (navigated && !options?.autoStartSpeech) {
        shortcutShell?.focusMainContent();
      }
      return navigated;
    }
    const requestedArticleId = article.id;
    for (
      let step = 0;
      step <= MAX_OVERLAPPING_QUEUE_PAGES &&
      !nextId &&
      readerQueue &&
      queueCanLoadMore(readerQueue);
      step += 1
    ) {
      failedPrefetchKey = null;
      await prefetchNextQueuePage();
      if (failedPrefetchKey !== null || article.id !== requestedArticleId) {
        break;
      }
    }
    if (nextId && article.id === requestedArticleId) {
      readerNavigationSeq += 1;
      const navigated = await navigateToReaderNeighbor(nextId, options);
      if (navigated && !options?.autoStartSpeech) {
        shortcutShell?.focusMainContent();
      }
      return navigated;
    }
    if (options?.autoStartSpeech) {
      pendingSpeechAutoStart = false;
    }
    if (article.id === requestedArticleId && focusGuard.hadFocus) {
      await tick();
      if (article.id === requestedArticleId && focusGuard.shouldRestore()) {
        if (
          !focusGuard.retain([
            () => previousArticleLinkEl,
            () => backToListLinkEl,
          ])
        ) {
          shortcutShell?.focusMainContent();
        }
      }
    }
    return false;
  }

  function markQueueArticleDismissed(id: string, dismissed: boolean): void {
    // A detached action can finish after Back. Don't add an outside article
    // to the original stream's dismissal list.
    if (
      id !== article.id &&
      queueState &&
      !queueState.ids.includes(id) &&
      !dismissedQueueIds.includes(id)
    )
      return;
    const next = dismissed
      ? dismissedQueueIds.includes(id)
        ? dismissedQueueIds
        : [...dismissedQueueIds, id]
      : dismissedQueueIds.filter((item) => item !== id);
    dismissedQueueIds = next;
    if (queueState) {
      queueState =
        next.length > 0
          ? { ...queueState, dismissedIds: next }
          : {
              ids: queueState.ids,
              source: queueState.source,
              ...(queueState.scope ? { scope: queueState.scope } : {}),
              pagination: queueState.pagination ?? null,
            };
    }
    persistReaderQueue(queueState, next);
  }

  let lastRecordedOpenWatermarkKey = '';

  function syncCachedArticleIds(entries: readonly OfflineArticle[]): void {
    const nextIds = new Set(entries.map((entry) => entry.id));
    for (const existingId of [...cachedArticleIds]) {
      if (!nextIds.has(existingId)) {
        cachedArticleIds.delete(existingId);
      }
    }
    for (const nextIdValue of nextIds) {
      cachedArticleIds.add(nextIdValue);
    }
    cachedArticleIdsLoaded = true;
  }

  async function refreshCachedArticleIds(
    scope = offlineScope(),
  ): Promise<OfflineArticle[]> {
    try {
      const cached = await getCachedArticles(scope);
      if (scope === offlineScope()) {
        syncCachedArticleIds(cached);
      }
      return cached;
    } catch {
      return [];
    }
  }

  function toReaderArticleData(
    source: OfflineArticle,
    fallback?: Partial<ArticleData>,
  ): ArticleData {
    const explicitHide =
      source.hide_reason === 'manual_hide' ||
      (Boolean(source.hidden) &&
        source.hide_reason !== 'hide_on_open' &&
        source.hide_reason !== 'preference_model' &&
        source.hide_reason !== 'filter_rule' &&
        !source.hide_on_open &&
        !source.rejected &&
        !source.thumbs_down);
    return {
      id: source.id,
      feed_id: source.feed_id ?? fallback?.feed_id ?? null,
      url: source.url || fallback?.url || '',
      external_url: source.external_url ?? fallback?.external_url ?? null,
      comments_url: source.comments_url ?? fallback?.comments_url ?? null,
      title: source.title || fallback?.title || '',
      author: source.author ?? fallback?.author ?? null,
      categories: source.categories ?? fallback?.categories ?? null,
      user_tags: source.user_tags ?? fallback?.user_tags ?? [],
      note: source.note !== undefined ? source.note : fallback?.note,
      note_updated_at:
        source.note_updated_at !== undefined
          ? source.note_updated_at
          : fallback?.note_updated_at,
      summary: source.summary ?? fallback?.summary ?? null,
      content: source.content ?? fallback?.content ?? null,
      feed_content: fallback?.feed_content ?? null,
      archive_content: fallback?.archive_content ?? null,
      archive_title: fallback?.archive_title ?? null,
      has_archive_content:
        fallback?.has_archive_content ??
        Boolean(fallback?.archive_content?.trim()),
      body_origin: source.body_origin ?? fallback?.body_origin ?? null,
      reading_time_minutes:
        source.reading_time_minutes ?? fallback?.reading_time_minutes ?? null,
      image_url: source.image_url ?? fallback?.image_url ?? null,
      enclosure_url: source.enclosure_url ?? fallback?.enclosure_url ?? null,
      enclosure_type: source.enclosure_type ?? fallback?.enclosure_type ?? null,
      enclosure_kind: source.enclosure_kind ?? fallback?.enclosure_kind ?? null,
      enclosure_length:
        source.enclosure_length ?? fallback?.enclosure_length ?? null,
      enclosure_duration_seconds:
        source.enclosure_duration_seconds ??
        fallback?.enclosure_duration_seconds ??
        null,
      enclosure_chapters_url:
        source.enclosure_chapters_url ??
        fallback?.enclosure_chapters_url ??
        null,
      enclosure_chapters_type:
        source.enclosure_chapters_type ??
        fallback?.enclosure_chapters_type ??
        null,
      enclosure_transcript_url:
        source.enclosure_transcript_url ??
        fallback?.enclosure_transcript_url ??
        null,
      enclosure_transcript_type:
        source.enclosure_transcript_type ??
        fallback?.enclosure_transcript_type ??
        null,
      language: source.language ?? fallback?.language ?? null,
      feed_title: source.feed_title ?? fallback?.feed_title ?? null,
      feed_url: source.feed_url ?? fallback?.feed_url ?? null,
      feed_site_url: source.feed_site_url ?? fallback?.feed_site_url ?? null,
      feed_category: source.feed_category ?? fallback?.feed_category ?? null,
      feed_language: source.feed_language ?? fallback?.feed_language ?? null,
      feed_enabled: source.feed_enabled ?? fallback?.feed_enabled ?? true,
      feed_open_mode:
        source.feed_open_mode ?? fallback?.feed_open_mode ?? 'app',
      feed_audio_playback_rate:
        source.feed_audio_playback_rate !== undefined
          ? source.feed_audio_playback_rate
          : (fallback?.feed_audio_playback_rate ?? null),
      feed_audio_skip_intro_secs:
        source.feed_audio_skip_intro_secs !== undefined
          ? source.feed_audio_skip_intro_secs
          : (fallback?.feed_audio_skip_intro_secs ?? null),
      feed_audio_skip_outro_secs:
        source.feed_audio_skip_outro_secs !== undefined
          ? source.feed_audio_skip_outro_secs
          : (fallback?.feed_audio_skip_outro_secs ?? null),
      published_at: source.published_at ?? fallback?.published_at ?? null,
      fetched_at: source.fetched_at ?? fallback?.fetched_at ?? null,
      read: Boolean(source.read),
      read_at: source.read_at ?? fallback?.read_at ?? null,
      ai_summary: source.ai_summary ?? fallback?.ai_summary ?? null,
      thumbs_up: Boolean(source.thumbs_up),
      boosted: Boolean(source.boosted),
      thumbs_down: Boolean(source.thumbs_down),
      saved: Boolean(source.saved),
      hidden: Boolean(source.hidden),
      hide_reason: (source.hide_reason as ReaderHideReason | null) ?? null,
      explicitly_hidden: explicitHide,
      rejected: Boolean(source.rejected || source.thumbs_down),
      archive_url: fallback?.archive_url ?? null,
      reading_progress_ratio:
        source.reading_progress_ratio ??
        fallback?.reading_progress_ratio ??
        null,
      reading_checkpoint_heading_id:
        source.reading_checkpoint_heading_id ??
        fallback?.reading_checkpoint_heading_id ??
        null,
      reading_checkpoint_heading_text:
        source.reading_checkpoint_heading_text ??
        fallback?.reading_checkpoint_heading_text ??
        null,
      reading_checkpoint_updated_at:
        source.reading_checkpoint_updated_at ??
        fallback?.reading_checkpoint_updated_at ??
        null,
    };
  }

  function resolveEffectiveHideOnOpen(scope = offlineScope()): boolean {
    return page.data.globalSettings?.hideOnOpen !== undefined
      ? Boolean(page.data.globalSettings.hideOnOpen)
      : Boolean(getCachedOfflineGlobalSettings(scope)?.hideOnOpen);
  }

  async function applyOfflineReaderOpen(
    found: OfflineArticle,
    scope = offlineScope(),
  ): Promise<OfflineArticle> {
    const alreadyRecorded = recordedOfflineOpenId === found.id;
    recordedOfflineOpenId = found.id;
    const hideOnOpen = resolveEffectiveHideOnOpen(scope);
    const shouldRecord =
      !alreadyRecorded && !found.saved && shouldRecordArticleOpen(found);
    const nextOpened = shouldRecord
      ? applyMutationToArticle(found, 'open', { hideOnOpen })
      : found;
    if (shouldRecord) {
      await cacheArticles(scope, [nextOpened]).catch(() => undefined);
      await enqueueOfflineMutation(scope, {
        articleId: found.id,
        type: 'open',
        hideOnOpen,
        articleSnapshot: found,
      }).catch(() => undefined);
      cachedArticleIds.add(found.id);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('feed-me-maybe:offline-article-updated', {
            detail: nextOpened,
          }),
        );
      }
    }
    return nextOpened;
  }

  $effect(() => {
    const incomingArticle = pageData.article;
    const incomingSynthetic = hasSyntheticOfflineFallback(pageData);
    if (incomingArticle !== lastPageDataArticleRef) {
      lastPageDataArticleRef = incomingArticle;
      if (!incomingSynthetic) {
        linkDropDetected = false;
        offlineHydratedArticle = null;
        recordedOfflineOpenId = null;
      } else if (
        offlineHydratedArticle &&
        offlineHydratedArticle.id !== incomingArticle.id
      ) {
        offlineHydratedArticle = null;
      }
    }

    if (
      typeof window !== 'undefined' &&
      incomingSynthetic &&
      recordedOfflineOpenId !== incomingArticle.id
    ) {
      const targetId = incomingArticle.id;
      const scope = offlineScope();
      void (async () => {
        const cached = await refreshCachedArticleIds(scope);
        if (pageData.article.id !== targetId) return;
        const matched = cached.find((entry) => entry.id === targetId);
        const baseArticle: OfflineArticle = matched ?? {
          id: incomingArticle.id,
          url: incomingArticle.url,
          external_url: incomingArticle.external_url ?? null,
          comments_url: incomingArticle.comments_url ?? null,
          title: incomingArticle.title,
          author: incomingArticle.author ?? null,
          categories: incomingArticle.categories ?? null,
          user_tags: incomingArticle.user_tags ?? [],
          ...(incomingArticle.note !== undefined
            ? { note: incomingArticle.note }
            : {}),
          ...(incomingArticle.note_updated_at !== undefined
            ? { note_updated_at: incomingArticle.note_updated_at }
            : {}),
          summary: incomingArticle.summary ?? null,
          content: incomingArticle.content ?? null,
          body_origin: incomingArticle.body_origin ?? null,
          image_url: incomingArticle.image_url ?? null,
          enclosure_url: incomingArticle.enclosure_url ?? null,
          enclosure_type: incomingArticle.enclosure_type ?? null,
          enclosure_kind: incomingArticle.enclosure_kind ?? null,
          enclosure_length: incomingArticle.enclosure_length ?? null,
          enclosure_duration_seconds:
            incomingArticle.enclosure_duration_seconds ?? null,
          enclosure_chapters_url:
            incomingArticle.enclosure_chapters_url ?? null,
          enclosure_chapters_type:
            incomingArticle.enclosure_chapters_type ?? null,
          enclosure_transcript_url:
            incomingArticle.enclosure_transcript_url ?? null,
          enclosure_transcript_type:
            incomingArticle.enclosure_transcript_type ?? null,
          language: incomingArticle.language ?? null,
          published_at: incomingArticle.published_at ?? null,
          fetched_at: incomingArticle.fetched_at ?? null,
          feed_id: incomingArticle.feed_id ?? null,
          feed_title: incomingArticle.feed_title ?? null,
          feed_url: incomingArticle.feed_url ?? null,
          feed_site_url: incomingArticle.feed_site_url ?? null,
          feed_category: incomingArticle.feed_category ?? null,
          feed_language: incomingArticle.feed_language ?? null,
          feed_open_mode: incomingArticle.feed_open_mode ?? null,
          feed_audio_playback_rate:
            incomingArticle.feed_audio_playback_rate ?? null,
          feed_audio_skip_intro_secs:
            incomingArticle.feed_audio_skip_intro_secs ?? null,
          feed_audio_skip_outro_secs:
            incomingArticle.feed_audio_skip_outro_secs ?? null,
          feed_enabled: incomingArticle.feed_enabled ?? true,
          read: Boolean(incomingArticle.read),
          read_at: incomingArticle.read_at ?? null,
          saved: Boolean(incomingArticle.saved),
          hidden: Boolean(incomingArticle.hidden),
          hide_reason:
            incomingArticle.hide_reason === 'cleared'
              ? null
              : (incomingArticle.hide_reason ?? null),
          rejected: Boolean(incomingArticle.rejected),
          thumbs_up: Boolean(incomingArticle.thumbs_up),
          boosted: Boolean(incomingArticle.boosted),
          thumbs_down: Boolean(incomingArticle.thumbs_down),
        };
        const nextOpened = await applyOfflineReaderOpen(baseArticle, scope);
        if (pageData.article.id === targetId) {
          offlineHydratedArticle = toReaderArticleData(
            nextOpened,
            incomingArticle,
          );
          if (
            !resumeCheckpoint &&
            checkpointDismissedForId !== targetId &&
            typeof offlineHydratedArticle.reading_progress_ratio === 'number'
          ) {
            void restoreArticleScrollProgress(targetId);
          }
        }
      })();
    }
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const scope = offlineScope();
    void isNavigatorOffline;
    void refreshCachedArticleIds(scope);
  });

  $effect(() => {
    if (
      isSyntheticReaderFallback &&
      (requestedMode === 'proxy' || requestedMode === 'archive')
    ) {
      const toastKey = `${article.id}:${requestedMode}`;
      if (lastOfflineModeToastKey !== toastKey) {
        lastOfflineModeToastKey = toastKey;
        notifyOfflineModeUnavailable(
          requestedMode === 'archive' ? 'Archive' : 'Proxy',
        );
      }
    } else if (!requestedMode || requestedMode === 'app') {
      lastOfflineModeToastKey = null;
    }
  });

  function enableCurrentArticleSkipOpen(): void {
    if (typeof window === 'undefined') return;
    try {
      const current = new URL(window.location.href);
      if (!/^\/articles\/[^/]+$/.test(current.pathname)) return;
      if (current.searchParams.get('skipOpen') === '1') return;
      current.searchParams.set('skipOpen', '1');
      window.history?.replaceState?.(
        window.history.state,
        '',
        `${current.pathname}${current.search}${current.hash}`,
      );
    } catch {
      // Ignore restricted history environments.
    }
  }

  async function reconcilePendingOutboxReaderState(
    targetId: string,
  ): Promise<void> {
    if (typeof window === 'undefined') return;
    const scope = offlineScope();
    const mutations = await getOfflineMutations(scope).catch(() => []);
    if (isReaderDestroyed || article.id !== targetId) return;
    if (pendingActionsByArticle[targetId]) return;
    const relevant = mutations.filter(
      (mutation) =>
        mutation.articleId === targetId &&
        mutation.type !== 'open' &&
        (mutation.state === 'pending' ||
          mutation.state === 'processing' ||
          mutation.state === 'blocked'),
    );
    if (relevant.length === 0) return;

    let projected = captureArticleSnapshot({
      read: Boolean(article.read),
      saved: Boolean(article.saved),
      hidden: Boolean(article.hidden),
      hideReason: deriveInitialReaderHideReason(article),
      thumbsUp: Boolean(article.thumbs_up),
      boosted: Boolean(article.boosted),
      thumbsDown: Boolean(article.thumbs_down || article.rejected),
      rejected: Boolean(article.rejected || article.thumbs_down),
      readAt: article.read_at ?? null,
      explicitlyHidden: Boolean(article.explicitly_hidden),
    });
    for (const mutation of relevant) {
      projected = applyMutationToArticle(projected, mutation.type, {
        hideOnOpen: mutation.hideOnOpen,
      });
    }
    if (isReaderDestroyed || article.id !== targetId) return;
    if (pendingActionsByArticle[targetId]) return;
    liked = Boolean(projected.thumbs_up);
    boosted = Boolean(projected.boosted);
    disliked = Boolean(projected.thumbs_down || projected.rejected);
    saved = Boolean(projected.saved);
    hidden = Boolean(projected.hidden);
    const projectedHideReason = projected.hide_reason ?? null;
    explicitlyHidden = Boolean(
      projected.hidden && projectedHideReason === 'manual_hide',
    );
    hideReason = deriveInitialReaderHideReason({
      hidden: projected.hidden,
      hide_reason: projectedHideReason,
      explicitly_hidden: explicitlyHidden,
      rejected: projected.rejected,
      thumbs_down: projected.thumbs_down,
    });
    read = Boolean(projected.read);
    if (!read || !hidden) {
      enableCurrentArticleSkipOpen();
    }
  }

  $effect(() => {
    const nextArticleId = article.id;
    const isSwitchingArticle = activeArticleId !== nextArticleId;
    if (
      isSwitchingArticle ||
      !untrack(() => Boolean(pendingActionsByArticle[nextArticleId]))
    ) {
      liked = !!article.thumbs_up;
      boosted = !!article.boosted;
      disliked = !!article.thumbs_down || !!article.rejected;
      saved = !!article.saved;
      hidden = !!article.hidden;
      explicitlyHidden = Boolean(article.explicitly_hidden);
      hideReason = deriveInitialReaderHideReason(article);
      matchedFeatures = Array.isArray(article.matched_features)
        ? [...article.matched_features]
        : [];
      if (isSwitchingArticle) {
        archivingPrefId = null;
        attributionStatusAnnouncement = '';
      }
      read = !!article.read;
      void reconcilePendingOutboxReaderState(nextArticleId);
    }
    if (
      pageData.markedReadOnOpen &&
      lastInvalidatedReadOpenId !== nextArticleId
    ) {
      lastInvalidatedReadOpenId = nextArticleId;
      invalidateReaderCounts();
    }
    if (
      typeof window !== 'undefined' &&
      hasMutationWatermarkPayload(
        pageData as unknown as Record<string, unknown>,
      )
    ) {
      const watermarkKey = `${nextArticleId}:${pageData.previousServerStateAt ?? ''}:${pageData.serverStateAt ?? ''}:${pageData.serverRevision ?? ''}:${pageData.stateHistoryAnchor ?? ''}`;
      if (lastRecordedOpenWatermarkKey !== watermarkKey) {
        lastRecordedOpenWatermarkKey = watermarkKey;
        void recordMutationWatermarkAndRefreshIfRolledBack(
          offlineScope(),
          pageData.previousServerStateAt,
          pageData.serverStateAt,
          extractMutationWatermarkMetadata(
            pageData as unknown as Record<string, unknown>,
          ),
        );
      }
    }

    if (isSwitchingArticle) {
      const hadPreviousArticle = activeArticleId !== '';
      scrollCoalescer.cancel();
      if (hadPreviousArticle) {
        readingProgressCache.flush();
        flushReadingCheckpoint({ keepalive: true });
      } else {
        cancelReadingCheckpoint();
      }
      activeArticleId = nextArticleId;
      resumeCheckpoint = null;
      checkpointDismissedForId = null;
      searchHighlightsDismissedForId = null;
      searchHighlightAutoScrolledForId = null;
      activeSearchMatchIndex = 0;
      searchHighlightMatches = [];
      lastSentCheckpointSignature = '';
      autoMarkedReadForId = null;
      readerNavigationSeq += 1;
      failedPrefetchKey = null;
      loadFullTextController?.abort();
      loadFullTextController = null;
      summarizeController?.abort();
      summarizeController = null;
      translateController?.abort();
      translateController = null;
      fetchedContent = null;
      fetchedAiSummary = undefined;
      activeTranslation = pageData.cachedTranslation ?? null;
      showTranslation = false;
      translating = false;
      translateError = '';
      translateUnauthorized = false;
      translateErrorStatus = null;
      translateRetryable = true;
      translateRetryAt = null;
      lastTranslateForce = false;
      crawledImageUrl = null;
      crawledReadingTimeMinutes = undefined;
      crawlStatus = pageData.crawlStatus ?? 'idle';
      fetchingContent = false;
      fetchContentError = '';
      fetchContentUnauthorized = false;
      summarizing = false;
      summarizeError = '';
      summarizeUnauthorized = false;
      summarizeErrorStatus = null;
      summarizeRetryable = true;
      summarizeRetryAt = null;
      lastSummarizeForce = false;
      fullTextConfirmed = article.body_origin === 'crawled';
      archiveSnapshotConfirmed = false;
      fetchedArchiveContent = null;
      fetchedArchiveTitle = null;
      fetchedArchiveUrl = null;
      selectedContentSource = null;
      showArticleChanges = false;
      feedCommentaryOpen = true;
      heroImageBroken = false;
      cachedHeadingElements = [];
      outlineHeadings = [];
      outlineOpen = false;
      activeHeadingId = '';
      articleLinks = [];
      linksPanelOpen = false;
      linkSaveStates = {};
      anchorReturn = null;
      footnotePopover = null;
      footnotePopoverStyle = '';
      // Untracked: selecting text must not re-run this article sync.
      untrack(() => closeSelectionPopover({ clearSelection: true }));
      untrack(() => clearFocusedParagraph());
      clearProgrammaticScroll();
      clearOutlineHeadingLock();
      readerMoreOpen = false;
      readerSnoozeOpen = false;
      lightboxOpen = false;
      lightboxIndex = 0;
      mediaPictureSources = {};
      inlineImageFallbacks = {};
      failedLightboxPrimary = {};
      revealedHiddenImageKeys = {};
      heroImageRevealed = false;
      pendingRevealFocusKey = null;
      resetLightboxSwipeState(true);
      lightboxSuppressClickUntil = 0;
      speechCompletedNaturally = false;
      speechCompletedScrollTop = null;
      const autoStartSpeechOnSwitch =
        hadPreviousArticle && pendingSpeechAutoStart && !isRelatedArticle;
      pendingSpeechAutoStart = false;
      stopSpeech({ restoreFocus: false });
      if (hadPreviousArticle) {
        void restoreArticleScrollProgress(nextArticleId).then(() => {
          if (
            autoStartSpeechOnSwitch &&
            !isReaderDestroyed &&
            article.id === nextArticleId
          ) {
            startSpeechFromStart();
          }
        });
      }
    } else if (!fetchedContent && !fetchingContent) {
      crawlStatus = pageData.crawlStatus ?? 'idle';
      if (article.body_origin === 'crawled') {
        fullTextConfirmed = true;
      }
    }
  });

  const isEmbeddedMode = $derived(mode === 'iframe' || mode === 'proxy');
  const isReaderMode = $derived(mode === 'app' || mode === 'archive');
  const showSearchMatchBar = $derived(
    isReaderMode &&
      readerHighlightTerms.length > 0 &&
      !searchHighlightsDismissed &&
      searchMatchCount > 0,
  );
  const hasOutline = $derived(isReaderMode && outlineHeadings.length >= 2);
  const hasArticleLinks = $derived(isReaderMode && articleLinks.length > 0);
  const minOutlineHeadingLevel = $derived(
    outlineHeadings.length > 0
      ? Math.min(...outlineHeadings.map((heading) => heading.level))
      : 2,
  );
  const reactionsLocked = $derived(explicitlyHidden || disliked);
  async function archivePreferenceFromReader(
    feature: AutoHideAttributionFeature,
    trigger?: HTMLButtonElement | null,
  ) {
    if (archivingPrefId) return;
    archivingPrefId = feature.id;
    try {
      await archiveAutoHidePreference({
        feature,
        trigger,
        container: attributionBannerEl,
        offline: isOfflineReader,
        fallbackTargets: [
          () => restoreStoryBannerButtonEl,
          () => attributionMemoryLinkEl,
          () => articleTitleEl,
          () => backToListLinkEl,
        ],
        onArchived: async () => {
          matchedFeatures =
            updateAttributionFeaturesActiveState(
              matchedFeatures,
              feature,
              false,
            ) ?? [];
          invalidateReaderCounts();
          await refreshAll().catch(() => {});
        },
        onRestored: async () => {
          matchedFeatures =
            updateAttributionFeaturesActiveState(
              matchedFeatures,
              feature,
              true,
            ) ?? [];
          invalidateReaderCounts();
          await refreshAll().catch(() => {});
        },
        onAnnounce: (message) => {
          attributionStatusAnnouncement = message;
        },
      });
    } finally {
      archivingPrefId = null;
    }
  }

  let mutingRuleKey = $state<string | null>(null);
  const muteAuthorName = $derived(
    article.feed_id ? sanitizeMuteRuleValue(article.author) : '',
  );
  const muteTags = $derived(
    article.feed_id ? parseArticleTags(article.categories) : [],
  );

  async function muteRuleFromReader(field: MuteRuleField, value: string) {
    const targetFeedId = article.feed_id;
    const sanitizedValue = sanitizeMuteRuleValue(value);
    if (!targetFeedId || !sanitizedValue || mutingRuleKey) return;

    const key = `${targetFeedId}:${field}:${sanitizedValue.toLowerCase()}`;
    mutingRuleKey = key;

    const currentSnapshot = captureArticleSnapshot({
      read,
      saved,
      hidden,
      hideReason,
      thumbsUp: liked,
      boosted,
      thumbsDown: disliked,
      rejected: disliked,
      readAt: read ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden,
    });

    try {
      await muteFeedRule({
        feedId: targetFeedId,
        field,
        value: sanitizedValue,
        offline: isOfflineReader,
        offlineScope: offlineScope(),
        fallbackArticles: [currentSnapshot],
        onMuted: async ({ hiddenArticleIds }) => {
          if (hiddenArticleIds.includes(article.id)) {
            hidden = true;
            hideReason = 'filter_rule';
          }
          invalidateReaderCounts();
          await refreshAll().catch(() => {});
        },
        onUndone: async ({ restoredArticleIds }) => {
          if (restoredArticleIds.includes(article.id)) {
            hidden = false;
            hideReason = null;
          }
          invalidateReaderCounts();
          await refreshAll().catch(() => {});
        },
      });
    } finally {
      mutingRuleKey = null;
    }
  }

  async function restoreStoryFromAttributionBanner(
    trigger?: HTMLButtonElement | null,
  ) {
    const focusGuard = createFocusGuard(
      trigger ?? restoreStoryBannerButtonEl ?? undefined,
    );
    await interact('hide');
    await tick();
    focusGuard.restore([
      () => restoreStoryBannerButtonEl,
      () => articleTitleEl,
      () => backToListLinkEl,
    ]);
  }

  const canRestore = $derived(
    canRestoreReaderArticle({
      hidden,
      explicitlyHidden,
      disliked,
      hideReason,
    }),
  );
  const primaryExternalHref = $derived(
    resolveArticlePrimaryExternalUrl(article) || article.url,
  );
  const discussionHref = $derived(resolveArticleDiscussionUrl(article));
  const discoverableLinkedSite = $derived.by(() => {
    if (isOfflineReader || !openAddFeed) return null;
    return resolveDiscoverableLinkedSite(article, shellFeedState?.getFeeds());
  });
  const redditThreadPermalink = $derived(resolveRedditThreadPermalink(article));

  function handleDiscoverLinkedSite(options?: { fromMoreMenu?: boolean }) {
    const target = discoverableLinkedSite;
    if (!target || !openAddFeed) return;
    if (options?.fromMoreMenu) {
      closeReaderMore({ focusSummary: false });
    }
    openAddFeed(target.url, { autoPreview: true });
  }
  const isRedditPost = $derived(Boolean(redditThreadPermalink));
  const isLinkBlogEntry = $derived(isLinkBlogArticle(article));
  const feedPermalinkHref = $derived(resolveArticleFeedPermalink(article));
  const feedCommentaryPlainText = $derived(
    feedHtmlContent ? stripHtmlToText(feedHtmlContent).trim() : '',
  );
  const fullTextPlainText = $derived(
    fullTextContent ? stripHtmlToText(fullTextContent).trim() : '',
  );
  const showFeedCommentaryCallout = $derived(
    activeContentSource === 'full' &&
      isLinkBlogEntry &&
      Boolean(feedHtmlContent) &&
      Boolean(fullTextContent) &&
      feedCommentaryPlainText.length > 0 &&
      feedCommentaryPlainText !== fullTextPlainText,
  );
  const renderedFeedCommentary = $derived(
    showFeedCommentaryCallout && feedHtmlContent
      ? renderContent(feedHtmlContent, feedPermalinkHref || article.url)
      : '',
  );
  const renderedArticleContent = $derived(
    isShowingTranslation && activeTranslation
      ? renderContent(
          activeTranslation.translated_html,
          primaryExternalHref,
          undefined,
          { hideImages: untrack(() => typography.hideImages) },
        )
      : activeBodyContent
        ? renderContent(
            activeBodyContent,
            primaryExternalHref,
            activeContentSource === 'archive' ? effectiveArchiveUrl : undefined,
            { hideImages: untrack(() => typography.hideImages) },
          )
        : '',
  );
  const renderedSummaryFallback = $derived(
    !activeBodyContent && article.summary
      ? renderContent(
          article.summary,
          primaryExternalHref,
          article.archive_url ?? undefined,
          { hideImages: untrack(() => typography.hideImages) },
        )
      : '',
  );
  const exportableArticleHtml = $derived(
    (activeBodyContent || isShowingTranslation
      ? renderedArticleContent
      : renderedSummaryFallback
    ).replace(/\bdata-deferred-(srcset|src)=/gi, '$1='),
  );
  const activeExportContentSource = $derived<ArticleMarkdownContentSource>(
    activeBodyContent ? activeContentSource : 'summary',
  );
  const canExportArticleMarkdown = $derived(
    Boolean(displayArticleTitle?.trim() || exportableArticleHtml.trim()),
  );
  const canPrintArticle = $derived(
    !isEmbeddedMode && Boolean(exportableArticleHtml.trim()),
  );
  const showHero = $derived(
    shouldShowArticleHero({
      articleUrl: primaryExternalHref,
      heroUrl: heroImageBroken ? null : heroImageUrl,
      content: activeBodyContent || article.summary,
    }),
  );
  const extractedArticleImages = $derived(
    extractArticleImages({
      articleUrl: primaryExternalHref,
      heroUrl: showHero ? heroImageUrl : null,
      content: activeBodyContent || article.summary,
    }),
  );
  const articleImages = $derived(
    extractedArticleImages.map((item, index) => {
      const domFallback = inlineImageFallbacks[index];
      const primarySrc = mediaPictureSources[index] || item.src;
      if (domFallback && domFallback !== primarySrc) {
        return item.fallbackSrc === domFallback
          ? item
          : { ...item, fallbackSrc: domFallback };
      }
      return item;
    }),
  );

  function getLightboxPrimarySrc(image: ArticleImage, index: number): string {
    return mediaPictureSources[index] || image.src;
  }

  function resolveLightboxImageSrc(image: ArticleImage, index: number): string {
    const primary = getLightboxPrimarySrc(image, index);
    const fallback =
      image.fallbackSrc && image.fallbackSrc !== primary
        ? image.fallbackSrc
        : undefined;
    if (fallback && failedLightboxPrimary[index] === primary) {
      return fallback;
    }
    return primary;
  }

  function handleLightboxImageError(index: number): void {
    const image = articleImages[index];
    if (!image) return;
    const primary = getLightboxPrimarySrc(image, index);
    const fallback = image.fallbackSrc;
    if (!fallback || fallback === primary) return;
    if (failedLightboxPrimary[index] === primary) return;
    failedLightboxPrimary = { ...failedLightboxPrimary, [index]: primary };
  }

  const activeLightboxImage = $derived(articleImages[lightboxIndex] ?? null);
  const activeLightboxSrc = $derived(
    activeLightboxImage
      ? resolveLightboxImageSrc(activeLightboxImage, lightboxIndex)
      : '',
  );
  const activeLightboxCaption = $derived(
    activeLightboxImage ? resolveArticleImageCaption(activeLightboxImage) : '',
  );
  const sourceHref = $derived(
    mode === 'archive' || activeContentSource === 'archive'
      ? effectiveArchiveUrl ||
          `https://archive.is/${encodeURIComponent(primaryExternalHref)}`
      : primaryExternalHref,
  );

  function offlineScope(): string {
    return String(page.data.userId || 'admin');
  }

  function captureArticleSnapshot(state: ReaderStateSnapshot): OfflineArticle {
    const resolvedHideReason =
      state.hidden && state.hideReason !== 'cleared'
        ? (state.hideReason ?? null)
        : null;
    const resolvedExplicitlyHidden = Boolean(
      state.explicitlyHidden ?? resolvedHideReason === 'manual_hide',
    );
    const resolvedRejected = Boolean(state.rejected ?? state.thumbsDown);
    const isPureHideOnOpen =
      state.hidden &&
      !resolvedExplicitlyHidden &&
      !resolvedRejected &&
      (resolvedHideReason === null || resolvedHideReason === 'hide_on_open');
    const isHistoryEligible =
      state.read &&
      !state.saved &&
      !resolvedRejected &&
      (!state.hidden || isPureHideOnOpen);
    return {
      id: article.id,
      feed_id: article.feed_id,
      url: article.url,
      external_url: article.external_url,
      comments_url: article.comments_url,
      title: article.title,
      author: article.author,
      categories: article.categories,
      user_tags: [...readerUserTags],
      ...(effectiveReaderNote !== undefined
        ? { note: effectiveReaderNote }
        : {}),
      ...(effectiveReaderNoteUpdatedAt !== undefined
        ? { note_updated_at: effectiveReaderNoteUpdatedAt }
        : {}),
      summary: article.summary ?? '',
      ai_summary: visibleAiSummary ?? null,
      content: String(articleContent || article.content || ''),
      body_origin: hasLoadedFullText
        ? 'crawled'
        : (article.body_origin ?? null),
      reading_time_minutes: effectiveReadingTimeMinutes,
      image_url: heroImageUrl,
      enclosure_url: article.enclosure_url ?? null,
      enclosure_type: article.enclosure_type ?? null,
      enclosure_kind: article.enclosure_kind ?? null,
      enclosure_length: article.enclosure_length ?? null,
      enclosure_duration_seconds: article.enclosure_duration_seconds ?? null,
      enclosure_chapters_url: article.enclosure_chapters_url ?? null,
      enclosure_chapters_type: article.enclosure_chapters_type ?? null,
      enclosure_transcript_url: article.enclosure_transcript_url ?? null,
      enclosure_transcript_type: article.enclosure_transcript_type ?? null,
      language: article.language ?? null,
      published_at: article.published_at,
      fetched_at: article.fetched_at,
      feed_title: article.feed_title,
      feed_url: article.feed_url,
      feed_site_url: article.feed_site_url,
      feed_category: article.feed_category,
      feed_language: article.feed_language ?? null,
      feed_open_mode: article.feed_open_mode,
      feed_audio_playback_rate: article.feed_audio_playback_rate ?? null,
      feed_audio_skip_intro_secs: article.feed_audio_skip_intro_secs ?? null,
      feed_audio_skip_outro_secs: article.feed_audio_skip_outro_secs ?? null,
      ...(article.feed_enabled !== undefined
        ? { feed_enabled: article.feed_enabled }
        : {}),
      read: state.read,
      read_at: state.read
        ? (state.readAt ??
          article.read_at ??
          article.published_at ??
          article.fetched_at ??
          Date.now())
        : null,
      saved: state.saved,
      hidden: state.hidden,
      hide_reason: resolvedHideReason,
      rejected: resolvedRejected,
      thumbs_up: state.thumbsUp,
      boosted: state.boosted ?? boosted,
      thumbs_down: state.thumbsDown,
      hide_on_open: isPureHideOnOpen,
      history_cached: isHistoryEligible,
    };
  }

  function setArticlePendingAction(
    targetId: string,
    action: InteractionType | null,
  ): void {
    if (action === null) {
      if (!(targetId in pendingActionsByArticle)) return;
      const { [targetId]: _removed, ...rest } = pendingActionsByArticle;
      pendingActionsByArticle = rest;
      return;
    }
    pendingActionsByArticle = {
      ...pendingActionsByArticle,
      [targetId]: action,
    };
  }

  async function returnToStream(): Promise<void> {
    readerNavigationSeq += 1;
    const destination = returnPath;
    await waitForInFlightReaderTriage(READER_TRIAGE_NAVIGATION_WAIT_MS);
    syncArticleListScrollState(
      readerQueue,
      article.id,
      dismissedQueueIds,
      destination,
    );
    await goto(destination, { replace: true }).catch(() => undefined);
  }

  function handleBackLinkClick(event: MouseEvent): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    void returnToStream();
  }

  function isModeUnavailableOffline(optionMode: string): boolean {
    return (
      isOfflineReader && (optionMode === 'proxy' || optionMode === 'archive')
    );
  }

  function notifyOfflineModeUnavailable(label: string): void {
    addToast(
      `${label} mode requires an internet connection — showing Reader mode`,
      'warning',
    );
  }

  function handleModeSwitchClick(
    event: MouseEvent,
    option: (typeof READER_MODE_SWITCHES)[number],
    fromMoreMenu = false,
  ): void {
    const disabledOffline = isModeUnavailableOffline(option.mode);
    if (guardAriaDisabledClick(event, disabledOffline)) {
      notifyOfflineModeUnavailable(option.label);
      return;
    }
    if (fromMoreMenu) {
      closeReaderMore();
    }
  }

  function handleModeSwitchKeydown(
    event: KeyboardEvent,
    option: (typeof READER_MODE_SWITCHES)[number],
  ): void {
    const disabledOffline = isModeUnavailableOffline(option.mode);
    if (disabledOffline && (event.key === 'Enter' || event.key === ' ')) {
      guardAriaDisabledKeydown(event, true);
      notifyOfflineModeUnavailable(option.label);
    }
  }

  // A save can settle after the reader has moved on, so update the cache by id.
  // Opening an article already caches it.
  async function cacheReaderNote(
    id: string,
    note: string,
    noteUpdatedAt: string | null,
  ): Promise<void> {
    if (typeof window === 'undefined' || isOfflineReader) return;
    const scope = offlineScope();
    const cached = await getCachedArticleById(scope, id);
    if (!cached) return;
    await cacheArticles(scope, [
      { ...cached, note, note_updated_at: noteUpdatedAt },
    ]);
  }

  async function cacheReaderState(
    state: ReaderStateSnapshot,
    targetId = article.id,
    snapshot?: OfflineArticle,
  ): Promise<void> {
    if (!snapshot && article.id !== targetId) return;
    const baseSnapshot = snapshot ?? captureArticleSnapshot(state);
    if (baseSnapshot.id !== targetId) return;
    await persistReaderStateSnapshot({
      scope: offlineScope(),
      targetId,
      state,
      snapshot: baseSnapshot,
      hasLoadedFullText,
    });
  }

  async function applyLiveArticleUpdate(
    detail: ArticleUpdatedEventDetail,
  ): Promise<void> {
    if (detail.articleId !== article.id) return;
    if (typeof detail.aiSummary === 'string' && detail.aiSummary.trim()) {
      fetchedAiSummary = detail.aiSummary;
      summarizeError = '';
      summarizeUnauthorized = false;
      summarizeErrorStatus = null;
      summarizeRetryable = true;
      summarizeRetryAt = null;
      summarizing = false;
      if (!detail.upgraded && !detail.content) {
        return;
      }
    }
    if (detail.status === 'failed') {
      if (!hasLoadedFullText) {
        crawlStatus = 'failed';
        if (detail.error?.trim()) {
          fetchContentError = detail.error.trim();
        }
      }
      return;
    }
    if (!detail.upgraded) {
      if (crawlStatus === 'pending') {
        crawlStatus = 'idle';
      }
      return;
    }

    let nextHtml = detail.content;
    if (!nextHtml) {
      try {
        const res = await fetchWithCsrf('/api/offline/articles', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [article.id] }),
        });
        if (res.status === 401) {
          markSessionExpired();
          return;
        }
        if (res.ok) {
          clearSessionExpired();
          const payload = (await res.json()) as {
            articles?: Array<{
              id?: string;
              content?: string;
              image_url?: string | null;
              body_origin?: string | null;
              reading_time_minutes?: number | null;
            }>;
          };
          const found = payload.articles?.find(
            (entry) => entry.id === detail.articleId,
          );
          if (found?.content) {
            nextHtml = found.content;
          }
          if (!detail.imageUrl && found?.image_url) {
            detail = { ...detail, imageUrl: found.image_url };
          }
          if (!detail.bodyOrigin && found?.body_origin) {
            detail = { ...detail, bodyOrigin: found.body_origin };
          }
          if (
            detail.readingTimeMinutes === undefined &&
            found &&
            'reading_time_minutes' in found
          ) {
            detail = {
              ...detail,
              readingTimeMinutes: found.reading_time_minutes ?? null,
            };
          }
        }
      } catch {
        return;
      }
    }
    if (!nextHtml || detail.articleId !== article.id) return;

    const upgrade = applyUpgradedReaderContent({
      currentArticleId: article.id,
      currentContent: articleContent,
      summary: article.summary,
      detail: {
        ...detail,
        status: 'upgraded',
        upgraded: true,
        content: nextHtml,
      },
    });
    if (!upgrade.accepted || !upgrade.nextContent) {
      crawlStatus = upgrade.nextCrawlStatus ?? 'idle';
      return;
    }

    const main = document.querySelector<HTMLElement>('#main-content, main');
    const prevScrollTop = main?.scrollTop ?? 0;
    let anchorBlockIndex = -1;
    let anchorTopOffset = 0;
    if (main && articleContentEl && prevScrollTop > 0) {
      const mainRect = main.getBoundingClientRect();
      const blocks = Array.from(articleContentEl.children);
      for (let i = 0; i < blocks.length; i++) {
        const rect = blocks[i].getBoundingClientRect();
        if (rect.bottom > mainRect.top + 48) {
          anchorBlockIndex = i;
          anchorTopOffset = rect.top - mainRect.top;
          break;
        }
      }
    }

    fetchedContent = upgrade.nextContent;
    if (detail.readingTimeMinutes !== undefined) {
      crawledReadingTimeMinutes = detail.readingTimeMinutes;
    }
    if (upgrade.nextImageUrl && !article.image_url) {
      crawledImageUrl = upgrade.nextImageUrl;
      heroImageBroken = false;
    }
    fullTextConfirmed = true;
    crawlStatus = upgrade.nextCrawlStatus ?? 'idle';
    fetchContentError = '';

    await tick();
    if (main && prevScrollTop > 0 && articleContentEl) {
      const blocks = Array.from(articleContentEl.children);
      if (anchorBlockIndex >= 0 && anchorBlockIndex < blocks.length) {
        const mainRect = main.getBoundingClientRect();
        const nextRect = blocks[anchorBlockIndex].getBoundingClientRect();
        const delta = nextRect.top - mainRect.top - anchorTopOffset;
        if (Math.abs(delta) > 2) {
          main.scrollTop = Math.max(0, main.scrollTop + delta);
        }
      } else {
        const max = Math.max(0, main.scrollHeight - main.clientHeight);
        main.scrollTop = Math.min(max, prevScrollTop);
      }
    }

    void cacheReaderState(
      {
        read,
        saved,
        hidden,
        hideReason,
        explicitlyHidden,
        boosted,
        rejected: disliked,
        thumbsUp: liked,
        thumbsDown: disliked,
      },
      detail.articleId,
    );
  }

  async function reconcileReaderAfterReconnect(): Promise<void> {
    if (mode !== 'app') return;
    const currentId = article.id;
    try {
      const res = await fetchWithCsrf('/api/offline/articles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [currentId] }),
      });
      if (res.status === 401) {
        markSessionExpired();
        return;
      }
      if (!res.ok || article.id !== currentId) return;
      clearSessionExpired();
      const payload = (await res.json()) as {
        articles?: Array<{
          id?: string;
          content?: string | null;
          image_url?: string | null;
          body_origin?: string | null;
          reading_time_minutes?: number | null;
          crawl_status?: 'idle' | 'pending' | 'failed' | null;
        }>;
      };
      const found = payload.articles?.find((entry) => entry.id === currentId);
      if (!found || article.id !== currentId) return;
      if (
        typeof found.content === 'string' &&
        found.content &&
        found.content !== articleContent &&
        (found.body_origin === 'crawled' ||
          stripHtmlToText(found.content).length >
            stripHtmlToText(articleContent).length)
      ) {
        await applyLiveArticleUpdate({
          articleId: currentId,
          status: 'upgraded',
          upgraded: true,
          content: found.content,
          imageUrl: found.image_url ?? null,
          bodyOrigin: found.body_origin ?? null,
          ...('reading_time_minutes' in found
            ? { readingTimeMinutes: found.reading_time_minutes ?? null }
            : {}),
        });
        return;
      }
      if (
        found.crawl_status === 'idle' ||
        found.crawl_status === 'failed' ||
        found.crawl_status === 'pending'
      ) {
        if (!hasLoadedFullText) {
          crawlStatus = found.crawl_status;
        } else if (crawlStatus === 'pending') {
          crawlStatus = 'idle';
        }
      }
    } catch {
      // Ignore transient network errors during reconnect reconciliation.
    }
  }

  onMount(() => {
    isReaderDestroyed = false;
    const unsubscribeSessionAuth = subscribeSessionAuth((expired) => {
      if (!expired && fetchContentUnauthorized) {
        fetchContentUnauthorized = false;
        fetchContentError = '';
      }
    });
    const handleOutboxChange = () => {
      void reconcilePendingOutboxReaderState(article.id);
    };
    const handleOfflineArticleUpdated = (event: Event) => {
      const updated = (event as CustomEvent<OfflineArticle | undefined>).detail;
      if (!updated || updated.id !== article.id) return;
      if (pendingActionsByArticle[article.id]) return;
      liked = Boolean(updated.thumbs_up);
      boosted = Boolean(updated.boosted);
      disliked = Boolean(updated.thumbs_down || updated.rejected);
      saved = Boolean(updated.saved);
      hidden = Boolean(updated.hidden);
      const updatedHideReason = updated.hide_reason ?? null;
      explicitlyHidden = Boolean(
        updated.hidden && updatedHideReason === 'manual_hide',
      );
      hideReason = deriveInitialReaderHideReason({
        hidden: updated.hidden,
        hide_reason: updatedHideReason,
        explicitly_hidden: explicitlyHidden,
        rejected: updated.rejected,
        thumbs_down: updated.thumbs_down,
      });
      read = Boolean(updated.read);
      if (!read || !hidden) {
        enableCurrentArticleSkipOpen();
      }
    };
    try {
      referrerStream = extractSameOriginReferrer(
        document.referrer,
        location.origin,
      );
    } catch {
      referrerStream = null;
    }

    typography = readReaderTypography();
    if (typography.paragraphFocus && isReaderMode) {
      void tick().then(() => {
        if (
          !isReaderDestroyed &&
          typography.paragraphFocus &&
          isReaderMode &&
          articleContentEl &&
          focusedParagraphIndex < 0
        ) {
          focusFirstVisibleParagraph({ scroll: false });
        }
      });
    }

    const syncTypographyPreferencesFromStorage = (event?: Event) => {
      if (!isReaderTypographyStorageEvent(event)) {
        return;
      }
      const prevHideImages = typography.hideImages;
      const prevParagraphFocus = typography.paragraphFocus;
      typography = readReaderTypography();
      if (!prevHideImages && typography.hideImages) {
        revealedHiddenImageKeys = {};
        heroImageRevealed = false;
        pendingRevealFocusKey = null;
      }
      if (prevParagraphFocus && !typography.paragraphFocus) {
        clearFocusedParagraph();
      } else if (
        !prevParagraphFocus &&
        typography.paragraphFocus &&
        isReaderMode
      ) {
        focusFirstVisibleParagraph({ scroll: false });
      }
    };

    speechRate = readStoredSpeechRate();
    preferredVoiceURI = readStoredSpeechVoice();
    speechAutoAdvance = readStoredSpeechAutoAdvance();
    availableVoices = getAvailableSpeechVoices();

    const refreshSpeechVoices = () => {
      availableVoices = getAvailableSpeechVoices();
    };

    const syncSpeechPreferencesFromStorage = (event?: Event) => {
      if (!isSpeechPreferenceStorageEvent(event)) {
        return;
      }
      const nextPrefs = readStoredSpeechPreferences();
      const rateOrVoiceChanged =
        nextPrefs.rate !== speechRate ||
        nextPrefs.preferredVoiceURI !== preferredVoiceURI;
      speechRate = nextPrefs.rate;
      preferredVoiceURI = nextPrefs.preferredVoiceURI;
      speechAutoAdvance = nextPrefs.autoAdvance;
      if (
        !rateOrVoiceChanged ||
        speechState === 'idle' ||
        !speechBlocks.length
      ) {
        return;
      }
      if (speechState === 'speaking') {
        speakBlockAt(currentSpeechBlockIndex, { forceScroll: false });
      } else if (speechState === 'paused') {
        clearSpeechResumeTimer();
        speechSessionToken += 1;
        cancelReaderSpeech();
      }
    };

    const synthTarget =
      'speechSynthesis' in window ? window.speechSynthesis : null;
    if (synthTarget && typeof synthTarget.addEventListener === 'function') {
      synthTarget.addEventListener('voiceschanged', refreshSpeechVoices);
    }

    mainScrollEl = document.querySelector<HTMLElement>('#main-content, main');
    void restoreArticleScrollProgress(article.id);
    if (isEmbeddedMode && iframeLoading && isIframeAlreadyReady(iframeEl)) {
      void dismissIframeLoading();
    }

    const handleUserScrollInput = () => {
      if (programmaticScroll) {
        clearProgrammaticScroll();
      }
      if (lockedOutlineHeadingId) {
        clearOutlineHeadingLock();
      }
    };

    const handleOnline = () => {
      isNavigatorOffline = false;
      linkDropDetected = false;
      failedPrefetchKey = null;
      if (
        shouldPrefetchReaderQueue(readerQueue, article.id, dismissedQueueIds)
      ) {
        void prefetchNextQueuePage();
      }
    };

    const handleOffline = () => {
      isNavigatorOffline = true;
      if (loadFullTextController) {
        loadFullTextController.abort(READER_OFFLINE_ABORT_REASON);
        fetchContentUnauthorized = false;
        fetchContentError = OFFLINE_FULL_TEXT_NOTICE;
      }
      if (summarizeController) {
        summarizeController.abort(READER_OFFLINE_ABORT_REASON);
        summarizeUnauthorized = false;
        summarizeErrorStatus = null;
        summarizeRetryable = true;
        summarizeRetryAt = null;
        summarizeError = OFFLINE_AI_SUMMARY_NOTICE;
      }
      if (translateController) {
        translateController.abort(READER_OFFLINE_ABORT_REASON);
        translateUnauthorized = false;
        translateErrorStatus = null;
        translateRetryable = true;
        translateRetryAt = null;
        translateError =
          'Offline mode: connect to the network to translate this article.';
      }
      void refreshCachedArticleIds();
    };

    const onOfflineArticlesChanged = () => {
      void refreshCachedArticleIds();
    };

    const onOfflineArticleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<OfflineArticle | undefined>).detail;
      if (detail?.id) {
        cachedArticleIds.add(detail.id);
      }
    };

    const onArticleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<ArticleUpdatedEventDetail>).detail;
      if (!detail) return;
      void applyLiveArticleUpdate(detail);
    };
    const onSseReconnected = () => {
      void reconcileReaderAfterReconnect();
    };
    const handlePageHide = () => {
      scrollCoalescer.cancel();
      readingProgressCache.flush();
      flushReadingCheckpoint({ keepalive: true });
      flushEnclosureResume();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        scrollCoalescer.cancel();
        readingProgressCache.flush();
        flushReadingCheckpoint({ keepalive: true });
        flushEnclosureResume();
      }
    };

    mainScrollEl?.addEventListener('scroll', scrollCoalescer.onScroll, {
      passive: true,
    });
    mainScrollEl?.addEventListener('wheel', handleUserScrollInput, {
      passive: true,
    });
    mainScrollEl?.addEventListener('touchmove', handleUserScrollInput, {
      passive: true,
    });
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('storage', syncSpeechPreferencesFromStorage);
    window.addEventListener(
      SPEECH_PREFERENCES_CHANGED_EVENT,
      syncSpeechPreferencesFromStorage,
    );
    window.addEventListener('storage', syncTypographyPreferencesFromStorage);
    window.addEventListener(
      READER_TYPOGRAPHY_CHANGED_EVENT,
      syncTypographyPreferencesFromStorage,
    );
    window.addEventListener('feed-me-maybe:article-updated', onArticleUpdated);
    window.addEventListener(
      OFFLINE_ARTICLES_CHANGED_EVENT,
      onOfflineArticlesChanged,
    );
    window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      onOfflineArticleUpdated,
    );
    window.addEventListener('feed-me-maybe:sse-reconnected', onSseReconnected);
    window.addEventListener(OFFLINE_OUTBOX_CHANGE_EVENT, handleOutboxChange);
    window.addEventListener(
      'feed-me-maybe:offline-article-updated',
      handleOfflineArticleUpdated,
    );
    const unregisterShortcuts = shortcutShell?.registerViewHandler({
      onCloseMenu: (menu) => {
        const isSnoozeMenu =
          menu instanceof Element &&
          (menu === readerSnoozeDetailsEl ||
            menu.hasAttribute('data-reader-snooze'));
        if (isSnoozeMenu) {
          readerSnoozeOpen = false;
          readerSnoozeRestoreMainFocus = false;
        } else {
          readerMoreOpen = false;
        }
        const focusWasInside =
          typeof document !== 'undefined' &&
          menu instanceof Element &&
          menu.contains(document.activeElement);
        closeDisclosureMenu(
          menu instanceof Element
            ? menu
            : isSnoozeMenu
              ? readerSnoozeDetailsEl
              : readerMoreSummaryEl,
          {
            focusSummary: false,
            onOpenChange: (open) => {
              if (isSnoozeMenu) {
                readerSnoozeOpen = open;
              } else {
                readerMoreOpen = open;
              }
            },
          },
        );
        if (focusWasInside) {
          shortcutShell?.focusMainContent();
        }
      },
      onEscape: (event) => {
        if (lightboxOpen) return false;
        if (selectionPopover) {
          event.preventDefault();
          closeSelectionPopover({ clearSelection: true, restoreFocus: true });
          return true;
        }
        if (footnotePopover) {
          event.preventDefault();
          closeFootnotePopover({ restoreFocus: true });
          return true;
        }
        if (focusedParagraphIndex >= 0 || activeFocusedParagraphEl) {
          event.preventDefault();
          clearFocusedParagraph();
          return true;
        }
        event.preventDefault();
        void returnToStream();
        return true;
      },
      onShortcut: handleReaderShortcut,
    });

    return () => {
      isReaderDestroyed = true;
      unsubscribeSessionAuth();
      unregisterShortcuts?.();
      clearIframeLoadTimer();
      mainScrollEl?.removeEventListener('scroll', scrollCoalescer.onScroll);
      mainScrollEl?.removeEventListener('wheel', handleUserScrollInput);
      mainScrollEl?.removeEventListener('touchmove', handleUserScrollInput);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('storage', syncSpeechPreferencesFromStorage);
      window.removeEventListener(
        SPEECH_PREFERENCES_CHANGED_EVENT,
        syncSpeechPreferencesFromStorage,
      );
      window.removeEventListener(
        'storage',
        syncTypographyPreferencesFromStorage,
      );
      window.removeEventListener(
        READER_TYPOGRAPHY_CHANGED_EVENT,
        syncTypographyPreferencesFromStorage,
      );
      if (
        synthTarget &&
        typeof synthTarget.removeEventListener === 'function'
      ) {
        synthTarget.removeEventListener('voiceschanged', refreshSpeechVoices);
      }
      window.removeEventListener(
        'feed-me-maybe:article-updated',
        onArticleUpdated,
      );
      window.removeEventListener(
        OFFLINE_ARTICLES_CHANGED_EVENT,
        onOfflineArticlesChanged,
      );
      window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        onOfflineArticleUpdated,
      );
      window.removeEventListener(
        'feed-me-maybe:sse-reconnected',
        onSseReconnected,
      );
      window.removeEventListener(
        OFFLINE_OUTBOX_CHANGE_EVENT,
        handleOutboxChange,
      );
      window.removeEventListener(
        'feed-me-maybe:offline-article-updated',
        handleOfflineArticleUpdated,
      );
      scrollCoalescer.cancel();
      readingProgressCache.flush();
      flushReadingCheckpoint({ keepalive: true });
      flushEnclosureResume();
      cachedHeadingElements = [];
      mainScrollEl = null;
      clearProgrammaticScroll();
      clearOutlineHeadingLock();
      document.documentElement.style.removeProperty('--fmm-reader-more-offset');
      loadFullTextController?.abort();
      loadFullTextController = null;
      summarizeController?.abort();
      summarizeController = null;
      translateController?.abort();
      translateController = null;
      stopSpeech({ restoreFocus: false });
    };
  });

  $effect(() => {
    if (typeof document === 'undefined') return;
    const menuOpen = readerMoreOpen;
    if (menuOpen) {
      availableVoices = getAvailableSpeechVoices();
      speechEngine = getActiveSpeechEngine();
    }
    const menuEl = readerMoreActionsEl;
    if (!menuOpen || !menuEl) {
      document.documentElement.style.removeProperty('--fmm-reader-more-offset');
      return;
    }
    const syncMenuOffset = () => {
      const height = menuEl.offsetHeight;
      if (height > 0) {
        document.documentElement.style.setProperty(
          '--fmm-reader-more-offset',
          `${height + 8}px`,
        );
      }
    };
    syncMenuOffset();
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(syncMenuOffset)
        : null;
    observer?.observe(menuEl);
    return () => {
      observer?.disconnect();
      document.documentElement.style.removeProperty('--fmm-reader-more-offset');
    };
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const currentId = article.id;
    const currentRawFrom = rawFrom;
    const currentNeighbors = pageData.neighbors ?? null;
    const expectedSource =
      currentRawFrom !== null ? validatedFrom : referrerStream;
    const currentQueue = isRelatedArticle ? null : untrack(() => readerQueue);
    const currentDismissed = untrack(() => dismissedQueueIds);

    if (
      currentQueue &&
      expectedSource &&
      streamOriginsMatch(currentQueue.source, expectedSource)
    ) {
      if (
        currentQueue.ids.includes(currentId) ||
        Boolean(currentQueue.dismissedIds?.includes(currentId)) ||
        currentDismissed.includes(currentId) ||
        prefetchInFlight !== null
      ) {
        return;
      }
      if (
        currentRawFrom !== null &&
        validatedFrom &&
        streamOriginsMatch(validatedFrom, currentQueue.source)
      ) {
        const extended = extendReaderQueue(currentQueue, currentId, {
          neighbors: currentNeighbors,
        });
        queueState = extended;
        failedPrefetchKey = null;
        persistReaderQueue(extended, currentDismissed);
        return;
      }
    }

    try {
      const rawStored = sessionStorage.getItem(READER_QUEUE_STORAGE_KEY);
      const stored = parseStoredReaderQueue(rawStored, {
        articleId: currentId,
        rawFrom: currentRawFrom,
        requireMembership: isRelatedArticle,
        scope: offlineScope(),
        referrer: referrerStream
          ? `${location.origin}${referrerStream}`
          : document.referrer,
        currentOrigin: location.origin,
        neighbors: currentNeighbors,
      });
      let initialDismissed = stored?.dismissedIds
        ? [...stored.dismissedIds]
        : [];
      if (stored && rawStored) {
        try {
          const parsedRaw = JSON.parse(rawStored) as {
            ids?: unknown;
            dismissedIds?: unknown;
          } | null;
          const wasInStoredIds =
            (Array.isArray(parsedRaw?.ids) &&
              parsedRaw.ids.includes(currentId)) ||
            (Array.isArray(parsedRaw?.dismissedIds) &&
              parsedRaw.dismissedIds.includes(currentId));
          if (!wasInStoredIds) {
            const shouldTreatReloadAsDismissed = isArticleDismissedFromStream(
              stored.source,
              {
                read: Boolean(article.read),
                saved: Boolean(article.saved),
                hidden: Boolean(article.hidden),
                explicitlyHidden: Boolean(article.explicitly_hidden),
                disliked:
                  Boolean(article.thumbs_down) || Boolean(article.rejected),
              },
            );
            if (
              shouldTreatReloadAsDismissed &&
              !initialDismissed.includes(currentId)
            ) {
              initialDismissed = [...initialDismissed, currentId];
            } else if (!shouldTreatReloadAsDismissed) {
              persistReaderQueue(stored, initialDismissed);
            }
          }
        } catch {
          // Ignore malformed raw queue inspection.
        }
      }
      queueState =
        stored && initialDismissed.length > 0
          ? { ...stored, dismissedIds: initialDismissed }
          : stored;
      dismissedQueueIds = initialDismissed;
      failedPrefetchKey = null;
    } catch {
      queueState = null;
      dismissedQueueIds = [];
    }
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    if (
      !shouldPrefetchReaderQueue(readerQueue, article.id, dismissedQueueIds)
    ) {
      return;
    }
    const attemptKey = getPaginationAttemptKey(readerQueue, article.id);
    if (attemptKey && failedPrefetchKey === attemptKey) return;
    void prefetchNextQueuePage();
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const currentId = article.id;
    const currentContent = articleContent || article.content || '';
    void cacheReaderState(
      {
        read,
        saved,
        hidden,
        hideReason,
        thumbsUp: liked,
        boosted,
        thumbsDown: disliked,
        rejected: Boolean(article.rejected || disliked),
        readAt: read ? (article.read_at ?? null) : null,
        explicitlyHidden,
      },
      currentId,
    );
    void currentContent;
  });

  function adjustFontScale(delta: number) {
    typography = writeReaderTypography({
      ...typography,
      fontScale: Number((typography.fontScale + delta).toFixed(2)),
    });
  }

  function setFontFamily(fontFamily: ReaderFontFamily) {
    typography = writeReaderTypography({
      ...typography,
      fontFamily,
    });
  }

  function setLineSpacing(lineSpacing: ReaderLineSpacing) {
    typography = writeReaderTypography({
      ...typography,
      lineSpacing,
    });
  }

  function setColumnWidth(columnWidth: ReaderColumnWidth) {
    typography = writeReaderTypography({
      ...typography,
      columnWidth,
    });
  }

  function setSurfaceTheme(surfaceTheme: ReaderSurfaceTheme) {
    typography = writeReaderTypography({
      ...typography,
      surfaceTheme,
    });
  }

  function setHideImages(hideImages: boolean) {
    if (hideImages && !typography.hideImages) {
      revealedHiddenImageKeys = {};
      heroImageRevealed = false;
      pendingRevealFocusKey = null;
    }
    typography = writeReaderTypography({
      ...typography,
      hideImages,
    });
  }

  function setParagraphFocus(paragraphFocus: boolean) {
    typography = writeReaderTypography({
      ...typography,
      paragraphFocus,
    });
    if (paragraphFocus) {
      if (isReaderMode) {
        focusFirstVisibleParagraph({ scroll: true });
      }
    } else {
      clearFocusedParagraph();
    }
  }

  function setProgressIndicator(progressIndicator: ReaderProgressIndicator) {
    typography = writeReaderTypography({
      ...typography,
      progressIndicator,
    });
  }

  function cycleProgressIndicator() {
    const nextMode = cycleReaderProgressIndicator(typography.progressIndicator);
    const focusWasInsidePill =
      typeof document !== 'undefined' &&
      Boolean(
        document.activeElement &&
        progressPillEl?.contains(document.activeElement),
      );
    setProgressIndicator(nextMode);
    if (nextMode === 'hidden' && focusWasInsidePill) {
      shortcutShell?.focusMainContent();
    }
  }

  function resetTypography() {
    revealedHiddenImageKeys = {};
    heroImageRevealed = false;
    pendingRevealFocusKey = null;
    clearFocusedParagraph();
    typography = resetReaderTypography();
  }

  async function shareArticle() {
    await shareArticleLink(
      { title: article.title, url: primaryExternalHref },
      'Article link copied',
    );
  }

  let sendingExternalArticleIds = $state<string[]>([]);
  const sendingExternalService = $derived(
    sendingExternalArticleIds.includes(article.id),
  );

  async function sendCurrentArticleToExternalService() {
    const targetArticle = { id: article.id, title: article.title };
    if (sendingExternalArticleIds.includes(targetArticle.id)) return;
    sendingExternalArticleIds = [
      ...sendingExternalArticleIds,
      targetArticle.id,
    ];
    try {
      await sendArticleToExternalService(targetArticle);
    } finally {
      sendingExternalArticleIds = sendingExternalArticleIds.filter(
        (sendingId) => sendingId !== targetArticle.id,
      );
    }
  }

  function clearSpeechResumeTimer(): void {
    if (speechResumeCheckTimer !== null) {
      clearTimeout(speechResumeCheckTimer);
      speechResumeCheckTimer = null;
    }
  }

  function clearActiveSpeechHighlight(): void {
    if (activeSpeechElement) {
      clearActiveSpeechBlockState(
        activeSpeechElement,
        READER_SPEECH_DESCRIPTION_ID,
      );
      activeSpeechElement = null;
    }
    if (readerArticleEl) {
      for (const el of readerArticleEl.querySelectorAll(
        '[data-tts-active], [aria-current="step"]',
      )) {
        clearActiveSpeechBlockState(el, READER_SPEECH_DESCRIPTION_ID);
      }
    }
  }

  function scrollSpeechElementIntoView(
    targetEl: HTMLElement,
    force = false,
  ): void {
    if (typeof document === 'undefined') return;
    openClosedDetailsAncestors(targetEl, readerArticleEl);
    scrollReaderElementIntoMain(targetEl, {
      fallbackBlock: 'center',
      clampToMax: 'always',
      comfortBand: force
        ? undefined
        : {
            topOffset: 72,
            getBottomLimit: (mainRect) =>
              computeSpeechComfortBottomLimit(mainRect),
          },
      getTopOffset: (mainRect) =>
        Math.max(72, Math.min(160, Math.round(mainRect.height * 0.28))),
    });
  }

  function highlightSpeechBlock(
    index: number,
    options: { scroll?: boolean; forceScroll?: boolean } = {},
  ): void {
    const candidateEl = speechBlocks[index]?.element ?? null;
    const nextEl =
      candidateEl && candidateEl.isConnected !== false ? candidateEl : null;
    if (activeSpeechElement && activeSpeechElement !== nextEl) {
      clearActiveSpeechBlockState(
        activeSpeechElement,
        READER_SPEECH_DESCRIPTION_ID,
      );
    }
    activeSpeechElement = nextEl;
    if (nextEl) {
      setActiveSpeechBlockState(nextEl, READER_SPEECH_DESCRIPTION_ID);
      if (options.scroll !== false) {
        scrollSpeechElementIntoView(nextEl, Boolean(options.forceScroll));
      }
    }
  }

  function clearFocusedParagraph(): void {
    if (activeFocusedParagraphEl) {
      activeFocusedParagraphEl.removeAttribute('data-paragraph-focus');
      activeFocusedParagraphEl = null;
    }
    if (articleContentEl) {
      for (const el of articleContentEl.querySelectorAll(
        '[data-paragraph-focus]',
      )) {
        el.removeAttribute('data-paragraph-focus');
      }
    }
    focusedParagraphIndex = -1;
  }

  function getReadableParagraphBlocks(): HTMLElement[] {
    if (!isReaderMode || !articleContentEl) return [];
    return extractReadableParagraphBlocks(articleContentEl);
  }

  function getActiveFocusedParagraphElement(): HTMLElement | null {
    if (!isReaderMode || !articleContentEl) return null;
    if (
      activeFocusedParagraphEl &&
      activeFocusedParagraphEl.isConnected !== false &&
      articleContentEl.contains(activeFocusedParagraphEl)
    ) {
      return activeFocusedParagraphEl;
    }
    if (focusedParagraphIndex >= 0) {
      const blocks = getReadableParagraphBlocks();
      const candidate = blocks[focusedParagraphIndex] ?? null;
      if (candidate && candidate.isConnected !== false) {
        activeFocusedParagraphEl = candidate;
        candidate.setAttribute('data-paragraph-focus', 'true');
        return candidate;
      }
    }
    return null;
  }

  function focusParagraphAtIndex(
    blocks: readonly HTMLElement[],
    index: number,
    options: { scroll?: boolean } = {},
  ): boolean {
    if (blocks.length === 0) {
      clearFocusedParagraph();
      return false;
    }
    const clampedIndex = Math.max(0, Math.min(blocks.length - 1, index));
    const nextEl = blocks[clampedIndex] ?? null;
    if (!nextEl || nextEl.isConnected === false) {
      clearFocusedParagraph();
      return false;
    }
    if (activeFocusedParagraphEl && activeFocusedParagraphEl !== nextEl) {
      activeFocusedParagraphEl.removeAttribute('data-paragraph-focus');
    }
    activeFocusedParagraphEl = nextEl;
    focusedParagraphIndex = clampedIndex;
    nextEl.setAttribute('data-paragraph-focus', 'true');
    if (options.scroll !== false) {
      scrollSpeechElementIntoView(nextEl, false);
    }
    return true;
  }

  function focusFirstVisibleParagraph(
    options: { scroll?: boolean } = {},
  ): boolean {
    const blocks = getReadableParagraphBlocks();
    if (blocks.length === 0) {
      clearFocusedParagraph();
      return false;
    }
    const index = findFirstVisibleParagraphIndex(
      blocks,
      getMainScrollContainer(),
    );
    return focusParagraphAtIndex(blocks, index >= 0 ? index : 0, options);
  }

  function stepFocusedParagraph(
    delta: 1 | -1,
    options: { activateIfUnfocused?: boolean } = {},
  ): boolean {
    const blocks = getReadableParagraphBlocks();
    if (blocks.length === 0) {
      clearFocusedParagraph();
      return false;
    }
    const currentEl = getActiveFocusedParagraphElement();
    const currentIndex = currentEl ? blocks.indexOf(currentEl) : -1;
    if (currentIndex < 0) {
      if (!options.activateIfUnfocused) {
        return false;
      }
      const initialIndex = findFirstVisibleParagraphIndex(
        blocks,
        getMainScrollContainer(),
      );
      return focusParagraphAtIndex(
        blocks,
        initialIndex >= 0 ? initialIndex : 0,
        { scroll: true },
      );
    }
    const nextIndex = Math.max(
      0,
      Math.min(blocks.length - 1, currentIndex + delta),
    );
    return focusParagraphAtIndex(blocks, nextIndex, { scroll: true });
  }

  function isReaderMoreCurrentlyOpen(): boolean {
    return (
      readerMoreOpen ||
      Boolean(readerMoreDetailsEl && isDisclosureOpen(readerMoreDetailsEl))
    );
  }

  function stopSpeech(options: { restoreFocus?: boolean } = {}): void {
    const inFlightStartGuard = pendingSpeechStartGuard;
    pendingSpeechStartGuard = null;
    const shouldRestoreFocus =
      options.restoreFocus !== false && !isReaderDestroyed;
    const ttsBarGuard = shouldRestoreFocus
      ? createFocusGuard(ttsControlsEl)
      : null;
    const moreSpeechGuard = shouldRestoreFocus
      ? createFocusGuard([
          () => moreSpeechToggleButtonEl,
          () => moreStopButtonEl,
          () => moreSpeechNavGroupEl,
        ])
      : null;
    const hadSpeechControlFocus = Boolean(
      ttsBarGuard?.hadFocus ||
      moreSpeechGuard?.hadFocus ||
      inFlightStartGuard?.shouldRestore(),
    );
    const stoppedArticleId = article.id;

    speechSessionToken += 1;
    clearSpeechResumeTimer();
    speechLoading = false;
    speechFallbackShown = false;
    cancelReaderSpeech();
    speechState = 'idle';
    speechBlocks = [];
    currentSpeechBlockIndex = 0;
    pausedSpeechStatus = '';
    clearActiveSpeechHighlight();
    clearReaderMediaSession();

    if (shouldRestoreFocus && hadSpeechControlFocus) {
      void tick().then(() => {
        if (
          isReaderDestroyed ||
          article.id !== stoppedArticleId ||
          speechState !== 'idle'
        ) {
          return;
        }
        if (moreSpeechGuard?.shouldRestore()) {
          const restoreTargets = isReaderMoreCurrentlyOpen()
            ? [
                () => moreListenButtonEl,
                () => readAloudButtonEl,
                () => readerMoreSummaryEl,
              ]
            : [() => readAloudButtonEl, () => readerMoreSummaryEl];
          moreSpeechGuard.restore(restoreTargets);
          return;
        }
        const activeGuard =
          [ttsBarGuard, inFlightStartGuard].find((guard) =>
            guard?.shouldRestore(),
          ) ?? null;
        if (!activeGuard) return;
        const restoreTargets = isReaderMoreCurrentlyOpen()
          ? [
              () => moreListenButtonEl,
              () => readAloudButtonEl,
              () => readerMoreSummaryEl,
            ]
          : [() => readAloudButtonEl, () => readerMoreSummaryEl];
        activeGuard.restore(restoreTargets);
      });
    }
  }

  function speakBlockAt(
    index: number,
    options: { forceScroll?: boolean } = {},
  ): void {
    if (!isReaderSpeechSupported()) {
      stopSpeech();
      return;
    }
    if (index < 0 || index >= speechBlocks.length) {
      stopSpeech();
      return;
    }

    clearSpeechResumeTimer();
    const token = ++speechSessionToken;
    const previousEl = activeSpeechElement;
    const block = speechBlocks[index];
    currentSpeechBlockIndex = index;
    speechState = 'speaking';
    speechLoading = false;
    pausedSpeechStatus = '';

    const shouldScroll =
      Boolean(options.forceScroll) || block.element !== previousEl;
    highlightSpeechBlock(index, {
      scroll: shouldScroll,
      forceScroll: options.forceScroll,
    });

    const { utterance, voices } = createReaderSpeechUtterance({
      text: block.text,
      rate: speechRate,
      voices: availableVoices,
      preferredVoiceURI,
      blockElement: block.element,
      articleLang:
        articleContentEl?.getAttribute('lang') ??
        readerArticleEl?.getAttribute('lang') ??
        null,
    });
    if (voices.length > 0 && availableVoices.length === 0) {
      availableVoices = voices;
    }

    const readerUtterance: ReaderUtterance = utterance;
    readerUtterance.onloading = () => {
      if (token === speechSessionToken) speechLoading = true;
    };
    readerUtterance.onfallback = () => {
      if (token !== speechSessionToken) return;
      speechLoading = false;
      if (speechFallbackShown) return;
      speechFallbackShown = true;
      addToast('Enhanced voice unavailable. Using the device voice.', 'info');
    };
    utterance.onstart = () => {
      if (token !== speechSessionToken) return;
      speechLoading = false;
      speechState = 'speaking';
      pausedSpeechStatus = '';
    };
    utterance.onpause = () => {
      if (token !== speechSessionToken) return;
      if (speechState === 'speaking') {
        speechState = 'paused';
        pausedSpeechStatus = formatPausedSpeechStatus(
          'paused',
          currentSpeechBlockIndex,
          speechBlocks.length,
          speechBlocks[currentSpeechBlockIndex],
        );
      }
    };
    utterance.onresume = () => {
      if (token !== speechSessionToken) return;
      if (speechState === 'paused') {
        speechState = 'speaking';
        pausedSpeechStatus = '';
      }
    };
    utterance.onend = () => {
      if (token !== speechSessionToken) return;
      const nextIndex = index + 1;
      if (nextIndex < speechBlocks.length) {
        speakBlockAt(nextIndex);
      } else if (speechAutoAdvance && (nextId || canLoadMoreNext)) {
        void advanceSpeechToNeighbor('next');
      } else {
        const main = getMainScrollContainer();
        speechCompletedNaturally = true;
        speechCompletedScrollTop = main ? main.scrollTop : null;
        stopSpeech();
      }
    };
    utterance.onerror = (event) => {
      if (token !== speechSessionToken) return;
      const errorCode = (event as SpeechSynthesisErrorEvent | undefined)?.error;
      if (errorCode === 'canceled' || errorCode === 'interrupted') {
        return;
      }
      stopSpeech();
      addToast('Text-to-speech playback stopped unexpectedly', 'info');
    };

    cancelReaderSpeech();
    getReaderSpeech()?.speak(readerUtterance);
    void prepareReaderSpeech(speechBlocks.slice(index).map(({ text }) => text));
  }

  function currentSpeechSignature(): string {
    return `${article.id}::${isReaderMode}::${renderedArticleContent}::${
      !activeBodyContent ? (article.summary ?? '') : ''
    }`;
  }

  function startSpeech(): void {
    if (!isReaderSpeechSupported()) {
      addToast('Text-to-speech is not available in this browser', 'info');
      return;
    }
    if (!isReaderMode) return;

    const blocks = extractReaderSpeechBlocks(articleContentEl, {
      title: article.title,
      titleElement: articleTitleEl,
      ...getSpeechChunkOptions(),
    });
    const hasReadableProse = blocks.some((block) => !block.isTitle);
    if (!hasReadableProse || blocks.length === 0) {
      addToast('There is no readable text for this article', 'info');
      return;
    }

    const startedArticleId = article.id;
    const startFocusGuard = createFocusGuard([
      () => readAloudButtonEl,
      () => moreListenButtonEl,
    ]);
    if (startFocusGuard.hadFocus) {
      pendingSpeechStartGuard = startFocusGuard;
    }

    lastSpeechContentSignature = currentSpeechSignature();
    speechBlocks = blocks;
    const main = getMainScrollContainer();
    const scrolledAwayAfterCompletion =
      speechCompletedNaturally &&
      speechCompletedScrollTop !== null &&
      main !== null &&
      main.scrollTop < speechCompletedScrollTop - 48;
    const restartingFromCompletion =
      (speechCompletedNaturally && !scrolledAwayAfterCompletion) ||
      isScrollViewportAtCompletion(main, readingProgress);
    speechCompletedNaturally = false;
    speechCompletedScrollTop = null;

    const initialIndex = findInitialSpeechBlockIndex(blocks, main, {
      completed: restartingFromCompletion,
      readingProgress,
    });
    if (restartingFromCompletion && !blocks[initialIndex]?.element && main) {
      scrollElementTo(main, 0, getReaderScrollBehavior());
    }
    notifyPlaybackStarted('tts');
    speakBlockAt(initialIndex, { forceScroll: restartingFromCompletion });

    if (startFocusGuard.hadFocus && speechState !== 'idle') {
      void tick().then(() => {
        if (pendingSpeechStartGuard !== startFocusGuard) {
          return;
        }
        pendingSpeechStartGuard = null;
        if (
          isReaderDestroyed ||
          article.id !== startedArticleId ||
          speechState === 'idle'
        ) {
          return;
        }
        const restoreTargets = isReaderMoreCurrentlyOpen()
          ? [
              () => moreSpeechToggleButtonEl,
              () => ttsToggleButtonEl,
              () => readerMoreSummaryEl,
            ]
          : [() => ttsToggleButtonEl, () => readerMoreSummaryEl];
        startFocusGuard.restore(restoreTargets);
      });
    }
  }

  function pauseSpeech(): void {
    if (speechState !== 'speaking') return;
    clearSpeechResumeTimer();
    speechState = 'paused';
    pausedSpeechStatus = formatPausedSpeechStatus(
      'paused',
      currentSpeechBlockIndex,
      speechBlocks.length,
      speechBlocks[currentSpeechBlockIndex],
    );
    try {
      getReaderSpeech()?.pause();
    } catch {
      // Keep paused state so resumeSpeech restarts from currentSpeechBlockIndex.
    }
  }

  function resumeSpeech(): void {
    if (speechState !== 'paused') return;
    if (!isReaderSpeechSupported() || speechBlocks.length === 0) {
      stopSpeech();
      return;
    }

    notifyPlaybackStarted('tts');
    const synth = getReaderSpeech();
    if (!synth) return;
    if (!synth.paused && !synth.speaking && !synth.pending) {
      speakBlockAt(currentSpeechBlockIndex);
      return;
    }

    try {
      synth.resume();
      speechState = 'speaking';
      pausedSpeechStatus = '';
    } catch {
      speakBlockAt(currentSpeechBlockIndex);
      return;
    }

    clearSpeechResumeTimer();
    const expectedToken = speechSessionToken;
    speechResumeCheckTimer = setTimeout(() => {
      speechResumeCheckTimer = null;
      if (expectedToken !== speechSessionToken || speechState !== 'speaking') {
        return;
      }
      if (synth.paused || (!synth.speaking && !synth.pending)) {
        speakBlockAt(currentSpeechBlockIndex);
      }
    }, 150);
  }

  function toggleSpeech(): void {
    if (speechState === 'idle') {
      startSpeech();
    } else if (speechState === 'speaking') {
      pauseSpeech();
    } else {
      resumeSpeech();
    }
  }

  function skipSpeechBlock(delta: number): void {
    if (speechState === 'idle' || speechBlocks.length === 0) return;
    const targetIndex = Math.max(
      0,
      Math.min(speechBlocks.length - 1, currentSpeechBlockIndex + delta),
    );
    if (speechState === 'speaking') {
      speakBlockAt(targetIndex);
    } else {
      clearSpeechResumeTimer();
      speechSessionToken += 1;
      cancelReaderSpeech();
      currentSpeechBlockIndex = targetIndex;
      highlightSpeechBlock(targetIndex, { scroll: true });
      pausedSpeechStatus = formatPausedSpeechStatus(
        'paused',
        targetIndex,
        speechBlocks.length,
        speechBlocks[targetIndex],
      );
    }
  }

  function jumpToSpokenBlock(): boolean {
    if (speechState === 'idle' || speechBlocks.length === 0) return false;
    const blockEl = speechBlocks[currentSpeechBlockIndex]?.element ?? null;
    const activeEl =
      blockEl && blockEl.isConnected !== false
        ? blockEl
        : activeSpeechElement && activeSpeechElement.isConnected !== false
          ? activeSpeechElement
          : null;
    if (!activeEl) return false;
    highlightSpeechBlock(currentSpeechBlockIndex, {
      scroll: true,
      forceScroll: true,
    });
    return focusContentElement(activeEl, { preventScroll: true });
  }

  function startSpeechFromStart(): void {
    if (!isReaderSpeechSupported() || !isReaderMode) {
      return;
    }

    const blocks = extractReaderSpeechBlocks(articleContentEl, {
      title: article.title,
      titleElement: articleTitleEl,
      ...getSpeechChunkOptions(),
    });
    const hasReadableProse = blocks.some((block) => !block.isTitle);
    if (!hasReadableProse || blocks.length === 0) {
      stopSpeech({ restoreFocus: false });
      return;
    }

    const main = getMainScrollContainer();
    if (main) {
      beginProgrammaticScroll('auto', 0, main);
      scrollElementTo(main, 0, 'auto');
      readingProgress = 0;
    }
    speechCompletedNaturally = false;
    speechCompletedScrollTop = null;
    lastSpeechContentSignature = currentSpeechSignature();
    speechBlocks = blocks;
    notifyPlaybackStarted('tts');
    speakBlockAt(0, { forceScroll: true });
  }

  async function advanceSpeechToNeighbor(
    direction: 'next' | 'previous',
  ): Promise<void> {
    const targetId = direction === 'next' ? nextId : previousId;
    const canFetchNext = direction === 'next' && !targetId && canLoadMoreNext;
    if (!targetId && !canFetchNext) {
      stopSpeech();
      return;
    }
    pendingSpeechAutoStart = true;
    stopSpeech({ restoreFocus: false });
    readerNavigationSeq += 1;
    try {
      if (targetId) {
        await navigateToReaderNeighbor(targetId, { autoStartSpeech: true });
      } else if (canFetchNext) {
        await handleLoadMoreNext({ autoStartSpeech: true });
      }
    } catch {
      pendingSpeechAutoStart = false;
    }
  }

  function selectSpeechVoice(nextVoiceURI: string): void {
    const normalized = writeStoredSpeechVoice(nextVoiceURI);
    const changed = normalized !== preferredVoiceURI;
    preferredVoiceURI = normalized;

    if (!changed || speechState === 'idle' || speechBlocks.length === 0) {
      return;
    }

    if (speechState === 'speaking') {
      speakBlockAt(currentSpeechBlockIndex, { forceScroll: false });
    } else if (speechState === 'paused') {
      clearSpeechResumeTimer();
      speechSessionToken += 1;
      cancelReaderSpeech();
    }
  }

  function handleSpeechVoiceSelectChange(event: Event): void {
    const selectEl = event.currentTarget as HTMLSelectElement | null;
    if (!selectEl) return;
    selectSpeechVoice(selectEl.value);
  }

  function toggleSpeechAutoAdvance(): void {
    speechAutoAdvance = writeStoredSpeechAutoAdvance(!speechAutoAdvance);
  }

  function adjustSpeechRate(delta: number): void {
    const nextRate = clampSpeechRate(speechRate + delta);
    const changed = nextRate !== speechRate;
    speechRate = writeStoredSpeechRate(nextRate);

    if (!changed || speechState === 'idle' || speechBlocks.length === 0) {
      return;
    }

    if (speechState === 'speaking') {
      speakBlockAt(currentSpeechBlockIndex, { forceScroll: false });
    } else if (speechState === 'paused') {
      clearSpeechResumeTimer();
      speechSessionToken += 1;
      cancelReaderSpeech();
    }
  }

  function syncSpeechMediaSession(
    mediaSessionOverride?: MediaSession | null,
  ): void {
    const state = speechState;
    if (state === 'idle') {
      clearReaderMediaSession(mediaSessionOverride);
      return;
    }
    const hasPrevNeighbor = Boolean(previousId);
    const hasNextNeighbor = Boolean(nextId || canLoadMoreNext);
    syncReaderMediaSession(
      {
        title: article.title,
        author: article.author,
        feedTitle: article.feed_title,
        artworkUrl: heroImageUrl,
      },
      state,
      {
        onPlay: () => {
          if (speechState === 'paused') {
            resumeSpeech();
          } else if (speechState === 'idle') {
            startSpeech();
          }
        },
        onPause: () => {
          pauseSpeech();
        },
        onStop: () => {
          stopSpeech();
        },
        onSeekBackward: () => {
          skipSpeechBlock(-1);
        },
        onSeekForward: () => {
          skipSpeechBlock(1);
        },
        onPreviousTrack: hasPrevNeighbor
          ? () => {
              void advanceSpeechToNeighbor('previous');
            }
          : null,
        onNextTrack: hasNextNeighbor
          ? () => {
              void advanceSpeechToNeighbor('next');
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
        if (speechState === 'speaking') {
          pauseSpeech();
        }
      },
      restoreMediaSession: (session) => {
        if (speechState === 'paused') {
          syncSpeechMediaSession(session);
        }
      },
    });
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    syncSpeechMediaSession();
  });

  $effect(() => {
    const signature = currentSpeechSignature();
    const active = untrack(() => speechState !== 'idle');
    if (!active) {
      lastSpeechContentSignature = signature;
      return;
    }
    if (
      lastSpeechContentSignature &&
      signature !== lastSpeechContentSignature
    ) {
      stopSpeech();
      lastSpeechContentSignature = signature;
    }
  });

  // Prevent main scroll when in iframe/proxy mode
  $effect(() => {
    if (isEmbeddedMode) {
      const main = document.querySelector<HTMLElement>('#main-content, main');
      if (main) main.style.overflow = 'hidden';
      return () => {
        if (main) main.style.overflow = '';
      };
    }
  });

  $effect(() => {
    if (!lightboxOpen) return;

    const opener = lightboxPreviouslyFocused;
    lightboxPreviouslyFocused = null;
    const disposeTrap = attachFocusTrap({
      container: () => lightboxBackdropEl,
      initialFocus: 'container',
      initialFocusTiming: 'raf',
      previouslyFocused: opener,
      listenKeydown: false,
    });
    document.addEventListener('keydown', handleLightboxKeydown);

    return () => {
      document.removeEventListener('keydown', handleLightboxKeydown);
      disposeTrap();
    };
  });

  function findArticleImageIndex(
    images: readonly ArticleImage[],
    image: HTMLImageElement | null,
    anchorHref?: string | null,
  ): number {
    const lookupUrls: string[] = [];
    const pushCandidate = (raw: string | null | undefined) => {
      if (!raw) return;
      const normalized = normalizeArticleImageUrl(raw, primaryExternalHref);
      if (normalized && !lookupUrls.includes(normalized)) {
        lookupUrls.push(normalized);
      }
    };

    if (image) {
      pushCandidate(image.currentSrc);
      pushCandidate(image.getAttribute('src'));
      pushCandidate(image.getAttribute('data-deferred-src'));
      pushCandidate(image.getAttribute('data-src'));
      pushCandidate(image.getAttribute('data-lazy-src'));
      pushCandidate(image.getAttribute('data-original'));
    }
    pushCandidate(anchorHref);

    if (!lookupUrls.length) return -1;

    const exactIndex = images.findIndex((item) =>
      lookupUrls.some(
        (url) => item.src === url || item.matchUrls.includes(url),
      ),
    );
    if (exactIndex >= 0) return exactIndex;

    const lookupKeys = lookupUrls.map((url) => getCanonicalImageKey(url));
    return images.findIndex((item) =>
      [item.src, ...item.matchUrls].some((url) =>
        lookupKeys.includes(getCanonicalImageKey(url)),
      ),
    );
  }

  function syncInlineImageFallback(
    index: number,
    image: HTMLImageElement | null,
    fromLoadEvent = false,
  ): void {
    if (index < 0 || !image) return;
    const deferredSrc = image.getAttribute('data-deferred-src');
    if (
      !fromLoadEvent &&
      !deferredSrc &&
      image.complete === true &&
      typeof image.naturalWidth === 'number' &&
      image.naturalWidth === 0
    ) {
      return;
    }
    const rawCurrent =
      image.currentSrc ||
      (fromLoadEvent ? (image.getAttribute('src') ?? '') : '') ||
      (deferredSrc ?? '');
    if (!rawCurrent) return;
    const normalized = normalizeArticleImageUrl(
      rawCurrent,
      primaryExternalHref,
    );
    if (!normalized) return;
    const prev = untrack(() => inlineImageFallbacks);
    if (prev[index] !== normalized) {
      inlineImageFallbacks = { ...prev, [index]: normalized };
    }
  }

  function syncMediaPictureSource(
    index: number,
    image: HTMLImageElement | null,
    anchor?: HTMLAnchorElement | null,
  ): void {
    if (index < 0 || !image) return;
    const picture = image.closest('picture');
    if (!picture?.querySelector('source[media]')) return;

    if (anchor) {
      const href = normalizeArticleImageUrl(
        anchor.getAttribute('href') ?? '',
        primaryExternalHref,
      );
      const slide = untrack(() => extractedArticleImages[index]);
      if (href && slide && slide.src === href && !slide.linkHref) {
        const pictureUrls = [
          image.currentSrc,
          image.getAttribute('src') ??
            image.getAttribute('data-deferred-src') ??
            '',
          ...Array.from(picture.querySelectorAll('source')).flatMap(
            (sourceEl) =>
              parseSrcsetCandidates(
                sourceEl.getAttribute('srcset') ??
                  sourceEl.getAttribute('data-deferred-srcset') ??
                  '',
              ).map((entry) => entry.url),
          ),
        ]
          .map((raw) =>
            raw ? normalizeArticleImageUrl(raw, primaryExternalHref) : null,
          )
          .filter((url): url is string => Boolean(url));
        if (!pictureUrls.includes(href)) {
          return;
        }
      }
    }

    const current = normalizeArticleImageUrl(
      image.currentSrc || image.getAttribute('data-deferred-src') || '',
      primaryExternalHref,
    );
    const prev = untrack(() => mediaPictureSources);
    if (current && prev[index] !== current) {
      mediaPictureSources = { ...prev, [index]: current };
    }
  }

  $effect(() => {
    const content = articleContentEl;
    const images = extractedArticleImages;
    const hideImages = typography.hideImages;
    const revealedKeys = revealedHiddenImageKeys;
    // Rebuild controls when Svelte replaces the rendered article HTML.
    if (!content || (!renderedArticleContent && !renderedSummaryFallback)) {
      mediaPictureSources = {};
      inlineImageFallbacks = {};
      failedLightboxPrimary = {};
      return;
    }

    mediaPictureSources = {};
    inlineImageFallbacks = {};
    failedLightboxPrimary = {};
    const cleanups: (() => void)[] = [];
    const buttons: HTMLButtonElement[] = [];
    const titleCaptions: HTMLElement[] = [];
    const placeholders: HTMLButtonElement[] = [];

    const inlineImages = Array.from(content.querySelectorAll('img'));
    for (let ordinal = 0; ordinal < inlineImages.length; ordinal += 1) {
      const image = inlineImages[ordinal];
      const anchor = image.closest<HTMLAnchorElement>('a[href]');
      const index = findArticleImageIndex(
        images,
        image,
        anchor?.getAttribute('href'),
      );
      const picture = image.closest('picture');
      const wrapperTarget = picture ?? image;
      const effectiveSrc =
        image.getAttribute('src') ??
        image.getAttribute('data-deferred-src') ??
        '';
      const imageKey = `${ordinal}:${index >= 0 ? index : effectiveSrc}`;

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
            pendingRevealFocusKey = imageKey;
            revealedHiddenImageKeys = {
              ...revealedHiddenImageKeys,
              [imageKey]: true,
            };
          };

          insertAnchor.after(placeholder);
          placeholders.push(placeholder);
          continue;
        }
      }

      restoreElementImageSources(image, hideImages);

      if (index >= 0) {
        syncInlineImageFallback(index, image, false);
        const onLoadFallback = () =>
          syncInlineImageFallback(index, image, true);
        image.addEventListener('load', onLoadFallback);
        cleanups.push(() => image.removeEventListener('load', onLoadFallback));
      }
      if (index >= 0 && picture?.querySelector('source[media]')) {
        const sync = () => syncMediaPictureSource(index, image, anchor);
        sync();
        image.addEventListener('load', sync);
        cleanups.push(() => image.removeEventListener('load', sync));
      }

      let wrappedButton: HTMLButtonElement | null = null;
      if (!wrapperTarget.closest('a[href], button') && index >= 0) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className =
          'block max-w-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-primary-400';
        button.setAttribute(
          'aria-label',
          image.alt
            ? `Enlarge image: ${image.alt}`
            : `Enlarge article image ${index + 1}`,
        );
        button.onclick = () => {
          syncInlineImageFallback(index, image, false);
          syncMediaPictureSource(index, image, null);
          openLightbox(index, button);
        };
        wrapperTarget.replaceWith(button);
        button.append(wrapperTarget);
        buttons.push(button);
        wrappedButton = button;
      }

      const titleText = normalizeImageTitleText(image.getAttribute('title'));
      if (titleText) {
        const figCaptionText = normalizeImageTitleText(
          image.closest('figure')?.querySelector('figcaption')?.textContent,
        );
        if (titleText.toLowerCase() !== figCaptionText.toLowerCase()) {
          const captionAnchor =
            wrappedButton ??
            wrapperTarget.closest('a[href], button') ??
            wrapperTarget;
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

      if (pendingRevealFocusKey === imageKey) {
        pendingRevealFocusKey = null;
        const focusTarget: HTMLElement | null =
          wrappedButton ??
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

    const onResize = () => {
      for (const image of content.querySelectorAll('img')) {
        if (!(image instanceof HTMLImageElement)) continue;
        const anchor = image.closest<HTMLAnchorElement>('a[href]');
        const index = findArticleImageIndex(
          images,
          image,
          anchor?.getAttribute('href'),
        );
        syncInlineImageFallback(index, image, false);
        if (image.closest('picture')) {
          syncMediaPictureSource(index, image, anchor);
        }
      }
    };
    window.addEventListener('resize', onResize, { passive: true });

    return () => {
      window.removeEventListener('resize', onResize);
      for (const cleanup of cleanups) cleanup();
      for (const captionEl of titleCaptions) captionEl.remove();
      for (const button of buttons) button.replaceWith(...button.childNodes);
      for (const placeholder of placeholders) placeholder.remove();
    };
  });

  function clearCodeCopyAnnouncement(): void {
    codeCopyAnnouncementGen += 1;
    if (codeCopyAnnouncementTimer !== null) {
      clearTimeout(codeCopyAnnouncementTimer);
      codeCopyAnnouncementTimer = null;
    }
    codeCopyStatusAnnouncement = '';
  }

  function announceCodeCopy(message: string): void {
    const gen = ++codeCopyAnnouncementGen;
    if (codeCopyAnnouncementTimer !== null) {
      clearTimeout(codeCopyAnnouncementTimer);
      codeCopyAnnouncementTimer = null;
    }
    if (codeCopyStatusAnnouncement === message) {
      codeCopyStatusAnnouncement = '';
      void tick().then(() => {
        if (codeCopyAnnouncementGen !== gen) return;
        codeCopyStatusAnnouncement = message;
      });
    } else {
      codeCopyStatusAnnouncement = message;
    }
    codeCopyAnnouncementTimer = setTimeout(() => {
      if (codeCopyAnnouncementGen !== gen) return;
      codeCopyAnnouncementTimer = null;
      codeCopyStatusAnnouncement = '';
    }, 2000);
  }

  async function copyReaderCodeText(text: string): Promise<boolean> {
    const clipboard = globalThis.navigator?.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      try {
        await clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to textarea fallback.
      }
    }
    if (typeof document === 'undefined' || !document.body) {
      return false;
    }
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return typeof document.execCommand === 'function'
        ? Boolean(document.execCommand('copy'))
        : false;
    } catch {
      return false;
    } finally {
      textarea.remove();
      if (
        previousFocus &&
        previousFocus.isConnected &&
        document.activeElement !== previousFocus &&
        typeof previousFocus.focus === 'function'
      ) {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  function buildArticleMarkdownExport(): string {
    return serializeArticleToMarkdown({
      html: exportableArticleHtml,
      title: displayArticleTitle,
      feedTitle: article.feed_title,
      author: article.author,
      publishedAt: article.published_at,
      canonicalUrl: primaryExternalHref,
      contentSource: activeExportContentSource,
      note: noteEditor?.currentNote() ?? effectiveReaderNote ?? '',
      highlights: orderedHighlightsForExport,
    });
  }

  async function copyArticleAsMarkdown(): Promise<void> {
    if (!canExportArticleMarkdown) return;
    const markdown = buildArticleMarkdownExport();
    if (!markdown) {
      addToast('Unable to copy Markdown', 'error');
      announceCodeCopy('Unable to copy Markdown');
      return;
    }
    const copied = await copyReaderCodeText(markdown);
    if (copied) {
      closeReaderMore();
      addToast('Copied article as Markdown', 'success');
      announceCodeCopy('Copied article as Markdown');
    } else {
      addToast('Unable to copy Markdown', 'error');
      announceCodeCopy('Unable to copy Markdown');
    }
  }

  function downloadArticleAsMarkdown(): void {
    if (!canExportArticleMarkdown) return;
    if (
      typeof document === 'undefined' ||
      !document.body ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      addToast('Unable to download Markdown', 'error');
      announceCodeCopy('Unable to download Markdown');
      return;
    }
    const markdown = buildArticleMarkdownExport();
    if (!markdown) {
      addToast('Unable to download Markdown', 'error');
      announceCodeCopy('Unable to download Markdown');
      return;
    }
    const filename = buildArticleMarkdownFilename(
      displayArticleTitle,
      article.id,
    );
    const blob = new Blob([markdown], {
      type: 'text/markdown;charset=utf-8',
    });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    try {
      link.click();
      closeReaderMore();
      addToast(`Downloaded ${filename}`, 'success');
      announceCodeCopy(`Downloaded ${filename}`);
    } catch {
      addToast('Unable to download Markdown', 'error');
      announceCodeCopy('Unable to download Markdown');
    } finally {
      link.remove();
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    }
  }

  function printArticle(): void {
    if (!canPrintArticle) return;
    closeReaderMore({ focusSummary: false });
    try {
      if (typeof window !== 'undefined' && typeof window.print === 'function') {
        window.print();
      }
    } finally {
      readerMoreSummaryEl?.focus({ preventScroll: true });
    }
  }

  $effect(() => {
    const content = articleContentEl;
    const rendered = renderedArticleContent;
    const summaryFallback = !activeBodyContent ? article.summary : null;
    void rendered;
    void summaryFallback;

    if (!content || (!activeBodyContent && !summaryFallback)) {
      return;
    }

    let disposed = false;
    const wrappedBlocks: Array<{
      wrapper: HTMLDivElement;
      pre: HTMLPreElement;
    }> = [];
    const cleanups: Array<() => void> = [];

    for (const pre of content.querySelectorAll('pre')) {
      if (!pre.parentNode || pre.closest('.reader-code-block')) {
        continue;
      }

      const codeEl = pre.querySelector('code');
      const codeText = pre.textContent ?? '';
      if (!codeText.trim()) {
        continue;
      }

      const language =
        codeEl?.getAttribute('data-language')?.trim() ||
        pre.getAttribute('data-language')?.trim() ||
        '';

      const wrapper = document.createElement('div');
      wrapper.className = 'reader-code-block';
      wrapper.setAttribute('data-code-block-enhanced', 'true');
      wrapper.setAttribute('data-no-reader-swipe', '');

      const header = document.createElement('div');
      header.className = 'reader-code-header';
      header.setAttribute('data-tts-ignore', '');

      if (language) {
        const badge = document.createElement('span');
        badge.className = 'reader-code-language';
        badge.textContent = language;
        header.append(badge);
      }

      const copyAriaLabel = language ? `Copy ${language} code` : 'Copy code';
      const copiedAriaLabel = language
        ? `Copied ${language} code`
        : 'Copied code';
      const copiedAnnouncement = language
        ? `Copied ${language} code to clipboard.`
        : 'Copied code to clipboard.';

      const copyButton = document.createElement('button');
      copyButton.type = 'button';
      copyButton.className = 'reader-code-copy-btn';
      copyButton.textContent = 'Copy';
      copyButton.setAttribute('aria-label', copyAriaLabel);

      let resetTimer: ReturnType<typeof setTimeout> | null = null;
      const clearResetTimer = () => {
        if (resetTimer !== null) {
          clearTimeout(resetTimer);
          resetTimer = null;
        }
      };

      const handleCopy = async (): Promise<void> => {
        const textToCopy = pre.textContent ?? '';
        const copied = await copyReaderCodeText(textToCopy);
        if (disposed) {
          return;
        }
        if (!copied) {
          addToast(
            'Could not access clipboard — select and copy manually',
            'error',
          );
          return;
        }
        clearResetTimer();
        copyButton.textContent = 'Copied';
        copyButton.setAttribute('aria-label', copiedAriaLabel);
        copyButton.setAttribute('data-copied', 'true');
        announceCodeCopy(copiedAnnouncement);
        resetTimer = setTimeout(() => {
          resetTimer = null;
          if (disposed) return;
          copyButton.textContent = 'Copy';
          copyButton.setAttribute('aria-label', copyAriaLabel);
          copyButton.removeAttribute('data-copied');
        }, 2000);
      };

      const onClick = () => {
        void handleCopy();
      };
      copyButton.addEventListener('click', onClick);
      cleanups.push(() => {
        clearResetTimer();
        copyButton.removeEventListener('click', onClick);
      });

      header.append(copyButton);
      pre.replaceWith(wrapper);
      wrapper.append(header, pre);
      wrappedBlocks.push({ wrapper, pre });
    }

    return () => {
      disposed = true;
      clearCodeCopyAnnouncement();
      for (const cleanup of cleanups) cleanup();
      for (const { wrapper, pre } of wrappedBlocks) {
        if (wrapper.parentNode) {
          wrapper.replaceWith(pre);
        }
      }
    };
  });

  function clearOutlineHeadingLock(): void {
    lockedOutlineHeadingId = '';
    if (outlineScrollSettleTimer !== null) {
      clearTimeout(outlineScrollSettleTimer);
      outlineScrollSettleTimer = null;
    }
    if (outlineScrollMaxTimer !== null) {
      clearTimeout(outlineScrollMaxTimer);
      outlineScrollMaxTimer = null;
    }
  }

  function bumpOutlineLockSettleTimer(): void {
    if (!lockedOutlineHeadingId) return;
    if (outlineScrollSettleTimer !== null) {
      clearTimeout(outlineScrollSettleTimer);
    }
    outlineScrollSettleTimer = setTimeout(() => {
      clearOutlineHeadingLock();
    }, 150);
  }

  function lockOutlineHeadingDuringScroll(
    headingId: string,
    behavior: ScrollBehavior,
  ): void {
    clearOutlineHeadingLock();
    lockedOutlineHeadingId = headingId;
    activeHeadingId = headingId;
    if (behavior === 'auto') {
      outlineScrollSettleTimer = setTimeout(() => {
        clearOutlineHeadingLock();
      }, 60);
      return;
    }
    outlineScrollSettleTimer = setTimeout(() => {
      clearOutlineHeadingLock();
    }, 200);
    outlineScrollMaxTimer = setTimeout(() => {
      clearOutlineHeadingLock();
    }, 1200);
  }

  function getMainScrollContainer(): HTMLElement | null {
    if (mainScrollEl && mainScrollEl.isConnected !== false) {
      return mainScrollEl;
    }
    if (typeof document === 'undefined') return null;
    const found = document.querySelector<HTMLElement>('#main-content, main');
    mainScrollEl = found;
    return found;
  }

  function scrollReaderElementIntoMain(
    targetEl: HTMLElement,
    options: ScrollIntoContainerOptions = {},
  ): boolean {
    const main = getMainScrollContainer();
    const didScroll = scrollElementIntoContainer(main, targetEl, options);
    if (
      didScroll &&
      main &&
      programmaticScroll &&
      programmaticScrollTarget !== null &&
      Math.abs(main.scrollTop - programmaticScrollTarget) <= 2
    ) {
      programmaticScrollLastTop = main.scrollTop;
    }
    return didScroll;
  }

  function resolveLandingScrollTop(nextTop: number, maxScroll: number): number {
    const clamped =
      maxScroll > 0
        ? Math.min(maxScroll, Math.max(0, nextTop))
        : Math.max(0, nextTop);
    return Math.round(clamped);
  }

  function getElementMeasuredHeight(el: HTMLElement | null): number {
    if (!el) return 0;
    return el.getBoundingClientRect().height || el.offsetHeight || 0;
  }

  function getProseOffsetInMain(main: HTMLElement | null): number | null {
    if (!main || !articleContentEl) return null;
    const mainRect = main.getBoundingClientRect();
    const proseRect = articleContentEl.getBoundingClientRect();
    return main.scrollTop + (proseRect.top - mainRect.top);
  }

  function captureReaderReturnSpot(
    main: HTMLElement | null,
    targetId: string,
    triggerEl: HTMLElement | null = null,
    spotOptions?: {
      landingScrollTop?: number | null;
      openedOutline?: boolean;
    },
  ): ReaderReturnSpot {
    return {
      scrollTop: Math.max(0, Math.round(main?.scrollTop ?? 0)),
      proseOffsetTop: getProseOffsetInMain(main),
      targetId,
      triggerEl,
      landingScrollTop: spotOptions?.landingScrollTop ?? null,
      openedOutline: spotOptions?.openedOutline ?? false,
      resumedProgress: false,
    };
  }

  function focusReaderOutlineLink(preferredHeadingId?: string): void {
    const listEl =
      readerOutlineList ??
      (typeof document !== 'undefined'
        ? document.getElementById('reader-outline-list')
        : null);
    focusOutlineHeadingLink(listEl, preferredHeadingId);
  }

  async function toggleOutline(
    triggerEl: HTMLElement | null = null,
    options?: { fromShortcut?: boolean },
  ): Promise<void> {
    if (!hasOutline) return;
    const main = getMainScrollContainer();
    const navEl = outlineNavEl;

    if (!outlineOpen) {
      const originHeadingId = activeHeadingId;
      const mainRect = main?.getBoundingClientRect();
      const navRect = navEl?.getBoundingClientRect();
      const isOffScreenAbove = Boolean(
        main && mainRect && navRect && navRect.bottom <= mainRect.top,
      );

      if (isOffScreenAbove && main) {
        if (!anchorReturn) {
          anchorReturn = captureReaderReturnSpot(
            main,
            'reader-outline-list',
            triggerEl,
            { openedOutline: true },
          );
        } else {
          anchorReturn = {
            ...anchorReturn,
            targetId: 'reader-outline-list',
            openedOutline: true,
            landingScrollTop: null,
            resumedProgress: false,
          };
        }
        outlineOpen = true;
        await tick();
        if (outlineNavEl) {
          scrollReaderElementIntoMain(outlineNavEl, {
            clampToMax: 'when-positive',
            getTopOffset: () => 24,
            beforeContainerScroll: (scrollMain, nextTop, max, behavior) => {
              if (anchorReturn) {
                anchorReturn = {
                  ...anchorReturn,
                  landingScrollTop: resolveLandingScrollTop(nextTop, max),
                  resumedProgress: false,
                };
              }
              beginProgrammaticScroll(behavior, nextTop, scrollMain);
            },
          });
        }
        if (options?.fromShortcut) {
          focusReaderOutlineLink(originHeadingId);
        }
        return;
      }

      outlineOpen = true;
      if (options?.fromShortcut) {
        await tick();
        focusReaderOutlineLink(originHeadingId);
      }
      return;
    }

    if (
      options?.fromShortcut &&
      anchorReturn?.openedOutline &&
      anchorReturn.targetId === 'reader-outline-list' &&
      !hasDetourMovedManually(anchorReturn, main?.scrollTop ?? 0)
    ) {
      returnToReadingPosition();
      return;
    }

    if (
      typeof document !== 'undefined' &&
      document.activeElement &&
      readerOutlineList?.contains(document.activeElement)
    ) {
      readerOutlineButton?.focus({ preventScroll: true });
    }

    const beforeScrollTop = main?.scrollTop ?? 0;
    const beforeHeight = getElementMeasuredHeight(navEl);
    const beforeProseTop =
      articleContentEl?.getBoundingClientRect().top ?? null;
    const shouldCompensate = Boolean(
      main &&
      navEl &&
      navEl.getBoundingClientRect().top < main.getBoundingClientRect().top,
    );

    outlineOpen = false;
    await tick();

    if (shouldCompensate && main && outlineNavEl) {
      const afterHeight = getElementMeasuredHeight(outlineNavEl);
      const afterProseTop =
        articleContentEl?.getBoundingClientRect().top ?? null;
      const nextScrollTop = computeCollapsedOutlineScrollTop({
        beforeScrollTop,
        currentScrollTop: main.scrollTop,
        beforeHeight,
        afterHeight,
        beforeProseTop,
        afterProseTop,
      });
      if (nextScrollTop !== main.scrollTop) {
        beginProgrammaticScroll('auto', nextScrollTop, main);
        main.scrollTop = nextScrollTop;
      }
      const max = Math.max(0, main.scrollHeight - main.clientHeight);
      readingProgress = max > 0 ? Math.round((main.scrollTop / max) * 100) : 0;
    }
  }

  function syncActiveHeading(
    mainEl?: HTMLElement | null,
    cachedHeadings: readonly CachedHeadingEntry[] = cachedHeadingElements,
  ): void {
    const main = mainEl ?? getMainScrollContainer();
    const maxScrollTop = main
      ? Math.max(0, main.scrollHeight - main.clientHeight)
      : 0;
    activeHeadingId = computeActiveHeadingId({
      isReaderMode,
      articleContentEl,
      mainEl: main,
      cachedHeadings,
      scrollTop: main?.scrollTop ?? 0,
      maxScrollTop,
      lockedHeadingId: lockedOutlineHeadingId,
    });
  }

  function handleReaderHashChange() {
    const fragment = extractSameDocumentFragment(
      window.location.hash,
      article.url,
      effectiveArchiveUrl,
    );
    if (fragment) {
      scrollToReaderAnchor(fragment, { behavior: 'auto', recordReturn: false });
    }
  }

  function scrollToReaderAnchor(
    rawId: string,
    options: {
      behavior?: ScrollBehavior;
      recordReturn?: boolean;
      fromOutline?: boolean;
      triggerEl?: HTMLElement | null;
    } = {},
  ): boolean {
    if (typeof document === 'undefined' || !readerArticleEl) return false;
    const targetEl = findReaderFragmentTarget(readerArticleEl, rawId);
    if (!targetEl) return false;
    const resolvedTargetId = targetEl.getAttribute('id') ?? '';

    openClosedDetailsAncestors(targetEl, readerArticleEl);
    const focusEl = resolveReaderAnchorFocusTarget(targetEl, readerArticleEl);
    if (focusEl !== targetEl) {
      openClosedDetailsAncestors(focusEl, readerArticleEl);
    }

    const behavior: ScrollBehavior =
      options.behavior ?? getReaderScrollBehavior();

    const matchingOutlineId = outlineHeadings.some(
      (heading) => heading.id === resolvedTargetId,
    )
      ? resolvedTargetId
      : focusEl.id &&
          outlineHeadings.some((heading) => heading.id === focusEl.id)
        ? focusEl.id
        : '';

    if (matchingOutlineId) {
      if (options.fromOutline) {
        lockOutlineHeadingDuringScroll(matchingOutlineId, behavior);
      } else {
        activeHeadingId = matchingOutlineId;
      }
    }

    scrollReaderElementIntoMain(focusEl, {
      behavior,
      fallbackBlock: 'start',
      clampToMax: 'when-positive',
      getTopOffset: () =>
        Number.parseFloat(getComputedStyle(focusEl).scrollMarginTop) ||
        Number.parseFloat(getComputedStyle(targetEl).scrollMarginTop) ||
        40,
      beforeContainerScroll: (scrollMain, nextTop, max, resolvedBehavior) => {
        const originScrollTop = scrollMain.scrollTop;
        const proseOffset = getProseOffsetInMain(scrollMain);
        const wasInProse =
          proseOffset !== null && originScrollTop >= proseOffset - 24;
        const shouldRecordReturn =
          Boolean(options.recordReturn) ||
          (Boolean(options.fromOutline) &&
            (anchorReturn !== null || wasInProse));

        if (shouldRecordReturn) {
          const landingTop = resolveLandingScrollTop(nextTop, max);
          if (anchorReturn !== null) {
            const expectedReturnTop = computeReturnTargetScrollTop({
              spotScrollTop: anchorReturn.scrollTop,
              spotProseOffsetTop: anchorReturn.proseOffsetTop,
              currentProseOffsetTop: proseOffset,
              maxScrollTop: max,
            });
            beginProgrammaticScroll(resolvedBehavior, nextTop, scrollMain);
            anchorReturn =
              Math.abs(nextTop - expectedReturnTop) <= 80
                ? null
                : {
                    ...anchorReturn,
                    targetId: resolvedTargetId,
                    landingScrollTop: landingTop,
                    resumedProgress: false,
                  };
          } else if (Math.abs(nextTop - originScrollTop) >= 4) {
            beginProgrammaticScroll(resolvedBehavior, nextTop, scrollMain);
            anchorReturn = captureReaderReturnSpot(
              scrollMain,
              resolvedTargetId,
              options.triggerEl ?? null,
              { landingScrollTop: landingTop },
            );
          } else {
            beginProgrammaticScroll(resolvedBehavior, nextTop, scrollMain);
          }
        } else {
          beginProgrammaticScroll(resolvedBehavior, nextTop, scrollMain);
        }
      },
      beforeFallbackScroll: (resolvedBehavior) => {
        if (options.recordReturn && !anchorReturn) {
          anchorReturn = {
            scrollTop: 0,
            proseOffsetTop: null,
            targetId: resolvedTargetId,
            triggerEl: options.triggerEl ?? null,
            landingScrollTop: null,
            openedOutline: false,
            resumedProgress: false,
          };
        }
        beginProgrammaticScroll(resolvedBehavior, null, null);
      },
    });

    focusEl.focus({ preventScroll: true });
    return true;
  }

  function returnToReadingPosition(): void {
    if (!anchorReturn) return;
    const spot = anchorReturn;
    const activeEl =
      typeof document !== 'undefined' ? document.activeElement : null;
    const focusWasInsidePill = Boolean(
      activeEl && returnPillEl?.contains(activeEl),
    );
    const focusWasInsideCollapsedOutline = Boolean(
      spot.openedOutline &&
      outlineOpen &&
      activeEl &&
      (readerOutlineList?.contains(activeEl) ||
        outlineNavEl?.contains(activeEl)),
    );
    anchorReturn = null;
    if (spot.openedOutline && outlineOpen) {
      flushSync(() => {
        outlineOpen = false;
      });
    }
    const main = getMainScrollContainer();
    if (main) {
      const max = Math.max(0, main.scrollHeight - main.clientHeight);
      const nextTop = computeReturnTargetScrollTop({
        spotScrollTop: spot.scrollTop,
        spotProseOffsetTop: spot.proseOffsetTop,
        currentProseOffsetTop: getProseOffsetInMain(main),
        maxScrollTop: max,
      });
      beginProgrammaticScroll('auto', nextTop, main);
      scrollElementTo(main, nextTop, 'auto');
      readingProgress = max > 0 ? Math.round((main.scrollTop / max) * 100) : 0;
      readingProgressCache.record(
        activeArticleId || article.id,
        main.scrollTop,
        max,
        { restoringScroll },
      );
      syncActiveHeading(main);
    }
    if (spot.triggerEl?.isConnected) {
      spot.triggerEl.focus({ preventScroll: true });
    } else if (focusWasInsidePill || focusWasInsideCollapsedOutline) {
      shortcutShell?.focusMainContent();
    }
  }

  function dismissAnchorReturn(): void {
    if (!anchorReturn) return;
    const focusWasInsidePill =
      typeof document !== 'undefined' &&
      Boolean(
        document.activeElement &&
        returnPillEl?.contains(document.activeElement),
      );
    anchorReturn = null;
    const main = getMainScrollContainer();
    if (main) {
      const max = Math.max(0, main.scrollHeight - main.clientHeight);
      saveArticleScrollProgress(
        activeArticleId || article.id,
        main.scrollTop,
        max,
      );
    }
    if (focusWasInsidePill) {
      shortcutShell?.focusMainContent();
    }
  }

  type FootnotePopoverState = {
    fragment: string;
    targetId: string;
    label: string;
    html: string;
    triggerEl: HTMLAnchorElement;
    openedScrollTop: number;
  };

  let footnotePopover = $state<FootnotePopoverState | null>(null);
  let footnotePopoverEl = $state<HTMLElement | null>(null);
  let footnotePopoverMode = $state<'anchored' | 'docked'>('anchored');
  let footnotePopoverPlacement = $state<'above' | 'below' | 'bottom'>('below');
  let footnotePopoverStyle = $state('');

  function updateFootnotePopoverPosition(): void {
    if (!footnotePopover || typeof window === 'undefined') return;
    const anchorRect = footnotePopover.triggerEl.getBoundingClientRect();
    const popoverRect = footnotePopoverEl?.getBoundingClientRect();
    const actionBar =
      typeof document !== 'undefined'
        ? document.querySelector<HTMLElement>('.reader-action-bar')
        : null;
    const actionBarRect = actionBar?.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const bottomClearance =
      actionBarRect && actionBarRect.height > 0
        ? Math.max(84, Math.ceil(viewportHeight - actionBarRect.top + 12))
        : 84;
    const pos = computeFootnotePopoverPosition({
      anchorRect,
      popoverWidth: popoverRect?.width || 360,
      popoverHeight: popoverRect?.height || 180,
      viewportWidth,
      viewportHeight,
      bottomClearance,
    });
    footnotePopoverMode = pos.mode;
    footnotePopoverPlacement = pos.placement;
    const rules = [
      `left: ${pos.left}px`,
      `max-width: ${pos.maxWidth}px`,
      `--footnote-popover-max-height: ${pos.maxHeight}px`,
    ];
    if (pos.mode === 'docked') {
      rules.push(`right: ${pos.left}px`);
      rules.push(`bottom: ${pos.bottom ?? 84}px`);
    } else {
      rules.push(`top: ${pos.top ?? 12}px`);
    }
    footnotePopoverStyle = rules.join('; ');
  }

  function openFootnotePopover(
    preview: {
      fragment: string;
      targetId: string;
      label: string;
      html: string;
    },
    triggerEl: HTMLAnchorElement,
  ): void {
    const main = getMainScrollContainer();
    footnotePopover = {
      fragment: preview.fragment,
      targetId: preview.targetId,
      label: preview.label,
      html: preview.html,
      triggerEl,
      openedScrollTop: main?.scrollTop ?? 0,
    };
    updateFootnotePopoverPosition();
    void tick().then(() => {
      if (!footnotePopover || footnotePopover.triggerEl !== triggerEl) return;
      updateFootnotePopoverPosition();
      footnotePopoverEl
        ?.querySelector<HTMLButtonElement>('.reader-footnote-popover-close')
        ?.focus({ preventScroll: true });
    });
  }

  function closeFootnotePopover(
    options: { restoreFocus?: boolean } = {},
  ): void {
    const current = footnotePopover;
    if (!current) return;
    footnotePopover = null;
    footnotePopoverStyle = '';
    if (options.restoreFocus && current.triggerEl.isConnected) {
      current.triggerEl.focus({ preventScroll: true });
    }
  }

  function jumpToFootnoteFromPopover(): void {
    const current = footnotePopover;
    if (!current) return;
    closeFootnotePopover({ restoreFocus: false });
    scrollToReaderAnchor(current.fragment, {
      recordReturn: true,
      triggerEl: current.triggerEl,
    });
  }

  function handleFootnotePopoverBodyClick(event: MouseEvent): void {
    const target = getUnmodifiedPrimaryClickTarget(event);
    const anchor = target?.closest<HTMLAnchorElement>('a[href]');
    if (!anchor) return;

    const fragment = extractReaderLinkFragment(anchor, {
      baseUrl: article.url,
      archiveUrl: article.archive_url,
    });
    if (fragment === null) return;

    event.preventDefault();
    if (!fragment) return;

    const triggerEl = footnotePopover?.triggerEl ?? null;
    closeFootnotePopover({ restoreFocus: false });
    scrollToReaderAnchor(fragment, {
      recordReturn: true,
      triggerEl,
    });
  }

  $effect(() => {
    if ((!isReaderMode || lightboxOpen) && footnotePopover) {
      closeFootnotePopover({ restoreFocus: false });
    }
  });

  $effect(() => {
    const active = footnotePopover;
    if (!active || typeof document === 'undefined') return;

    const onDocumentClick = (event: MouseEvent) => {
      const current = footnotePopover;
      if (!current) return;
      const target = resolveClickTargetElement(event.target);
      if (!target) return;
      if (footnotePopoverEl?.contains(target)) return;
      if (current.triggerEl.contains(target)) return;
      closeFootnotePopover({ restoreFocus: false });
    };

    const onDocumentKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closeFootnotePopover({ restoreFocus: true });
    };

    const onWindowResize = () => {
      updateFootnotePopoverPosition();
    };

    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);
    window.addEventListener('resize', onWindowResize);
    return () => {
      document.removeEventListener('click', onDocumentClick);
      document.removeEventListener('keydown', onDocumentKeydown);
      window.removeEventListener('resize', onWindowResize);
    };
  });

  type SelectionPopoverState = {
    articleId: string;
    text: string;
    quoteText: string;
    prefixText: string;
    suffixText: string;
    anchorRect: FootnotePopoverRectLike;
    startNode: Node | null;
    canListen: boolean;
    openedScrollTop: number;
    activeHighlightId?: string | null;
  };

  let articleHighlights = $state<ArticleHighlight[]>(
    untrack(() =>
      Array.isArray(pageData.highlights) ? [...pageData.highlights] : [],
    ),
  );
  let lastHighlightsArticleId = untrack(() => pageData.article.id);
  let lastPageDataHighlightsRef = untrack(() => pageData.highlights);
  let unanchoredHighlightIds = $state<string[]>([]);
  let highlightDocumentOrderIds = $state<string[]>([]);
  let activeSteppedHighlightId: string | null = null;
  let highlightSaving = $state(false);
  let highlightMutationSeq = 0;
  let highlightNoteDraft = $state('');
  let highlightNoteEditing = $state(false);
  let highlightNoteInputEl = $state<HTMLTextAreaElement | null>(null);
  let editingUnanchoredId = $state<string | null>(null);
  let unanchoredNoteDraft = $state('');

  $effect(() => {
    const nextArticleId = pageData.article.id;
    const nextHighlights = pageData.highlights;
    if (
      nextArticleId !== lastHighlightsArticleId ||
      nextHighlights !== lastPageDataHighlightsRef
    ) {
      const switchedArticle = nextArticleId !== lastHighlightsArticleId;
      lastHighlightsArticleId = nextArticleId;
      lastPageDataHighlightsRef = nextHighlights;
      articleHighlights = Array.isArray(nextHighlights)
        ? [...nextHighlights]
        : [];
      editingUnanchoredId = null;
      unanchoredNoteDraft = '';
      highlightNoteEditing = false;
      highlightNoteDraft = '';
      if (switchedArticle) {
        activeSteppedHighlightId = null;
        highlightMutationSeq += 1;
        highlightSaving = false;
      }
    }
  });

  const unanchoredHighlights = $derived.by(() => {
    if (unanchoredHighlightIds.length === 0 || articleHighlights.length === 0) {
      return [];
    }
    const idSet = new Set(unanchoredHighlightIds);
    return articleHighlights.filter((item) => idSet.has(item.id));
  });

  const orderedHighlightsForExport = $derived.by(() => {
    if (articleHighlights.length === 0) return [];
    if (highlightDocumentOrderIds.length === 0) {
      return articleHighlights;
    }
    const orderRank: Record<string, number> = {};
    for (let i = 0; i < highlightDocumentOrderIds.length; i++) {
      orderRank[highlightDocumentOrderIds[i]!] = i;
    }
    return [...articleHighlights].sort((a, b) => {
      const rankA = orderRank[a.id] ?? Number.MAX_SAFE_INTEGER;
      const rankB = orderRank[b.id] ?? Number.MAX_SAFE_INTEGER;
      return rankA - rankB;
    });
  });

  let selectionPopover = $state<SelectionPopoverState | null>(null);
  let selectionPopoverEl = $state<HTMLElement | null>(null);
  let selectionPopoverMode = $state<'anchored' | 'docked'>('anchored');
  let selectionPopoverPlacement = $state<'above' | 'below' | 'bottom'>('above');
  let selectionPopoverStyle = $state('');
  let selectionPointerDownInside = false;
  let suppressNextSelectionInsideClick = false;

  const activePopoverHighlight = $derived.by(() => {
    const activeId = selectionPopover?.activeHighlightId;
    if (!activeId) return null;
    return articleHighlights.find((item) => item.id === activeId) ?? null;
  });

  function isSpeechSynthesisSupported(): boolean {
    return (
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof SpeechSynthesisUtterance !== 'undefined'
    );
  }

  function updateSelectionPopoverPosition(): void {
    if (!selectionPopover || typeof window === 'undefined') return;
    let anchorRect = selectionPopover.anchorRect;
    if (selectionPopover.activeHighlightId && articleContentEl) {
      const escapedHighlightId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(selectionPopover.activeHighlightId)
          : selectionPopover.activeHighlightId.replace(/["\\]/g, '\\$&');
      const markEl = articleContentEl.querySelector<HTMLElement>(
        `mark[data-highlight-id="${escapedHighlightId}"]`,
      );
      if (markEl) {
        const markRect = markEl.getBoundingClientRect();
        if (markRect.width > 0 || markRect.height > 0) {
          anchorRect = {
            top: markRect.top,
            bottom: markRect.bottom,
            left: markRect.left,
            right: markRect.right,
            width: markRect.width,
            height: markRect.height,
          };
        }
      }
    } else if (articleContentEl && typeof window.getSelection === 'function') {
      const live = resolveReaderSelection(
        window.getSelection(),
        articleContentEl,
      );
      if (live) {
        anchorRect = live.anchorRect;
      }
    }
    const popoverRect = selectionPopoverEl?.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    let bottomClearance = 84;
    if (typeof document !== 'undefined') {
      const clearanceSelectors = [
        '.reader-action-bar',
        '.mobile-status-strip',
        '[data-reader-return-pill]',
      ];
      for (const selector of clearanceSelectors) {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el) continue;
        const style =
          typeof window.getComputedStyle === 'function'
            ? window.getComputedStyle(el)
            : null;
        if (style?.display === 'none' || style?.visibility === 'hidden') {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (
          rect.height <= 0 ||
          rect.width <= 0 ||
          rect.bottom <= 0 ||
          rect.top >= viewportHeight
        ) {
          continue;
        }
        bottomClearance = Math.max(
          bottomClearance,
          Math.ceil(viewportHeight - rect.top + 12),
        );
      }
    }
    const pos = computeFootnotePopoverPosition({
      anchorRect,
      popoverWidth:
        popoverRect?.width || (selectionPopover.activeHighlightId ? 320 : 280),
      popoverHeight:
        popoverRect?.height || (selectionPopover.activeHighlightId ? 150 : 48),
      viewportWidth,
      viewportHeight,
      bottomClearance,
    });
    selectionPopoverMode = pos.mode;
    selectionPopoverPlacement = pos.placement;
    const rules = [`left: ${pos.left}px`, `max-width: ${pos.maxWidth}px`];
    if (pos.mode === 'docked') {
      rules.push(`right: ${pos.left}px`);
      rules.push(`bottom: ${pos.bottom ?? 84}px`);
    } else {
      rules.push(`top: ${pos.top ?? 12}px`);
    }
    selectionPopoverStyle = rules.join('; ');
  }

  function closeSelectionPopover(
    options: { clearSelection?: boolean; restoreFocus?: boolean } = {},
  ): void {
    const focusWasInside =
      typeof document !== 'undefined' &&
      Boolean(selectionPopoverEl?.contains(document.activeElement));
    if (selectionPopover) {
      selectionPopover = null;
      selectionPopoverStyle = '';
    }
    highlightNoteEditing = false;
    highlightNoteDraft = '';
    suppressNextSelectionInsideClick = false;
    if (
      options.clearSelection &&
      typeof window !== 'undefined' &&
      typeof window.getSelection === 'function'
    ) {
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // Ignore selection clearing errors in restricted DOM environments.
      }
    }
    if (options.restoreFocus && focusWasInside) {
      shortcutShell?.focusMainContent();
    }
  }

  function handleSelectionPopoverFocusOut(event: FocusEvent): void {
    if (!selectionPopover || !selectionPopoverEl) return;
    if (selectionPopover.activeHighlightId) return;
    const nextFocus = resolveClickTargetElement(event.relatedTarget);
    if (nextFocus && selectionPopoverEl.contains(nextFocus)) {
      return;
    }
    if (
      articleContentEl &&
      typeof window !== 'undefined' &&
      typeof window.getSelection === 'function' &&
      resolveReaderSelection(window.getSelection(), articleContentEl)
    ) {
      return;
    }
    closeSelectionPopover();
  }

  async function createHighlightFromSelection(): Promise<void> {
    const current = selectionPopover;
    if (isOfflineReader || isShowingTranslation || !current || highlightSaving)
      return;
    const requestedArticleId = article.id;
    if (current.articleId !== requestedArticleId) {
      closeSelectionPopover({ clearSelection: true, restoreFocus: true });
      return;
    }
    const quoteText = (current.quoteText || current.text).trim();
    if (!quoteText) return;

    const requestToken = ++highlightMutationSeq;
    highlightSaving = true;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedArticleId)}/highlights`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            quoteText,
            prefixText: current.prefixText,
            suffixText: current.suffixText,
            bodyOrigin: activeExportContentSource,
          }),
        },
      );
      if (response.status === 401) {
        markSessionExpired();
      }
      const data = (await response.json().catch(() => null)) as {
        highlight?: ArticleHighlight;
        error?: string;
      } | null;
      if (
        article.id !== requestedArticleId ||
        highlightMutationSeq !== requestToken
      ) {
        return;
      }
      if (!response.ok || !data?.highlight) {
        addToast(data?.error || 'Unable to save highlight', 'error');
        return;
      }
      clearSessionExpired();
      const created = data.highlight;
      articleHighlights = [...articleHighlights, created];
      highlightNoteDraft = created.note;
      highlightNoteEditing = true;
      selectionPopover = {
        ...current,
        activeHighlightId: created.id,
      };
      if (
        typeof window !== 'undefined' &&
        typeof window.getSelection === 'function'
      ) {
        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // Ignore selection clearing errors.
        }
      }
      addToast('Passage highlighted', 'success');
      await tick();
      if (
        article.id !== requestedArticleId ||
        highlightMutationSeq !== requestToken
      ) {
        return;
      }
      updateSelectionPopoverPosition();
      highlightNoteInputEl?.focus({ preventScroll: true });
    } catch {
      if (
        article.id === requestedArticleId &&
        highlightMutationSeq === requestToken
      ) {
        addToast('Unable to save highlight', 'error');
      }
    } finally {
      if (highlightMutationSeq === requestToken) {
        highlightSaving = false;
      }
    }
  }

  async function createHighlightFromFocusedParagraph(): Promise<void> {
    if (!isReaderMode || !articleContentEl) return;
    const focusedEl = getActiveFocusedParagraphElement();
    if (!focusedEl) return;
    if (isShowingTranslation) {
      addToast('Show the original to highlight', 'info');
      return;
    }
    if (isShowingArticleChanges) {
      // The diff view mixes removed words into the text, so it cannot anchor.
      addToast('Hide changes to highlight', 'info');
      return;
    }
    if (isOfflineReader) {
      addToast('Highlights are unavailable while offline', 'info');
      return;
    }
    if (highlightSaving) return;

    const anchor = extractBlockHighlightAnchor(articleContentEl, focusedEl);
    if (!anchor?.quoteText) return;
    const alreadySaved = articleHighlights.some(
      (highlight) =>
        highlight.quoteText === anchor.quoteText &&
        highlight.prefixText === anchor.prefixText &&
        highlight.suffixText === anchor.suffixText,
    );
    if (alreadySaved) {
      addToast('Passage already highlighted', 'info');
      return;
    }

    const requestedArticleId = article.id;
    const requestToken = ++highlightMutationSeq;
    highlightSaving = true;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedArticleId)}/highlights`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            quoteText: anchor.quoteText,
            prefixText: anchor.prefixText,
            suffixText: anchor.suffixText,
            bodyOrigin: activeExportContentSource,
          }),
        },
      );
      if (response.status === 401) {
        markSessionExpired();
      }
      const data = (await response.json().catch(() => null)) as {
        highlight?: ArticleHighlight;
        error?: string;
      } | null;
      if (
        article.id !== requestedArticleId ||
        highlightMutationSeq !== requestToken
      ) {
        return;
      }
      if (!response.ok || !data?.highlight) {
        addToast(data?.error || 'Unable to save highlight', 'error');
        return;
      }
      clearSessionExpired();
      articleHighlights = [...articleHighlights, data.highlight];
      addToast('Passage highlighted', 'success');
    } catch {
      if (
        article.id === requestedArticleId &&
        highlightMutationSeq === requestToken
      ) {
        addToast('Unable to save highlight', 'error');
      }
    } finally {
      if (highlightMutationSeq === requestToken) {
        highlightSaving = false;
      }
    }
  }

  async function saveHighlightNote(
    highlightId: string,
    noteText: string,
    closeAfter = true,
  ): Promise<boolean> {
    if (isOfflineReader || highlightSaving) return false;
    const requestedArticleId = article.id;
    const requestToken = ++highlightMutationSeq;
    highlightSaving = true;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedArticleId)}/highlights/${encodeURIComponent(highlightId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: noteText }),
        },
      );
      if (response.status === 401) {
        markSessionExpired();
      }
      const data = (await response.json().catch(() => null)) as {
        highlight?: ArticleHighlight;
        error?: string;
      } | null;
      if (
        article.id !== requestedArticleId ||
        highlightMutationSeq !== requestToken
      ) {
        return false;
      }
      if (!response.ok || !data?.highlight) {
        addToast(data?.error || 'Unable to save note', 'error');
        return false;
      }
      clearSessionExpired();
      const updated = data.highlight;
      articleHighlights = articleHighlights.map((item) =>
        item.id === updated.id ? updated : item,
      );
      addToast(updated.note ? 'Note saved' : 'Note cleared', 'success');
      if (closeAfter) {
        closeSelectionPopover({ restoreFocus: true });
      }
      return true;
    } catch {
      if (
        article.id === requestedArticleId &&
        highlightMutationSeq === requestToken
      ) {
        addToast('Unable to save note', 'error');
      }
      return false;
    } finally {
      if (highlightMutationSeq === requestToken) {
        highlightSaving = false;
      }
    }
  }

  async function saveUnanchoredNote(highlightId: string): Promise<void> {
    const ok = await saveHighlightNote(highlightId, unanchoredNoteDraft, false);
    if (ok) {
      editingUnanchoredId = null;
      unanchoredNoteDraft = '';
    }
  }

  async function deleteHighlightById(highlightId: string): Promise<void> {
    if (isOfflineReader || highlightSaving) return;
    const requestedArticleId = article.id;
    const requestToken = ++highlightMutationSeq;
    highlightSaving = true;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedArticleId)}/highlights/${encodeURIComponent(highlightId)}`,
        {
          method: 'DELETE',
        },
      );
      if (response.status === 401) {
        markSessionExpired();
      }
      const data = (await response.json().catch(() => null)) as {
        deleted?: boolean;
        error?: string;
      } | null;
      if (
        article.id !== requestedArticleId ||
        highlightMutationSeq !== requestToken
      ) {
        return;
      }
      if (!response.ok) {
        addToast(data?.error || 'Unable to delete highlight', 'error');
        return;
      }
      clearSessionExpired();
      articleHighlights = articleHighlights.filter(
        (item) => item.id !== highlightId,
      );
      if (editingUnanchoredId === highlightId) {
        editingUnanchoredId = null;
        unanchoredNoteDraft = '';
      }
      if (selectionPopover?.activeHighlightId === highlightId) {
        closeSelectionPopover({ restoreFocus: true });
      }
      addToast('Highlight deleted', 'success');
    } catch {
      if (
        article.id === requestedArticleId &&
        highlightMutationSeq === requestToken
      ) {
        addToast('Unable to delete highlight', 'error');
      }
    } finally {
      if (highlightMutationSeq === requestToken) {
        highlightSaving = false;
      }
    }
  }

  function openExistingHighlightPopover(
    highlight: ArticleHighlight,
    markEl: HTMLElement,
  ): void {
    const rect = markEl.getBoundingClientRect();
    const main = getMainScrollContainer();
    highlightNoteDraft = highlight.note;
    highlightNoteEditing = false;
    activeSteppedHighlightId = highlight.id;
    selectionPopover = {
      articleId: article.id,
      text: highlight.quoteText,
      quoteText: highlight.quoteText,
      prefixText: highlight.prefixText,
      suffixText: highlight.suffixText,
      anchorRect: {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      },
      startNode: markEl,
      canListen: false,
      openedScrollTop: main?.scrollTop ?? 0,
      activeHighlightId: highlight.id,
    };
    updateSelectionPopoverPosition();
    void tick().then(() => {
      if (!selectionPopover) return;
      updateSelectionPopoverPosition();
    });
  }

  function startEditingPopoverNote(): void {
    if (isOfflineReader || !activePopoverHighlight) return;
    highlightNoteDraft = activePopoverHighlight.note;
    highlightNoteEditing = true;
    void tick().then(() => {
      updateSelectionPopoverPosition();
      highlightNoteInputEl?.focus({ preventScroll: true });
    });
  }

  function handleHighlightNoteKeydown(event: KeyboardEvent): void {
    if (isOfflineReader) return;
    if (
      event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey) &&
      activePopoverHighlight
    ) {
      event.preventDefault();
      void saveHighlightNote(activePopoverHighlight.id, highlightNoteDraft);
    }
  }

  async function copySelectedQuote(): Promise<void> {
    const current = selectionPopover;
    if (!current) return;
    if (current.articleId !== article.id) {
      closeSelectionPopover({ clearSelection: true, restoreFocus: true });
      return;
    }
    const markdown = formatReaderQuoteMarkdown({
      text: current.text,
      title: displayArticleTitle,
      article,
      url: primaryExternalHref,
    });
    if (!markdown) {
      closeSelectionPopover({ restoreFocus: true });
      return;
    }
    const copied = await copyReaderCodeText(markdown);
    if (copied) {
      addToast('Quote copied to clipboard', 'success');
      closeSelectionPopover({ clearSelection: true, restoreFocus: true });
    } else {
      addToast('Unable to copy quote', 'error');
    }
  }

  async function copyFocusedParagraphQuote(): Promise<void> {
    if (!isReaderMode || !articleContentEl) return;
    const focusedEl = getActiveFocusedParagraphElement();
    if (!focusedEl) return;
    const anchor = extractBlockHighlightAnchor(articleContentEl, focusedEl);
    const quoteSource =
      anchor?.text || normalizeHighlightText(focusedEl.textContent ?? '');
    if (!quoteSource) return;
    const markdown = formatReaderQuoteMarkdown({
      text: quoteSource,
      title: displayArticleTitle,
      article,
      url: primaryExternalHref,
    });
    if (!markdown) return;
    const copied = await copyReaderCodeText(markdown);
    if (copied) {
      addToast('Quote copied to clipboard', 'success');
    } else {
      addToast('Unable to copy quote', 'error');
    }
  }

  function listenFromSelectedPassage(): void {
    const current = selectionPopover;
    if (!current || !isReaderMode || !articleContentEl) return;
    if (current.articleId !== article.id) {
      closeSelectionPopover({ clearSelection: true, restoreFocus: true });
      return;
    }
    if (!isSpeechSynthesisSupported()) {
      addToast('Text-to-speech is not available in this browser', 'info');
      closeSelectionPopover({ restoreFocus: true });
      return;
    }

    const blocks = extractReaderSpeechBlocks(articleContentEl, {
      title: article.title,
      titleElement: articleTitleEl,
      ...getSpeechChunkOptions(),
    });
    const blockIndex = current.startNode
      ? findSpeechBlockIndexForNode(blocks, current.startNode, {
          root: articleContentEl,
        })
      : -1;
    if (blocks.length === 0 || blockIndex < 0) {
      addToast('There is no readable text for this selection', 'info');
      closeSelectionPopover({ restoreFocus: true });
      return;
    }

    lastSpeechContentSignature = currentSpeechSignature();
    speechBlocks = blocks;
    speechCompletedNaturally = false;
    speechCompletedScrollTop = null;
    closeSelectionPopover({ clearSelection: true, restoreFocus: true });
    speakBlockAt(blockIndex, { forceScroll: false });
  }

  $effect(() => {
    const activeArticleId = article.id;
    const hasContent = Boolean(activeBodyContent || article.summary);
    const hasStaleArticle =
      selectionPopover !== null &&
      selectionPopover.articleId !== activeArticleId;
    if (
      !isReaderMode ||
      lightboxOpen ||
      readerMoreOpen ||
      readerSnoozeOpen ||
      Boolean(footnotePopover) ||
      !hasContent ||
      hasStaleArticle
    ) {
      closeSelectionPopover({ clearSelection: hasStaleArticle });
    }
  });

  $effect(() => {
    const panel = articleContentEl;
    const hasContent = Boolean(activeBodyContent || article.summary);
    if (
      !isReaderMode ||
      lightboxOpen ||
      readerMoreOpen ||
      readerSnoozeOpen ||
      Boolean(footnotePopover) ||
      !panel ||
      !hasContent ||
      typeof document === 'undefined' ||
      typeof window === 'undefined'
    ) {
      return;
    }

    const syncSelectionPopover = () => {
      if (typeof window.getSelection !== 'function') {
        closeSelectionPopover();
        return;
      }
      const selection = window.getSelection();
      const resolved = resolveReaderSelection(selection, panel);
      if (!resolved) {
        const isCollapsedOrEmpty =
          !selection || selection.isCollapsed || selection.rangeCount === 0;
        if (selectionPopover?.activeHighlightId && isCollapsedOrEmpty) {
          return;
        }
        if (
          selectionPopover &&
          isCollapsedOrEmpty &&
          selectionPopoverEl?.contains(document.activeElement)
        ) {
          return;
        }
        closeSelectionPopover();
        return;
      }

      let canListen = false;
      if (isSpeechSynthesisSupported() && !resolved.isInsideTtsIgnore) {
        const blocks = extractReaderSpeechBlocks(panel, {
          title: article.title,
          titleElement: articleTitleEl,
          ...getSpeechChunkOptions(),
        });
        canListen =
          findSpeechBlockIndexForNode(blocks, resolved.startNode, {
            root: panel,
          }) >= 0;
      }

      const main = getMainScrollContainer();
      const previous = selectionPopover;
      highlightNoteEditing = false;
      highlightNoteDraft = '';
      selectionPopover = {
        articleId: article.id,
        text: resolved.text,
        quoteText: resolved.quoteText,
        prefixText: resolved.prefixText,
        suffixText: resolved.suffixText,
        anchorRect: resolved.anchorRect,
        startNode: resolved.startNode,
        canListen,
        openedScrollTop: previous
          ? previous.openedScrollTop
          : (main?.scrollTop ?? 0),
        activeHighlightId: null,
      };
      if (selectionPointerDownInside) {
        suppressNextSelectionInsideClick = true;
      }
      updateSelectionPopoverPosition();
      void tick().then(() => {
        if (!selectionPopover) return;
        updateSelectionPopoverPosition();
      });
    };

    const onPanelPointerDown = () => {
      selectionPointerDownInside = true;
      suppressNextSelectionInsideClick = false;
    };

    const onDocumentPointerUp = () => {
      selectionPointerDownInside = false;
    };

    const onPanelHighlightClick = (event: MouseEvent) => {
      const target = resolveClickTargetElement(event.target);
      if (!target || target.closest('[data-audio-seek-seconds]')) return;
      const markEl = target.closest<HTMLElement>('mark[data-highlight-id]');
      if (!markEl || !panel.contains(markEl)) return;
      if (typeof window.getSelection === 'function') {
        const liveSelection = window.getSelection();
        if (
          liveSelection &&
          !liveSelection.isCollapsed &&
          String(liveSelection.toString?.() ?? '').trim()
        ) {
          return;
        }
      }
      const highlightId = markEl.getAttribute('data-highlight-id');
      if (!highlightId) return;
      const highlight = articleHighlights.find(
        (item) => item.id === highlightId,
      );
      if (!highlight) return;
      event.stopPropagation();
      openExistingHighlightPopover(highlight, markEl);
    };

    const onPanelHighlightKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = resolveClickTargetElement(event.target);
      if (!target || target.closest('[data-audio-seek-seconds]')) return;
      const markEl = target.closest<HTMLElement>('mark[data-highlight-id]');
      if (!markEl || !panel.contains(markEl)) return;
      const highlightId = markEl.getAttribute('data-highlight-id');
      if (!highlightId) return;
      const highlight = articleHighlights.find(
        (item) => item.id === highlightId,
      );
      if (!highlight) return;
      event.preventDefault();
      openExistingHighlightPopover(highlight, markEl);
    };

    const onPanelTimestampActivate = (event: MouseEvent | KeyboardEvent) => {
      if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
      const link = resolveClickTargetElement(event.target)?.closest(
        '[data-audio-seek-seconds]',
      );
      if (!link || !panel.contains(link)) return;
      event.preventDefault();
      handleAudioSeekTo(Number(link.getAttribute('data-audio-seek-seconds')));
    };

    panel.addEventListener('pointerdown', onPanelPointerDown);
    panel.addEventListener('mousedown', onPanelPointerDown);
    panel.addEventListener('click', onPanelHighlightClick);
    panel.addEventListener('click', onPanelTimestampActivate);
    panel.addEventListener('keydown', onPanelTimestampActivate);
    panel.addEventListener('keydown', onPanelHighlightKeydown);
    document.addEventListener('pointerup', onDocumentPointerUp);
    document.addEventListener('mouseup', onDocumentPointerUp);
    document.addEventListener('selectionchange', syncSelectionPopover);

    return () => {
      selectionPointerDownInside = false;
      suppressNextSelectionInsideClick = false;
      panel.removeEventListener('pointerdown', onPanelPointerDown);
      panel.removeEventListener('mousedown', onPanelPointerDown);
      panel.removeEventListener('click', onPanelHighlightClick);
      panel.removeEventListener('click', onPanelTimestampActivate);
      panel.removeEventListener('keydown', onPanelTimestampActivate);
      panel.removeEventListener('keydown', onPanelHighlightKeydown);
      document.removeEventListener('pointerup', onDocumentPointerUp);
      document.removeEventListener('mouseup', onDocumentPointerUp);
      document.removeEventListener('selectionchange', syncSelectionPopover);
    };
  });

  $effect(() => {
    const panel = articleContentEl;
    const _rendered = renderedArticleContent;
    const _summary = !activeBodyContent ? (article.summary ?? '') : '';
    const highlightsSnapshot = articleHighlights;
    const shouldLinkifyTimestamps =
      isAudioEnclosure && !isShowingArticleChanges;
    const maxDurationSeconds = enclosureDurationSeconds;
    void _rendered;
    void _summary;
    if (!isReaderMode || !panel || isShowingTranslation) {
      unanchoredHighlightIds = [];
      highlightDocumentOrderIds = highlightsSnapshot.map((item) => item.id);
      return;
    }
    clearAudioTimestampLinks(panel);
    clearDomKeywordSpotlights(panel);
    const applied = applyArticleHighlights(panel, highlightsSnapshot);
    unanchoredHighlightIds = applied.unanchoredIds;
    highlightDocumentOrderIds = applied.documentOrderIds;
    if (shouldLinkifyTimestamps) {
      linkifyAudioTimestamps(panel, { maxDurationSeconds });
    }
  });

  $effect(() => {
    const _panel = articleContentEl;
    const _reader = isReaderMode;
    const _rendered = renderedArticleContent;
    const _summary = renderedSummaryFallback;
    const _translated = isShowingTranslation;
    const _diff = isShowingArticleChanges;
    void _panel;
    void _reader;
    void _rendered;
    void _summary;
    void _translated;
    void _diff;
    untrack(() => clearFocusedParagraph());
  });

  $effect(() => {
    const active = selectionPopover;
    if (!active || typeof document === 'undefined') return;

    const onDocumentClick = (event: MouseEvent) => {
      if (!selectionPopover) return;
      const target = resolveClickTargetElement(event.target);
      if (!target || !target.isConnected) return;
      if (selectionPopoverEl?.contains(target)) return;
      if (
        suppressNextSelectionInsideClick &&
        articleContentEl?.contains(target)
      ) {
        suppressNextSelectionInsideClick = false;
        return;
      }
      closeSelectionPopover();
    };

    const onDocumentKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        // Only pull focus in from the reading area, never from other controls or modals.
        const active = document.activeElement;
        if (
          selectionPopoverEl &&
          (!active ||
            active === document.body ||
            active === getMainScrollContainer() ||
            articleContentEl?.contains(active))
        ) {
          const firstButton =
            selectionPopoverEl.querySelector<HTMLButtonElement>(
              'button:not(:disabled)',
            );
          if (firstButton) {
            event.preventDefault();
            firstButton.focus({ preventScroll: true });
          }
        }
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closeSelectionPopover({ clearSelection: true, restoreFocus: true });
    };

    const onWindowResize = () => {
      updateSelectionPopoverPosition();
    };

    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);
    window.addEventListener('resize', onWindowResize);
    return () => {
      document.removeEventListener('click', onDocumentClick);
      document.removeEventListener('keydown', onDocumentKeydown);
      window.removeEventListener('resize', onWindowResize);
    };
  });

  async function jumpToReaderOutline(): Promise<void> {
    const originHeadingId = activeHeadingId;
    closeReaderMore({ focusSummary: false });
    const main = getMainScrollContainer();
    const wasOutlineClosed = !outlineOpen;
    if (main) {
      const mainRect = main.getBoundingClientRect();
      const navRect = outlineNavEl?.getBoundingClientRect();
      const proseOffset = getProseOffsetInMain(main);
      const isPastOutline = Boolean(
        (navRect && navRect.bottom <= mainRect.top) ||
        (proseOffset !== null && main.scrollTop >= proseOffset - 24),
      );
      if (isPastOutline) {
        if (!anchorReturn) {
          anchorReturn = captureReaderReturnSpot(
            main,
            'reader-outline-list',
            null,
            { openedOutline: wasOutlineClosed },
          );
        } else {
          anchorReturn = {
            ...anchorReturn,
            targetId: 'reader-outline-list',
            openedOutline: anchorReturn.openedOutline || wasOutlineClosed,
            landingScrollTop: null,
            resumedProgress: false,
          };
        }
      }
    }
    if (!outlineOpen) {
      outlineOpen = true;
      await tick();
    }
    const outlineListEl = document.getElementById('reader-outline-list');
    if (!outlineListEl) return;
    const targetEl = outlineListEl.closest('nav') ?? outlineListEl;
    scrollReaderElementIntoMain(targetEl, {
      fallbackBlock: 'start',
      fallbackTarget: outlineListEl,
      clampToMax: 'when-positive',
      getTopOffset: () => 16,
      beforeContainerScroll: (scrollMain, nextTop, max, behavior) => {
        if (anchorReturn) {
          anchorReturn = {
            ...anchorReturn,
            landingScrollTop: resolveLandingScrollTop(nextTop, max),
            resumedProgress: false,
          };
        }
        beginProgrammaticScroll(behavior, nextTop, scrollMain);
      },
      beforeFallbackScroll: (behavior) => {
        beginProgrammaticScroll(behavior, null, null);
      },
    });
    focusReaderOutlineLink(originHeadingId);
  }

  function toggleLinksPanel(): void {
    if (!hasArticleLinks) return;
    linksPanelOpen = !linksPanelOpen;
  }

  async function jumpToReaderLinks(): Promise<void> {
    if (!hasArticleLinks) return;
    closeReaderMore({ focusSummary: false });
    if (!linksPanelOpen) {
      linksPanelOpen = true;
      await tick();
    }
    const targetEl = linksNavEl ?? document.getElementById('reader-links-list');
    if (!targetEl) return;
    scrollReaderElementIntoMain(targetEl, {
      fallbackBlock: 'start',
      clampToMax: 'when-positive',
      getTopOffset: () => 16,
      beforeContainerScroll: (scrollMain, nextTop, _max, behavior) => {
        beginProgrammaticScroll(behavior, nextTop, scrollMain);
      },
      beforeFallbackScroll: (behavior) => {
        beginProgrammaticScroll(behavior, null, null);
      },
    });
    readerLinksButton?.focus({ preventScroll: true });
  }

  async function saveReaderLink(
    link: ExtractedArticleLink,
    button: HTMLElement,
  ): Promise<void> {
    const key = link.normalizedUrl;
    const currentState = linkSaveStates[key];
    if (
      currentState?.kind === 'saving' ||
      currentState?.kind === 'saved' ||
      currentState?.kind === 'duplicate'
    ) {
      return;
    }

    const requestArticleId = article.id;
    const browserOffline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOfflineReader || browserOffline) {
      linkSaveStates = {
        ...linkSaveStates,
        [key]: {
          kind: 'error',
          message: 'Saving a web page requires an internet connection.',
        },
      };
      return;
    }

    linkSaveStates = {
      ...linkSaveStates,
      [key]: { kind: 'saving' },
    };

    try {
      const response = await fetchWithCsrf('/api/articles/save-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: link.url }),
      });
      const payload = (await response.json().catch(() => null)) as {
        article?: OfflineArticle;
        alreadyExisted?: boolean;
        serverRevision?: number;
        error?: string;
      } | null;

      if (response.status === 401) {
        markSessionExpired();
        if (!isReaderDestroyed && article.id === requestArticleId) {
          linkSaveStates = {
            ...linkSaveStates,
            [key]: {
              kind: 'error',
              message: 'Session expired — sign in again to save pages.',
            },
          };
        }
        return;
      }

      if (response.ok) {
        clearSessionExpired();
      }

      if (!response.ok || !payload?.article) {
        if (!isReaderDestroyed && article.id === requestArticleId) {
          linkSaveStates = {
            ...linkSaveStates,
            [key]: {
              kind: 'error',
              message: payload?.error || 'Could not save this page.',
            },
          };
        }
        return;
      }

      const savedArticle = payload.article;
      const scope = shellFeedState?.getUserId() || offlineScope();
      recordSettledOnlineSave(
        scope,
        savedArticle.id,
        typeof payload.serverRevision === 'number'
          ? payload.serverRevision
          : undefined,
      );
      await cacheArticles(scope, [
        {
          ...savedArticle,
          saved: true,
          saved_at:
            typeof savedArticle.saved_at === 'number'
              ? savedArticle.saved_at
              : Date.now(),
        },
      ]).catch(() => undefined);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(OFFLINE_ARTICLES_CHANGED_EVENT));
      }

      if (!isReaderDestroyed) {
        if (savedArticle.id === article.id) saved = true;
        invalidateReaderCounts();
      }

      if (!isReaderDestroyed && article.id === requestArticleId) {
        const hadFocus = document.activeElement === button;
        const row = button.closest('li');
        linkSaveStates = {
          ...linkSaveStates,
          [key]: {
            kind: payload.alreadyExisted ? 'duplicate' : 'saved',
            articleId: savedArticle.id,
            articleTitle: savedArticle.title,
          },
        };
        if (hadFocus) {
          await tick();
          row
            ?.querySelector<HTMLElement>('[data-reader-link-open-saved]')
            ?.focus({ preventScroll: true });
        }
      }
    } catch {
      if (!isReaderDestroyed && article.id === requestArticleId) {
        linkSaveStates = {
          ...linkSaveStates,
          [key]: {
            kind: 'error',
            message: 'Network error while saving this page.',
          },
        };
      }
    }
  }

  function handleOutlineLinkClick(event: MouseEvent, headingId: string): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    scrollToReaderAnchor(headingId, {
      fromOutline: true,
      triggerEl:
        event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
    });
  }

  $effect(() => {
    const content = articleContentEl;
    const rendered = renderedArticleContent;
    const summaryFallback = !activeBodyContent ? article.summary : null;
    const title = article.title;
    const articleUrl = primaryExternalHref || article.url;
    const archiveUrl = effectiveArchiveUrl;
    const readerActive = isReaderMode;
    void rendered;
    void summaryFallback;

    if (!readerActive || !content) {
      cachedHeadingElements = [];
      outlineHeadings = [];
      activeHeadingId = '';
      articleLinks = [];
      return;
    }

    const extracted = extractArticleHeadings(content);
    const headings = filterReaderOutlineHeadings(content, extracted, title);
    const resolvedHeadings = resolveHeadingElements(content, headings);
    cachedHeadingElements = resolvedHeadings;
    outlineHeadings = headings;
    syncActiveHeading(null, resolvedHeadings);
    articleLinks = extractArticleLinks(content, {
      articleUrl,
      alternateSameDocUrl: archiveUrl,
    });

    return () => {
      cachedHeadingElements = [];
    };
  });

  function scrollSearchMatchIntoView(targetEl: HTMLElement): boolean {
    if (typeof document === 'undefined') return false;
    openClosedDetailsAncestors(targetEl, readerArticleEl);
    const behavior = getReaderScrollBehavior();
    return scrollReaderElementIntoMain(targetEl, {
      behavior,
      fallbackBlock: 'center',
      clampToMax: 'when-positive',
      getTopOffset: (mainRect) => {
        const barHeight = getElementMeasuredHeight(searchMatchBarEl);
        const minOffset = Math.max(72, barHeight + 24);
        return Math.max(
          minOffset,
          Math.min(160, Math.round(mainRect.height * 0.25)),
        );
      },
      beforeContainerScroll: (scrollMain, nextTop, _max, resolvedBehavior) => {
        beginProgrammaticScroll(resolvedBehavior, nextTop, scrollMain);
      },
    });
  }

  function stepSearchMatch(delta: 1 | -1): void {
    if (!isReaderMode || searchHighlightMatches.length === 0) return;
    const count = searchHighlightMatches.length;
    const nextIndex =
      (((activeSearchMatchIndex + delta) % count) + count) % count;
    activeSearchMatchIndex = nextIndex;
    const targetEl = setActiveDomSearchHighlight(
      searchHighlightMatches,
      nextIndex,
    );
    if (targetEl) {
      scrollSearchMatchIntoView(targetEl);
    }
  }

  function stepReaderHeading(delta: 1 | -1): boolean {
    if (!isReaderMode || outlineHeadings.length === 0) return false;
    const targetHeadingId = resolveHeadingStepTargetId({
      headings: outlineHeadings,
      direction: delta,
      activeHeadingId,
      lockedHeadingId: lockedOutlineHeadingId,
      cachedHeadings: cachedHeadingElements,
      mainEl: getMainScrollContainer(),
    });
    if (!targetHeadingId) return false;
    return scrollToReaderAnchor(targetHeadingId, {
      fromOutline: true,
      recordReturn: true,
    });
  }

  function scrollHighlightMarkIntoView(targetEl: HTMLElement): boolean {
    if (typeof document === 'undefined') return false;
    openClosedDetailsAncestors(targetEl, readerArticleEl);
    const behavior = getReaderScrollBehavior();
    return scrollReaderElementIntoMain(targetEl, {
      behavior,
      fallbackBlock: 'center',
      clampToMax: 'when-positive',
      getTopOffset: (mainRect) =>
        Math.max(72, Math.min(160, Math.round(mainRect.height * 0.25))),
      beforeContainerScroll: (scrollMain, nextTop, _max, resolvedBehavior) => {
        beginProgrammaticScroll(resolvedBehavior, nextTop, scrollMain);
      },
    });
  }

  function stepReaderHighlight(delta: 1 | -1): boolean {
    if (!isReaderMode || !articleContentEl || isShowingTranslation) {
      return false;
    }
    const firstMarkById: Record<string, HTMLElement> = Object.create(
      null,
    ) as Record<string, HTMLElement>;
    let markCount = 0;
    for (const markEl of Array.from(
      articleContentEl.querySelectorAll<HTMLElement>('mark[data-highlight-id]'),
    )) {
      const highlightId = markEl.getAttribute('data-highlight-id');
      if (highlightId && !firstMarkById[highlightId]) {
        firstMarkById[highlightId] = markEl;
        markCount += 1;
      }
    }
    if (markCount === 0) return false;

    let currentId: string | null =
      activeSteppedHighlightId && firstMarkById[activeSteppedHighlightId]
        ? activeSteppedHighlightId
        : null;

    if (!currentId && typeof document !== 'undefined') {
      const activeEl = resolveClickTargetElement(document.activeElement);
      const focusedMark = activeEl?.closest<HTMLElement>(
        'mark[data-highlight-id]',
      );
      if (focusedMark && articleContentEl.contains(focusedMark)) {
        const focusedId = focusedMark.getAttribute('data-highlight-id');
        if (focusedId && firstMarkById[focusedId]) {
          currentId = focusedId;
        }
      }
    }

    const mainRect = getMainScrollContainer()?.getBoundingClientRect();
    const mainTop = mainRect?.top ?? 0;

    // A highlight scrolled out of view is no longer the current position. A
    // smooth step still in flight has not brought its target into view yet.
    if (currentId && mainRect && !programmaticScroll) {
      const rect = firstMarkById[currentId]!.getBoundingClientRect();
      if (
        hasUsableElementRect(rect) &&
        (rect.bottom <= mainRect.top || rect.top >= mainRect.bottom)
      ) {
        currentId = null;
      }
    }

    const positions: SteppedTargetPosition[] = [];
    if (!currentId) {
      for (const [id, markEl] of Object.entries(firstMarkById)) {
        const rect = markEl.getBoundingClientRect();
        if (hasUsableElementRect(rect)) {
          positions.push({ id, top: rect.top });
        }
      }
    }

    const targetId = resolveHighlightStepTargetId({
      documentOrderIds: highlightDocumentOrderIds,
      unanchoredIds: unanchoredHighlightIds,
      direction: delta,
      activeHighlightId: currentId,
      positions: positions.length > 0 ? positions : null,
      referenceTop: mainTop + 96,
    });
    if (!targetId) return false;

    const targetMark = firstMarkById[targetId];
    if (!targetMark) return false;

    if (selectionPopover) {
      selectionPopover = null;
      highlightNoteEditing = false;
    }
    activeSteppedHighlightId = targetId;
    scrollHighlightMarkIntoView(targetMark);
    targetMark.focus({ preventScroll: true });
    return true;
  }

  function clearSearchHighlights(): void {
    const focusWasInsideBar =
      typeof document !== 'undefined' &&
      Boolean(
        document.activeElement &&
        searchMatchBarEl?.contains(document.activeElement),
      );
    searchHighlightsDismissedForId = activeArticleId || article.id;
    if (focusWasInsideBar) {
      shortcutShell?.focusMainContent();
    }
  }

  $effect(() => {
    const terms = readerHighlightTerms;
    const readerActive = isReaderMode;
    const dismissed = searchHighlightsDismissed;
    const titleEl = articleTitleEl;
    const authorEl = readerAuthorEl;
    const contentEl = articleContentEl;
    const rendered = renderedArticleContent;
    const summaryFallback = !activeBodyContent ? article.summary : null;
    const hasBodyOrSummary = Boolean(activeBodyContent || summaryFallback);
    void rendered;
    void summaryFallback;

    if (!readerActive || terms.length === 0 || dismissed) {
      searchHighlightMatches = [];
      activeSearchMatchIndex = 0;
      return;
    }

    const cleanups: Array<() => void> = [];
    const collectedMatches: HTMLElement[] = [];
    if (titleEl) {
      clearDomKeywordSpotlights(titleEl);
      const result = applyDomSearchHighlightsWithMatches(titleEl, terms);
      cleanups.push(result.cleanup);
      collectedMatches.push(...result.matches);
    }
    if (authorEl) {
      clearDomKeywordSpotlights(authorEl);
      const result = applyDomSearchHighlightsWithMatches(authorEl, terms);
      cleanups.push(result.cleanup);
      collectedMatches.push(...result.matches);
    }
    if (contentEl && hasBodyOrSummary) {
      clearDomKeywordSpotlights(contentEl);
      const result = applyDomSearchHighlightsWithMatches(contentEl, terms);
      cleanups.push(result.cleanup);
      collectedMatches.push(...result.matches);
    }

    const nextIndex =
      collectedMatches.length > 0
        ? Math.max(
            0,
            Math.min(
              untrack(() => activeSearchMatchIndex),
              collectedMatches.length - 1,
            ),
          )
        : 0;
    activeSearchMatchIndex = nextIndex;
    searchHighlightMatches = collectedMatches;
    setActiveDomSearchHighlight(collectedMatches, nextIndex);

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
      searchHighlightMatches = [];
    };
  });

  $effect(() => {
    const terms = keywordSpotlightTerms;
    const readerActive = isReaderMode;
    const titleEl = articleTitleEl;
    const authorEl = readerAuthorEl;
    const contentEl = articleContentEl;
    const rendered = renderedArticleContent;
    const summaryFallback = !activeBodyContent ? article.summary : null;
    const hasBodyOrSummary = Boolean(activeBodyContent || summaryFallback);
    const _highlights = articleHighlights;
    const _searchTerms = readerHighlightTerms;
    const _searchDismissed = searchHighlightsDismissed;
    const _translation = isShowingTranslation;
    const diffView = isShowingArticleChanges;
    // The saved-highlight effect clears spotlights when these change.
    const _audio = isAudioEnclosure;
    const _duration = enclosureDurationSeconds;
    void rendered;
    void summaryFallback;
    void _highlights;
    void _searchTerms;
    void _searchDismissed;
    void _translation;
    void _audio;
    void _duration;

    if (!readerActive || terms.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];
    if (titleEl) {
      cleanups.push(applyDomKeywordSpotlights(titleEl, terms));
    }
    if (authorEl) {
      cleanups.push(applyDomKeywordSpotlights(authorEl, terms));
    }
    if (contentEl && hasBodyOrSummary && !diffView) {
      cleanups.push(applyDomKeywordSpotlights(contentEl, terms));
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  });

  $effect(() => {
    const container = readerArticleEl;
    if (!container) return;

    const onReaderClick = (event: MouseEvent) => {
      const target = getUnmodifiedPrimaryClickTarget(event);
      const anchor = target?.closest<HTMLAnchorElement>('a[href]');
      if (anchor) {
        if (anchor.closest('[aria-label="Table of contents"]')) return;

        if (anchor.getAttribute('data-image-link') === 'true') {
          const image = anchor.querySelector('img');
          const index = findArticleImageIndex(
            articleImages,
            image,
            anchor.getAttribute('href'),
          );
          if (index >= 0) {
            event.preventDefault();
            syncInlineImageFallback(index, image, false);
            syncMediaPictureSource(index, image, anchor);
            openLightbox(index, anchor);
            return;
          }
        }

        const fragment = extractReaderLinkFragment(anchor, {
          baseUrl: article.url,
          archiveUrl: article.archive_url,
        });
        if (fragment === null) return;

        event.preventDefault();
        if (!fragment) return;

        if (footnotePopover?.triggerEl === anchor) {
          event.stopPropagation();
          closeFootnotePopover({ restoreFocus: true });
          return;
        }

        const footnotePreview = resolveFootnotePreview(
          container,
          anchor,
          fragment,
        );
        if (footnotePreview) {
          event.stopPropagation();
          openFootnotePopover(footnotePreview, anchor);
          return;
        }

        if (footnotePopover) {
          closeFootnotePopover({ restoreFocus: false });
        }

        scrollToReaderAnchor(fragment, {
          recordReturn: true,
          triggerEl: anchor,
        });
        return;
      }

      if (
        !isReaderMode ||
        speechState === 'idle' ||
        speechBlocks.length === 0 ||
        !target ||
        hasNonCollapsedTextSelection()
      ) {
        return;
      }
      const clickedIndex = findClickedSpeechBlockIndex(speechBlocks, target, {
        root: container,
      });
      if (clickedIndex >= 0) {
        speakBlockAt(clickedIndex, { forceScroll: false });
      }
    };

    container.addEventListener('click', onReaderClick);
    return () => {
      container.removeEventListener('click', onReaderClick);
    };
  });

  let lightboxSwipeStartX: number | null = null;
  let lightboxSwipeStartY: number | null = null;
  let lightboxSwipePointerId: number | null = null;
  let lightboxSwipeMoved = false;
  let lightboxActivePointerIds: number[] = [];
  let lightboxMultiPointerLocked = false;
  let lightboxSuppressClickUntil = 0;
  const LIGHTBOX_SWIPE_THRESHOLD = 48;
  const LIGHTBOX_SWIPE_MAX_VERTICAL_DRIFT = 96;
  const LIGHTBOX_KEEP_OPEN_SELECTOR =
    'img, button, a, [role="status"], [data-lightbox-keep-open]';

  function resetLightboxSwipeState(clearPointers = false) {
    lightboxSwipeStartX = null;
    lightboxSwipeStartY = null;
    lightboxSwipePointerId = null;
    lightboxSwipeMoved = false;
    if (clearPointers) {
      lightboxActivePointerIds = [];
      lightboxMultiPointerLocked = false;
    }
  }

  function finishLightboxSwipeGesture(endX: number, endY: number) {
    if (lightboxSwipeStartX === null || lightboxSwipeStartY === null) {
      resetLightboxSwipeState();
      return;
    }
    const dx = endX - lightboxSwipeStartX;
    const dy = endY - lightboxSwipeStartY;
    const wasDrag = lightboxSwipeMoved || Math.hypot(dx, dy) > 10;
    resetLightboxSwipeState();

    if (wasDrag) {
      lightboxSuppressClickUntil = Date.now() + 400;
    }

    if (
      typeof window !== 'undefined' &&
      (window.visualViewport?.scale ?? 1) > 1.02
    ) {
      return;
    }

    if (
      articleImages.length > 1 &&
      Math.abs(dx) >= LIGHTBOX_SWIPE_THRESHOLD &&
      Math.abs(dy) <= LIGHTBOX_SWIPE_MAX_VERTICAL_DRIFT &&
      Math.abs(dx) > Math.abs(dy) * 1.2
    ) {
      goToLightboxImage(dx < 0 ? 1 : -1);
    }
  }

  function removeLightboxActivePointer(pointerId: number) {
    lightboxActivePointerIds = lightboxActivePointerIds.filter(
      (id) => id !== pointerId,
    );
    if (lightboxActivePointerIds.length === 0) {
      lightboxMultiPointerLocked = false;
    }
  }

  function handleLightboxPointerDown(event: PointerEvent) {
    if (event.pointerType !== 'mouse') {
      if (!lightboxActivePointerIds.includes(event.pointerId)) {
        lightboxActivePointerIds.push(event.pointerId);
      }
    }
    if (!event.isPrimary || lightboxActivePointerIds.length > 1) {
      if (
        lightboxSwipeMoved ||
        lightboxSwipePointerId !== null ||
        lightboxActivePointerIds.length > 1
      ) {
        lightboxSuppressClickUntil = Date.now() + 400;
      }
      lightboxMultiPointerLocked = true;
      resetLightboxSwipeState();
      return;
    }
    if (
      lightboxMultiPointerLocked ||
      (event.pointerType === 'mouse' && event.button !== 0) ||
      (event.target instanceof Element && Boolean(event.target.closest('a')))
    ) {
      return;
    }
    lightboxSwipeStartX = event.clientX;
    lightboxSwipeStartY = event.clientY;
    lightboxSwipePointerId = event.pointerId;
    lightboxSwipeMoved = false;
  }

  function handleLightboxPointerMove(event: PointerEvent) {
    if (!event.isPrimary || lightboxMultiPointerLocked) {
      if (!event.isPrimary && lightboxSwipePointerId !== null) {
        lightboxMultiPointerLocked = true;
        lightboxSuppressClickUntil = Date.now() + 400;
        resetLightboxSwipeState();
      }
      return;
    }
    if (
      event.pointerId !== lightboxSwipePointerId ||
      lightboxSwipeStartX === null ||
      lightboxSwipeStartY === null
    ) {
      return;
    }
    const dx = event.clientX - lightboxSwipeStartX;
    const dy = event.clientY - lightboxSwipeStartY;
    if (Math.hypot(dx, dy) > 10) {
      lightboxSwipeMoved = true;
    }
  }

  function handleLightboxPointerUp(event: PointerEvent) {
    const trackedPointerId = lightboxSwipePointerId;
    const locked = lightboxMultiPointerLocked;
    removeLightboxActivePointer(event.pointerId);
    if (locked || event.pointerId !== trackedPointerId) return;
    finishLightboxSwipeGesture(event.clientX, event.clientY);
  }

  function handleLightboxPointerCancel(event: PointerEvent) {
    if (lightboxSwipeMoved) {
      lightboxSuppressClickUntil = Date.now() + 400;
    }
    removeLightboxActivePointer(event.pointerId);
    resetLightboxSwipeState();
  }

  $effect(() => {
    if (!lightboxBackdropEl) return;

    const onClick = (event: MouseEvent) => {
      if (Date.now() < lightboxSuppressClickUntil) {
        lightboxSuppressClickUntil = 0;
        return;
      }
      const target =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      if (target && !target.closest(LIGHTBOX_KEEP_OPEN_SELECTOR)) {
        closeLightbox();
      }
    };

    lightboxBackdropEl.addEventListener('click', onClick);

    return () => {
      lightboxBackdropEl?.removeEventListener('click', onClick);
    };
  });

  $effect(() => {
    if (!lightboxOpen || !lightboxBackdropEl) return;
    void lightboxIndex;
    const activeThumb = lightboxBackdropEl.querySelector<HTMLElement>(
      '[data-lightbox-keep-open] button[aria-pressed="true"]',
    );
    activeThumb?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });

  function shouldShowHero(): boolean {
    return showHero && (!typography.hideImages || heroImageRevealed);
  }

  function revealHeroImage(): void {
    heroImageRevealed = true;
    void tick().then(() => {
      heroTriggerEl?.focus({ preventScroll: true });
    });
  }

  function openLightbox(index: number, trigger: HTMLElement) {
    if (!articleImages.length) return;
    resetLightboxSwipeState(true);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      failedLightboxPrimary = {};
    }
    lightboxSuppressClickUntil = 0;
    lightboxIndex = Math.max(0, Math.min(index, articleImages.length - 1));
    lightboxPreviouslyFocused = trigger;
    lightboxOpen = true;
  }

  function closeLightbox() {
    resetLightboxSwipeState(true);
    lightboxSuppressClickUntil = 0;
    lightboxOpen = false;
  }

  function goToLightboxImage(delta: number) {
    if (!articleImages.length) return;
    lightboxIndex =
      (lightboxIndex + delta + articleImages.length) % articleImages.length;
  }

  function handleLightboxKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !lightboxOpen) return;

    if (
      !handleFocusTrapKeydown(event, {
        container: lightboxBackdropEl,
        onEscape: closeLightbox,
        wrapContainerBackward: true,
        wrapContainerForward: false,
      })
    ) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goToLightboxImage(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goToLightboxImage(1);
      }
    }
  }

  function handleSourceTablistKeydown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }

    const tablist = event.currentTarget;
    if (!(tablist instanceof HTMLElement)) {
      return;
    }

    const tabs = Array.from(
      tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    if (tabs.length === 0) {
      return;
    }

    const targetEl = event.target instanceof Node ? event.target : null;
    const currentIndex = tabs.findIndex(
      (tab) =>
        tab === document.activeElement ||
        (targetEl !== null && (tab === targetEl || tab.contains(targetEl))),
    );
    if (currentIndex === -1) {
      return;
    }

    let nextIndex = currentIndex;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    }

    event.preventDefault();
    tabs[nextIndex]?.focus();
  }

  function advanceToNextReaderArticle(): void {
    if (nextId) {
      readerNavigationSeq += 1;
      shortcutShell?.focusMainContent();
      void navigateToReaderNeighbor(nextId).then(() => {
        shortcutShell?.focusMainContent();
      });
      return;
    }
    if (canLoadMoreNext) {
      readerNavigationSeq += 1;
      shortcutShell?.focusMainContent();
      void handleLoadMoreNext();
      return;
    }
    shortcutShell?.focusMainContent();
  }

  function handleReaderShortcut(event: ShortcutKeyEvent): boolean {
    const speechAction = resolveReaderSpeechShortcut(event, {
      isReaderMode,
      lightboxOpen,
      speechState,
      singleKeyShortcutsEnabled: getSingleKeyShortcutsEnabled(),
    });
    if (speechAction) {
      event.preventDefault();
      if (speechAction === 'toggle') toggleSpeech();
      else if (speechAction === 'stop') stopSpeech();
      else if (speechAction === 'rate-down')
        adjustSpeechRate(-SPEECH_RATE_STEP);
      else if (speechAction === 'rate-up') adjustSpeechRate(SPEECH_RATE_STEP);
      else if (speechAction === 'skip-prev') skipSpeechBlock(-1);
      else if (speechAction === 'skip-next') skipSpeechBlock(1);
      return true;
    }

    const keyCode = (event as { code?: string }).code;
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key.toLowerCase() === 'j' ||
        event.key.toLowerCase() === 'k' ||
        keyCode === 'KeyJ' ||
        keyCode === 'KeyK')
    ) {
      if (
        !isReaderMode ||
        lightboxOpen ||
        !canTriggerSingleKeyShortcut(
          { ...event, altKey: false },
          { allowRepeat: true },
        )
      ) {
        return false;
      }
      const delta =
        event.key.toLowerCase() === 'j' || keyCode === 'KeyJ' ? 1 : -1;
      if (stepFocusedParagraph(delta, { activateIfUnfocused: true })) {
        event.preventDefault();
        return true;
      }
      return false;
    }

    if (
      (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (
        !isReaderMode ||
        lightboxOpen ||
        !typography.paragraphFocus ||
        selectionPopover ||
        footnotePopover ||
        !canTriggerSingleKeyShortcut(event, { allowRepeat: true })
      ) {
        return false;
      }
      if (
        isInteractiveTarget(event.target) ||
        (typeof document !== 'undefined' &&
          isInteractiveTarget(document.activeElement))
      ) {
        return false;
      }
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      if (stepFocusedParagraph(delta, { activateIfUnfocused: true })) {
        event.preventDefault();
        return true;
      }
      return false;
    }

    const stepAction = resolveReaderStepShortcut(event, {
      isReaderMode,
      lightboxOpen,
      isShowingTranslation,
      singleKeyShortcutsEnabled: getSingleKeyShortcutsEnabled(),
    });
    if (stepAction) {
      const stepped =
        stepAction === 'heading-prev'
          ? stepReaderHeading(-1)
          : stepAction === 'heading-next'
            ? stepReaderHeading(1)
            : stepAction === 'highlight-next'
              ? stepReaderHighlight(1)
              : stepReaderHighlight(-1);
      if (stepped) {
        event.preventDefault();
        return true;
      }
      return false;
    }

    if (!canTriggerSingleKeyShortcut(event)) return false;

    if (
      shouldToggleReaderOutline(event as KeyboardEvent, {
        singleKeyShortcutsEnabled: getSingleKeyShortcutsEnabled(),
        lightboxOpen,
        isReaderMode,
        headingCount: outlineHeadings.length,
      })
    ) {
      event.preventDefault();
      const activeEl =
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        document.activeElement !== document.documentElement
          ? document.activeElement
          : null;
      void toggleOutline(activeEl, { fromShortcut: true });
      return true;
    }

    if (
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'g'
    ) {
      if (!canManualSummarize || lightboxOpen) return false;
      event.preventDefault();
      void summarizeArticle({
        force: Boolean(visibleAiSummary) || bodyUpgradedClientSide,
      });
      return true;
    }

    if (
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'q'
    ) {
      if (!canManualTranslate || lightboxOpen) return false;
      event.preventDefault();
      void toggleTranslation();
      return true;
    }

    if (event.key === 'F') {
      if (!parentFeedHref) return false;
      event.preventDefault();
      void goto(parentFeedHref);
      return true;
    }

    if (event.key === ' ' || event.key === 'Spacebar') {
      if (lightboxOpen || isEmbeddedMode) return false;
      if (
        isInteractiveTarget(event.target) ||
        (typeof document !== 'undefined' &&
          isInteractiveTarget(document.activeElement))
      ) {
        return false;
      }
      const main = getMainScrollContainer();
      if (!main) return false;

      if (event.shiftKey) {
        event.preventDefault();
        pageReaderScrollContainer(main, 'up');
        return true;
      }

      const result = pageReaderScrollContainer(main, 'down');
      if (result.status === 'scrolled') {
        event.preventDefault();
        return true;
      }

      event.preventDefault();
      advanceToNextReaderArticle();
      return true;
    }

    if (
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key.toLowerCase() === 's'
    ) {
      if (lightboxOpen) return false;
      event.preventDefault();
      void sendCurrentArticleToExternalService();
      return true;
    }

    if (
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'n'
    ) {
      if (
        !isReaderMode ||
        lightboxOpen ||
        searchHighlightMatches.length === 0
      ) {
        return false;
      }
      event.preventDefault();
      stepSearchMatch(-1);
      return true;
    }

    if (
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key.toLowerCase() === 'h'
    ) {
      if (
        !isReaderMode ||
        lightboxOpen ||
        !getActiveFocusedParagraphElement()
      ) {
        return false;
      }
      event.preventDefault();
      void createHighlightFromFocusedParagraph();
      return true;
    }

    if (event.shiftKey) return false;

    const key = event.key;
    if (key === 'f') {
      if (!isReaderMode || lightboxOpen) return false;
      event.preventDefault();
      setParagraphFocus(!typography.paragraphFocus);
      return true;
    }
    if (key === 'y') {
      if (
        !isReaderMode ||
        lightboxOpen ||
        !getActiveFocusedParagraphElement()
      ) {
        return false;
      }
      event.preventDefault();
      void copyFocusedParagraphQuote();
      return true;
    }
    if (key === 'n') {
      if (
        !isReaderMode ||
        lightboxOpen ||
        searchHighlightMatches.length === 0
      ) {
        return false;
      }
      event.preventDefault();
      stepSearchMatch(1);
      return true;
    }
    if (key === ']') {
      if (lightboxOpen || !readerFocus) return false;
      event.preventDefault();
      toggleReaderFocusMode();
      return true;
    }
    if (key === 'u') {
      event.preventDefault();
      void returnToStream();
      return true;
    }
    if (key === 'j') {
      event.preventDefault();
      advanceToNextReaderArticle();
      return true;
    }
    if (key === 'k') {
      event.preventDefault();
      if (previousId) {
        readerNavigationSeq += 1;
        shortcutShell?.focusMainContent();
        void navigateToReaderNeighbor(previousId).then(() => {
          shortcutShell?.focusMainContent();
        });
        return true;
      }
      shortcutShell?.focusMainContent();
      return true;
    }
    if (key === 'o') {
      event.preventDefault();
      window.open(sourceHref, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (key === 'b') {
      event.preventDefault();
      openUrlInBackgroundTab(resolveArticlePrimaryExternalUrl(article));
      return true;
    }
    if (key === 'v') {
      event.preventDefault();
      window.open(primaryExternalHref, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (key === 'c') {
      if (!discussionHref) return false;
      event.preventDefault();
      window.open(discussionHref, '_blank', 'noopener,noreferrer');
      return true;
    }
    if (key === 'd') {
      event.preventDefault();
      if (!isEmbeddedMode) {
        void loadFullText({
          force: true,
          targetMode: isArchiveActionMode ? 'archive' : 'app',
        });
      }
      return true;
    }
    if (key === 't') {
      if (
        lightboxOpen ||
        isOfflineReader ||
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        !tagEditor
      ) {
        return false;
      }
      event.preventDefault();
      void tagEditor.openEditor({ scrollIntoView: true });
      return true;
    }
    if (key === 'z') {
      if (lightboxOpen || !readerSnoozeDetailsEl) return false;
      event.preventDefault();
      void openReaderSnoozeMenu({ restoreMainFocusOnClose: true });
      return true;
    }
    if (key === 'e') {
      if (
        lightboxOpen ||
        isOfflineReader ||
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        !noteEditor
      ) {
        return false;
      }
      event.preventDefault();
      void noteEditor.openEditor({ scrollIntoView: true });
      return true;
    }
    if (key === 'h' || key === 's' || key === 'm') {
      event.preventDefault();
      if (key === 'm') void toggleRead();
      else void interact(key === 'h' ? 'hide' : 'save');
      return true;
    }
    if ((key === 'l' || key === 'x') && !reactionsLocked) {
      event.preventDefault();
      void interact(key === 'l' ? 'thumbs_up' : 'thumbs_down');
      return true;
    }
    return false;
  }

  function closeReaderMore(options: { focusSummary?: boolean } = {}): void {
    const target =
      readerMoreSummaryEl ??
      (typeof document !== 'undefined'
        ? document.querySelector<HTMLDetailsElement>('[data-reader-more]')
        : null);
    closeDisclosureMenu(target, {
      focusSummary: options.focusSummary,
      onOpenChange: (open) => {
        readerMoreOpen = open;
      },
    });
    readerMoreOpen = false;
  }
  async function openReaderSnoozeMenu(
    options: { restoreMainFocusOnClose?: boolean } = {},
  ): Promise<boolean> {
    if (!readerSnoozeDetailsEl) return false;
    closeReaderMore({ focusSummary: false });
    readerSnoozeRestoreMainFocus = Boolean(options.restoreMainFocusOnClose);
    readerSnoozeOpen = true;
    readerSnoozeDetailsEl.open = true;
    readerSnoozeDetailsEl.setAttribute('open', '');
    await tick();
    readerSnoozeDetailsEl
      .querySelector<HTMLButtonElement>(
        '#reader-snooze-menu button:not(:disabled)',
      )
      ?.focus();
    return true;
  }

  function closeReaderSnooze(
    options: {
      focusSummary?: boolean;
      preventScroll?: boolean;
      restoreMainFocus?: boolean;
    } = {},
  ) {
    const shouldRestoreMain =
      options.restoreMainFocus ?? readerSnoozeRestoreMainFocus;
    readerSnoozeRestoreMainFocus = false;
    closeDisclosureMenu(readerSnoozeDetailsEl, {
      ...options,
      focusSummary: shouldRestoreMain ? false : options.focusSummary,
      onOpenChange: (open) => {
        readerSnoozeOpen = open;
      },
    });
    readerSnoozeOpen = false;
    if (shouldRestoreMain) {
      shortcutShell?.focusMainContent();
    }
  }

  async function snoozeArticle(preset: ArticleSnoozePreset) {
    const targetArticleId = article.id;
    if (pendingActionsByArticle[targetArticleId]) return;
    const prevSnoozedUntil = snoozedUntil;
    const nextSnoozedUntil = preset.resolveTimestamp();
    const toastMessage = `Snoozed until ${formatArticleSnoozedUntil(nextSnoozedUntil)}`;
    setArticlePendingAction(targetArticleId, 'snooze');
    snoozedUntil = nextSnoozedUntil;
    try {
      const result = await executeArticleTriage({
        articleId: targetArticleId,
        action: 'snooze',
        snoozedUntil: nextSnoozedUntil,
        toastMessage,
        scope: offlineScope(),
        onUndo: () => {
          if (article.id === targetArticleId) {
            snoozedUntil = prevSnoozedUntil;
          }
        },
      });
      if (article.id === targetArticleId && result.after) {
        snoozedUntil =
          typeof result.after.snoozedUntil === 'number'
            ? result.after.snoozedUntil
            : nextSnoozedUntil;
      }
    } catch (error) {
      if (article.id === targetArticleId) {
        snoozedUntil = prevSnoozedUntil;
      }
      addToast(
        resolveTriageErrorToastMessage(error, 'Failed to snooze article'),
        'error',
      );
    } finally {
      setArticlePendingAction(targetArticleId, null);
    }
  }

  async function unsnoozeArticle() {
    const targetArticleId = article.id;
    if (pendingActionsByArticle[targetArticleId]) return;
    const prevSnoozedUntil = snoozedUntil;
    setArticlePendingAction(targetArticleId, 'unsnooze');
    snoozedUntil = null;
    try {
      await executeArticleTriage({
        articleId: targetArticleId,
        action: 'unsnooze',
        scope: offlineScope(),
        onUndo: () => {
          if (article.id === targetArticleId) {
            snoozedUntil = prevSnoozedUntil;
          }
        },
      });
    } catch (error) {
      if (article.id === targetArticleId) {
        snoozedUntil = prevSnoozedUntil;
      }
      addToast(
        resolveTriageErrorToastMessage(error, 'Failed to unsnooze article'),
        'error',
      );
    } finally {
      setArticlePendingAction(targetArticleId, null);
    }
  }

  async function interact(type: InteractionType) {
    const targetArticleId = article.id;
    if (pendingActionsByArticle[targetArticleId]) return;

    const navSeqAtStart = readerNavigationSeq;
    const visibleArticleIds =
      type === 'thumbs_up' ||
      type === 'thumbs_down' ||
      type === 'save' ||
      type === 'hide'
        ? [targetArticleId]
        : undefined;

    if (
      type !== 'thumbs_up' &&
      type !== 'thumbs_down' &&
      type !== 'save' &&
      type !== 'hide'
    ) {
      return;
    }

    // Optimistic UI updates
    const prevLiked = liked;
    const prevBoosted = boosted;
    const prevDisliked = disliked;
    const prevSaved = saved;
    const prevHidden = hidden;
    const prevExplicitlyHidden = explicitlyHidden;
    const prevHideReason = hideReason;
    const prevRead = read;
    const previousSnapshot = captureArticleSnapshot({
      read: prevRead,
      saved: prevSaved,
      hidden: prevHidden,
      hideReason: prevHideReason,
      thumbsUp: prevLiked,
      boosted: prevBoosted,
      thumbsDown: prevDisliked,
      rejected: prevDisliked,
      readAt: prevRead ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden: prevExplicitlyHidden,
    });
    setArticlePendingAction(targetArticleId, type);

    const wasDismissedBeforeInteract =
      dismissedQueueIds.includes(targetArticleId);
    const {
      action: actualType,
      optimistic,
      queueDismissal,
    } = resolveReaderInteraction(
      {
        liked: prevLiked,
        disliked: prevDisliked,
        saved: prevSaved,
        hidden: prevHidden,
        explicitlyHidden: prevExplicitlyHidden,
        hideReason: prevHideReason,
        read: prevRead,
      },
      type,
    );
    const shouldHide = queueDismissal === 'dismiss';
    const nextBoosted =
      actualType === 'boost'
        ? true
        : actualType === 'unthumbs_up' || actualType === 'thumbs_down'
          ? false
          : prevBoosted;

    liked = optimistic.liked;
    boosted = nextBoosted;
    disliked = optimistic.disliked;
    saved = optimistic.saved;
    hidden = optimistic.hidden;
    explicitlyHidden = optimistic.explicitlyHidden;
    hideReason = optimistic.hideReason;
    if (prevSaved && !optimistic.saved) {
      cancelReadingCheckpoint();
      resumeCheckpoint = null;
    }

    const optimisticSnapshot = captureArticleSnapshot({
      read: prevRead,
      saved: optimistic.saved,
      hidden: optimistic.hidden,
      hideReason: optimistic.hideReason,
      thumbsUp: optimistic.liked,
      boosted: nextBoosted,
      thumbsDown: optimistic.disliked,
      rejected: optimistic.disliked,
      readAt: prevRead ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden: optimistic.explicitlyHidden,
    });

    const activeStreamOrigin =
      validatedFrom ?? validateStreamOrigin(readerQueue?.source) ?? returnPath;
    const dismissalChange = getQueueDismissalChange(
      activeStreamOrigin,
      actualType,
    );
    if (dismissalChange !== null) {
      markQueueArticleDismissed(targetArticleId, dismissalChange);
    }
    disliked = optimistic.disliked;
    saved = optimistic.saved;
    hidden = optimistic.hidden;
    explicitlyHidden = optimistic.explicitlyHidden;
    hideReason = optimistic.hideReason;
    if (actualType === 'restore' || actualType === 'unhide') {
      enableCurrentArticleSkipOpen();
    }

    const previousState: ReaderStateSnapshot = {
      read: prevRead,
      saved: prevSaved,
      hidden: prevHidden,
      hideReason: prevHideReason,
      thumbsUp: prevLiked,
      boosted: prevBoosted,
      thumbsDown: prevDisliked,
      rejected: prevDisliked,
      readAt: prevRead ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden: prevExplicitlyHidden,
    };
    const optimisticState: ReaderStateSnapshot = {
      read: prevRead,
      saved: optimistic.saved,
      hidden: optimistic.hidden,
      hideReason: optimistic.hideReason,
      thumbsUp: optimistic.liked,
      boosted: nextBoosted,
      thumbsDown: optimistic.disliked,
      rejected: optimistic.disliked,
      readAt: prevRead ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden: optimistic.explicitlyHidden,
    };
    const scope = offlineScope();
    const capturedHasLoadedFullText = hasLoadedFullText;
    const capturedReadAt = article.read_at;

    await executeDetachedReaderTriage({
      scope,
      targetId: targetArticleId,
      action: actualType,
      visibleArticleIds,
      previousState,
      previousSnapshot,
      optimisticState,
      optimisticSnapshot,
      hasLoadedFullText: capturedHasLoadedFullText,
      errorToastMessage: 'Action failed',
      resolveOnlineState: (after) => {
        let resolvedExplicitlyHidden = optimistic.explicitlyHidden;
        let resolvedHideReason = optimistic.hideReason;
        if (actualType === 'hide') {
          resolvedExplicitlyHidden = true;
          resolvedHideReason = 'manual_hide';
        } else if (actualType === 'thumbs_down') {
          resolvedHideReason = 'rejected';
        } else if (
          actualType === 'restore' ||
          actualType === 'unhide' ||
          actualType === 'boost' ||
          (after && !after.hidden)
        ) {
          resolvedExplicitlyHidden = false;
          resolvedHideReason = null;
        }
        return after
          ? {
              read: after.read,
              saved: after.saved,
              hidden: after.hidden,
              hideReason: after.hidden ? resolvedHideReason : null,
              thumbsUp: after.thumbsUp,
              boosted: after.boosted ?? nextBoosted,
              thumbsDown: after.thumbsDown,
              rejected: after.thumbsDown,
              readAt: after.read ? (capturedReadAt ?? Date.now()) : null,
              explicitlyHidden: resolvedExplicitlyHidden,
            }
          : {
              read: prevRead,
              saved: optimistic.saved,
              hidden: optimistic.hidden,
              hideReason: optimistic.hidden ? resolvedHideReason : null,
              thumbsUp: optimistic.liked,
              boosted: nextBoosted,
              thumbsDown: optimistic.disliked,
              rejected: optimistic.disliked,
              readAt: prevRead ? (capturedReadAt ?? Date.now()) : null,
              explicitlyHidden: resolvedExplicitlyHidden,
            };
      },
      onUndo: async () => {
        if (readerComponentMounted && article.id === targetArticleId) {
          liked = prevLiked;
          boosted = prevBoosted;
          disliked = prevDisliked;
          saved = prevSaved;
          hidden = prevHidden;
          explicitlyHidden = prevExplicitlyHidden;
          hideReason = prevHideReason;
          read = prevRead;
        }
        if (readerComponentMounted) {
          markQueueArticleDismissed(
            targetArticleId,
            wasDismissedBeforeInteract,
          );
          if (!readerQueue && article.id !== targetArticleId) {
            void invalidate((url) => url.pathname.startsWith('/articles/'));
          }
        }
        if (shouldHide && !page.url.pathname.startsWith('/articles/')) {
          await refreshAll();
        }
      },
      onOnline: (result, state) => {
        if (!readerComponentMounted) return;
        if (result.after && isSavedQueue) {
          markQueueArticleDismissed(targetArticleId, !state.saved);
        }
        if (article.id === targetArticleId) {
          explicitlyHidden = Boolean(state.explicitlyHidden);
          hideReason = state.hideReason ?? null;
          read = state.read;
          if (result.after) {
            saved = state.saved;
            hidden = state.hidden;
            liked = state.thumbsUp;
            boosted = state.boosted ?? nextBoosted;
            disliked = state.thumbsDown;
          }
        }
      },
      onOffline: async () => {
        if (!readerComponentMounted) return;
        if (!isNavigatorOffline) {
          linkDropDetected = true;
        }
        await refreshCachedArticleIds();
      },
      onCompleted: async () => {
        if (
          !readerComponentMounted ||
          isRelatedArticle ||
          !shouldHide ||
          article.id !== targetArticleId ||
          readerNavigationSeq !== navSeqAtStart
        ) {
          return;
        }
        closeDisclosureMenu(readerMoreSummaryEl, {
          focusSummary: false,
          onOpenChange: (open) => {
            readerMoreOpen = open;
          },
        });
        readerMoreOpen = false;
        let destinationId = nextId;
        if (!destinationId && canLoadMoreNext) {
          for (
            let step = 0;
            step <= MAX_OVERLAPPING_QUEUE_PAGES &&
            !nextId &&
            readerQueue &&
            queueCanLoadMore(readerQueue) &&
            readerComponentMounted &&
            article.id === targetArticleId &&
            readerNavigationSeq === navSeqAtStart;
            step += 1
          ) {
            failedPrefetchKey = null;
            await prefetchNextQueuePage();
            if (failedPrefetchKey !== null) {
              break;
            }
          }
          destinationId = nextId;
        }
        if (
          readerComponentMounted &&
          article.id === targetArticleId &&
          readerNavigationSeq === navSeqAtStart
        ) {
          setArticlePendingAction(targetArticleId, null);
          readerNavigationSeq += 1;
          if (destinationId) {
            await navigateToReaderNeighbor(destinationId);
            shortcutShell?.focusMainContent();
          } else {
            await goto(returnPath, { replace: true }).catch(() => undefined);
          }
        }
      },
      onError: () => {
        if (!readerComponentMounted) return;
        if (article.id === targetArticleId) {
          liked = prevLiked;
          boosted = prevBoosted;
          disliked = prevDisliked;
          saved = prevSaved;
          hidden = prevHidden;
          explicitlyHidden = prevExplicitlyHidden;
          hideReason = prevHideReason;
          read = prevRead;
        }
        markQueueArticleDismissed(targetArticleId, wasDismissedBeforeInteract);
      },
      onSettled: () => {
        if (readerComponentMounted) {
          setArticlePendingAction(targetArticleId, null);
        }
      },
    });
  }

  function readerHref(id: string, options: { queued?: boolean } = {}) {
    const effectiveLinkMode =
      isOfflineReader &&
      (requestedMode === 'proxy' || requestedMode === 'archive')
        ? 'app'
        : requestedMode;
    return buildReaderArticleHref(id, {
      mode: effectiveLinkMode,
      from: preservedFrom,
      queued: options.queued,
    });
  }

  function readerModeHref(mode: string) {
    return buildReaderArticleHref(article.id, {
      mode,
      from: preservedFrom,
      related: isRelatedArticle,
      skipOpen: true,
    });
  }

  async function hydrateOfflineNeighborInPlace(id: string): Promise<boolean> {
    const scope = offlineScope();
    const cached = await refreshCachedArticleIds(scope);
    let found = cached.find((entry) => entry.id === id);
    if (!found && readerQueue) {
      const startIndex = readerQueue.ids.indexOf(id);
      if (startIndex >= 0) {
        for (let idx = startIndex + 1; idx < readerQueue.ids.length; idx++) {
          const candidateId = readerQueue.ids[idx];
          if (candidateId && !dismissedQueueIds.includes(candidateId)) {
            const candidate = cached.find((entry) => entry.id === candidateId);
            if (candidate) {
              found = candidate;
              break;
            }
          }
        }
      }
    }
    if (!found) return false;
    const nextOpened = await applyOfflineReaderOpen(found, scope);
    offlineHydratedArticle = toReaderArticleData(nextOpened);
    const targetHref = readerHref(found.id, {
      queued: canSkipServerNeighbors(readerQueue, found.id, dismissedQueueIds),
    });
    await goto(targetHref, { replace: true }).catch(() => undefined);
    return true;
  }

  async function navigateToReaderNeighbor(
    id: string,
    options?: { autoStartSpeech?: boolean },
  ): Promise<boolean> {
    if (isOfflineReader) {
      if (await hydrateOfflineNeighborInPlace(id)) {
        return true;
      }
      if (options?.autoStartSpeech) {
        pendingSpeechAutoStart = false;
      }
      addToast('This neighbor is not cached for offline reading', 'warning');
      return false;
    }
    try {
      await goto(
        readerHref(id, {
          queued: canSkipServerNeighbors(readerQueue, id, dismissedQueueIds),
        }),
        { replace: true },
      );
      return true;
    } catch {
      linkDropDetected = true;
      if (await hydrateOfflineNeighborInPlace(id)) {
        return true;
      }
      if (options?.autoStartSpeech) {
        pendingSpeechAutoStart = false;
      }
      addToast('This neighbor is not cached for offline reading', 'warning');
      return false;
    }
  }

  function handleNeighborLinkClick(event: MouseEvent, id: string): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    readerNavigationSeq += 1;
    void navigateToReaderNeighbor(id);
  }

  async function toggleRead() {
    const targetArticleId = article.id;
    if (pendingActionsByArticle[targetArticleId]) return;
    const prevRead = read;
    const snapSaved = saved;
    const snapHidden = hidden;
    const snapExplicitlyHidden = explicitlyHidden;
    const snapHideReason = hideReason;
    const snapLiked = liked;
    const snapBoosted = boosted;
    const snapDisliked = disliked;
    const { action: nextAction, optimistic: nextState } =
      resolveReaderToggleRead({
        liked: snapLiked,
        disliked: snapDisliked,
        saved: snapSaved,
        hidden: snapHidden,
        explicitlyHidden: snapExplicitlyHidden,
        hideReason: snapHideReason,
        read: prevRead,
      });
    const nextRead = nextState.read;
    const nextHidden = nextState.hidden;
    const nextHideReason = nextState.hideReason;
    const previousSnapshot = captureArticleSnapshot({
      read: prevRead,
      saved: snapSaved,
      hidden: snapHidden,
      hideReason: snapHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: prevRead ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden: snapExplicitlyHidden,
    });
    const wasDismissedBeforeToggleRead =
      dismissedQueueIds.includes(targetArticleId);
    setArticlePendingAction(targetArticleId, nextAction);
    read = nextRead;
    hidden = nextHidden;
    hideReason = nextHideReason;
    if (!nextRead) {
      enableCurrentArticleSkipOpen();
    }
    const activeStreamOrigin =
      validatedFrom ?? validateStreamOrigin(readerQueue?.source) ?? returnPath;
    const readDismissalChange = getQueueDismissalChange(
      activeStreamOrigin,
      nextAction,
    );
    if (readDismissalChange !== null) {
      markQueueArticleDismissed(targetArticleId, readDismissalChange);
    }
    const optimisticSnapshot = captureArticleSnapshot({
      read: nextRead,
      saved: snapSaved,
      hidden: nextHidden,
      hideReason: nextHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: nextRead ? Date.now() : null,
      explicitlyHidden: snapExplicitlyHidden,
    });

    const previousState: ReaderStateSnapshot = {
      read: prevRead,
      saved: snapSaved,
      hidden: snapHidden,
      hideReason: snapHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: prevRead ? (article.read_at ?? Date.now()) : null,
      explicitlyHidden: snapExplicitlyHidden,
    };
    const optimisticState: ReaderStateSnapshot = {
      read: nextRead,
      saved: snapSaved,
      hidden: nextHidden,
      hideReason: nextHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: nextRead ? Date.now() : null,
      explicitlyHidden: snapExplicitlyHidden,
    };
    const scope = offlineScope();
    const capturedHasLoadedFullText = hasLoadedFullText;

    await executeDetachedReaderTriage({
      scope,
      targetId: targetArticleId,
      action: nextAction,
      previousState,
      previousSnapshot,
      optimisticState,
      optimisticSnapshot,
      hasLoadedFullText: capturedHasLoadedFullText,
      errorToastMessage: prevRead
        ? 'Could not mark article as unread'
        : 'Could not mark article as read',
      resolveOnlineState: (after) => {
        const finalRead = after ? after.read : nextRead;
        const finalHidden = after ? after.hidden : nextHidden;
        const finalExplicitlyHidden = finalHidden
          ? snapExplicitlyHidden
          : false;
        const finalHideReason = finalHidden ? nextHideReason : null;
        return {
          read: finalRead,
          saved: after ? after.saved : snapSaved,
          hidden: finalHidden,
          hideReason: finalHideReason,
          thumbsUp: after ? after.thumbsUp : snapLiked,
          boosted: after?.boosted ?? snapBoosted,
          thumbsDown: after ? after.thumbsDown : snapDisliked,
          rejected: after ? after.thumbsDown : snapDisliked,
          readAt: finalRead ? Date.now() : null,
          explicitlyHidden: finalExplicitlyHidden,
        };
      },
      onUndo: () => {
        if (!readerComponentMounted) return;
        if (article.id === targetArticleId) {
          read = prevRead;
          hidden = snapHidden;
          explicitlyHidden = snapExplicitlyHidden;
          hideReason = snapHideReason;
        }
        markQueueArticleDismissed(
          targetArticleId,
          wasDismissedBeforeToggleRead,
        );
      },
      onOnline: (_result, state) => {
        if (!readerComponentMounted || article.id !== targetArticleId) return;
        read = state.read;
        hidden = state.hidden;
        explicitlyHidden = Boolean(state.explicitlyHidden);
        hideReason = state.hideReason ?? null;
      },
      onError: () => {
        if (!readerComponentMounted) return;
        if (article.id === targetArticleId) {
          read = prevRead;
          hidden = snapHidden;
          explicitlyHidden = snapExplicitlyHidden;
          hideReason = snapHideReason;
        }
        markQueueArticleDismissed(
          targetArticleId,
          wasDismissedBeforeToggleRead,
        );
      },
      onSettled: () => {
        if (readerComponentMounted) {
          setArticlePendingAction(targetArticleId, null);
        }
      },
    });
  }

  async function autoMarkSavedArticleRead(
    targetArticleId: string,
  ): Promise<void> {
    if (
      article.id !== targetArticleId ||
      !saved ||
      read ||
      pendingActionsByArticle[targetArticleId]
    ) {
      return;
    }
    const prevRead = read;
    const snapSaved = saved;
    const snapHidden = hidden;
    const snapExplicitlyHidden = explicitlyHidden;
    const snapHideReason = hideReason;
    const snapLiked = liked;
    const snapBoosted = boosted;
    const snapDisliked = disliked;
    const { action: nextAction, optimistic: nextState } =
      resolveReaderToggleRead({
        liked: snapLiked,
        disliked: snapDisliked,
        saved: snapSaved,
        hidden: snapHidden,
        explicitlyHidden: snapExplicitlyHidden,
        hideReason: snapHideReason,
        read: prevRead,
      });
    if (nextAction !== 'read') return;
    const nextRead = nextState.read;
    const nextHidden = nextState.hidden;
    const nextHideReason = nextState.hideReason;
    const previousSnapshot = captureArticleSnapshot({
      read: prevRead,
      saved: snapSaved,
      hidden: snapHidden,
      hideReason: snapHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: null,
      explicitlyHidden: snapExplicitlyHidden,
    });
    const wasDismissedBeforeAutoRead =
      dismissedQueueIds.includes(targetArticleId);
    setArticlePendingAction(targetArticleId, 'read');
    read = nextRead;
    hidden = nextHidden;
    hideReason = nextHideReason;
    const activeStreamOrigin =
      validatedFrom ?? validateStreamOrigin(readerQueue?.source) ?? returnPath;
    const readDismissalChange = getQueueDismissalChange(
      activeStreamOrigin,
      'read',
    );
    if (readDismissalChange !== null) {
      markQueueArticleDismissed(targetArticleId, readDismissalChange);
    }
    const optimisticSnapshot = captureArticleSnapshot({
      read: nextRead,
      saved: snapSaved,
      hidden: nextHidden,
      hideReason: nextHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: Date.now(),
      explicitlyHidden: snapExplicitlyHidden,
    });

    const previousState: ReaderStateSnapshot = {
      read: prevRead,
      saved: snapSaved,
      hidden: snapHidden,
      hideReason: snapHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: null,
      explicitlyHidden: snapExplicitlyHidden,
    };
    const optimisticState: ReaderStateSnapshot = {
      read: nextRead,
      saved: snapSaved,
      hidden: nextHidden,
      hideReason: nextHideReason,
      thumbsUp: snapLiked,
      boosted: snapBoosted,
      thumbsDown: snapDisliked,
      rejected: snapDisliked,
      readAt: Date.now(),
      explicitlyHidden: snapExplicitlyHidden,
    };
    const scope = offlineScope();
    const capturedHasLoadedFullText = hasLoadedFullText;

    await executeDetachedReaderTriage({
      scope,
      targetId: targetArticleId,
      action: 'read',
      previousState,
      previousSnapshot,
      optimisticState,
      optimisticSnapshot,
      hasLoadedFullText: capturedHasLoadedFullText,
      silent: true,
      errorToastMessage: null,
      resolveOnlineState: (after) => {
        const finalRead = after ? after.read : nextRead;
        const finalHidden = after ? after.hidden : nextHidden;
        const finalExplicitlyHidden = finalHidden
          ? snapExplicitlyHidden
          : false;
        const finalHideReason = finalHidden ? nextHideReason : null;
        return {
          read: finalRead,
          saved: after ? after.saved : snapSaved,
          hidden: finalHidden,
          hideReason: finalHideReason,
          thumbsUp: after ? after.thumbsUp : snapLiked,
          boosted: after?.boosted ?? snapBoosted,
          thumbsDown: after ? after.thumbsDown : snapDisliked,
          rejected: after ? after.thumbsDown : snapDisliked,
          readAt: finalRead ? Date.now() : null,
          explicitlyHidden: finalExplicitlyHidden,
        };
      },
      onOnline: (_result, state) => {
        if (!readerComponentMounted || article.id !== targetArticleId) return;
        read = state.read;
        hidden = state.hidden;
        explicitlyHidden = Boolean(state.explicitlyHidden);
        hideReason = state.hideReason ?? null;
      },
      onError: () => {
        if (!readerComponentMounted) return;
        autoMarkedReadForId = null;
        if (article.id === targetArticleId) {
          read = prevRead;
          hidden = snapHidden;
          explicitlyHidden = snapExplicitlyHidden;
          hideReason = snapHideReason;
        }
        markQueueArticleDismissed(targetArticleId, wasDismissedBeforeAutoRead);
      },
      onSettled: () => {
        if (readerComponentMounted) {
          setArticlePendingAction(targetArticleId, null);
        }
      },
    });
  }

  function runGuardedButtonClick(
    event: MouseEvent & { currentTarget: EventTarget & HTMLButtonElement },
    inactive: boolean,
    action: () => void,
  ): void {
    if (guardAriaDisabledClick(event, inactive)) {
      return;
    }
    action();
  }

  async function loadFullText(
    options: { force?: boolean; targetMode?: 'app' | 'archive' } = {},
  ) {
    if (fetchingContent) return;
    const requestMode =
      options.targetMode ?? (isArchiveActionMode ? 'archive' : 'app');
    const alreadyLoaded =
      requestMode === 'archive' ? hasLoadedArchiveSnapshot : hasLoadedFullText;
    const force = options.force === true;
    if (!force && alreadyLoaded) {
      selectedContentSource = requestMode === 'archive' ? 'archive' : 'full';
      addToast(
        requestMode === 'archive'
          ? 'Archived snapshot is already loaded'
          : 'Full article text is already loaded',
        'info',
      );
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      fetchContentError = OFFLINE_FULL_TEXT_NOTICE;
      return;
    }
    const requestedId = article.id;
    const focusOrigin =
      (typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null) ?? fetchFullTextButtonEl;
    const focusGuard = createFocusGuard(focusOrigin);
    loadFullTextController?.abort();
    const controller = new AbortController();
    loadFullTextController = controller;
    fetchingContent = true;
    fetchContentError = '';
    const requestPayload: Record<string, unknown> = {};
    if (requestMode === 'archive') {
      requestPayload.mode = 'archive';
    }
    if (force) {
      requestPayload.force = true;
    }
    const hasRequestBody = Object.keys(requestPayload).length > 0;
    fetchContentUnauthorized = false;
    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedId)}/content`,
        {
          method: 'POST',
          ...(hasRequestBody
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(requestPayload),
              }
            : {}),
          signal: controller.signal,
          timeoutMs: READER_CONTENT_FETCH_TIMEOUT_MS,
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        if (controller.signal.aborted || article.id !== requestedId) return;
        fetchContentUnauthorized = true;
        fetchContentError = 'Session expired — sign in to fetch full text.';
        return;
      }
      const result = (await response.json()) as {
        content?: string;
        archiveContent?: string;
        archiveTitle?: string;
        ai_summary?: string | null;
        imageUrl?: string;
        archiveUrl?: string;
        error?: string;
        alreadyFullText?: boolean;
      };
      if (controller.signal.aborted || article.id !== requestedId) return;
      if (!response.ok) {
        if (
          response.status === 422 &&
          (result.alreadyFullText ||
            result.error?.includes('more text than is already available'))
        ) {
          clearSessionExpired();
          if (requestMode === 'archive') {
            archiveSnapshotConfirmed = true;
            selectedContentSource = 'archive';
            fetchContentError = '';
            addToast('Archived snapshot is already loaded', 'info');
          } else {
            fullTextConfirmed = true;
            selectedContentSource = 'full';
            crawlStatus = 'idle';
            fetchContentError = '';
            addToast('Full article text is already loaded', 'info');
          }
        } else {
          throw new Error(result.error);
        }
      } else if (result.content || result.archiveContent) {
        clearSessionExpired();
        showTranslation = false;
        if (result.imageUrl && !article.image_url) {
          crawledImageUrl = result.imageUrl;
          heroImageBroken = false;
        }
        if (requestMode === 'archive') {
          fetchedArchiveContent =
            result.archiveContent ?? result.content ?? null;
          if (result.archiveTitle) {
            fetchedArchiveTitle = result.archiveTitle;
          }
          if (result.archiveUrl) {
            fetchedArchiveUrl = result.archiveUrl;
          }
          archiveSnapshotConfirmed = true;
          selectedContentSource = 'archive';
        } else {
          fetchedContent = result.content ?? null;
          if ('reading_time_minutes' in result) {
            crawledReadingTimeMinutes =
              typeof result.reading_time_minutes === 'number' &&
              Number.isInteger(result.reading_time_minutes) &&
              result.reading_time_minutes > 0
                ? result.reading_time_minutes
                : null;
          }
          if ('ai_summary' in result) {
            fetchedAiSummary = result.ai_summary ?? null;
          }
          fullTextConfirmed = true;
          crawlStatus = 'idle';
          selectedContentSource = 'full';
          void cacheReaderState(
            {
              read,
              saved,
              hidden,
              hideReason,
              thumbsUp: liked,
              boosted,
              thumbsDown: disliked,
              rejected: disliked,
              readAt: read ? (article.read_at ?? null) : null,
              explicitlyHidden,
            },
            requestedId,
          );
        }
      }
    } catch (error) {
      if (controller.signal.aborted || article.id !== requestedId) return;
      fetchContentError = formatFullTextFetchError(error);
    } finally {
      if (loadFullTextController === controller) {
        loadFullTextController = null;
      }
      if (article.id === requestedId) {
        fetchingContent = false;
      }
    }
    if (
      (!controller.signal.aborted ||
        controller.signal.reason === READER_OFFLINE_ABORT_REASON) &&
      !isReaderDestroyed &&
      article.id === requestedId &&
      focusGuard.hadFocus
    ) {
      await tick();
      if (!isReaderDestroyed && article.id === requestedId) {
        focusGuard.restore(() =>
          focusOrigin?.isConnected ? focusOrigin : fetchFullTextButtonEl,
        );
      }
    }
  }

  async function summarizeArticle(options: { force?: boolean } = {}) {
    if (summarizing || !canManualSummarize) return;
    if (isOfflineReader) {
      summarizeUnauthorized = false;
      summarizeErrorStatus = null;
      summarizeRetryable = true;
      summarizeRetryAt = null;
      summarizeError = OFFLINE_AI_SUMMARY_NOTICE;
      return;
    }
    const requestedId = article.id;
    const focusOrigin =
      (typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null) ?? summarizeArticleButtonEl;
    const focusGuard = createFocusGuard(focusOrigin);
    const force = options.force === true;
    lastSummarizeForce = force;
    summarizeController?.abort();
    const controller = new AbortController();
    summarizeController = controller;
    if (
      focusOrigin?.closest('[data-summarize-error], [data-ai-summary-stale]')
    ) {
      focusGuard.focusInterim(() => summarizeArticleButtonEl);
    }
    summarizing = true;
    summarizeError = '';
    summarizeUnauthorized = false;
    summarizeErrorStatus = null;
    summarizeRetryable = true;
    summarizeRetryAt = null;

    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedId)}/summarize`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force }),
          signal: controller.signal,
          timeoutMs: READER_SUMMARY_FETCH_TIMEOUT_MS,
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        if (controller.signal.aborted || article.id !== requestedId) return;
        summarizeUnauthorized = true;
        summarizeErrorStatus = 401;
        summarizeRetryable = false;
        summarizeRetryAt = null;
        summarizeError = 'Session expired — sign in to summarize this article.';
      } else {
        const result = (await response.json().catch(() => ({}))) as {
          ai_summary?: string | null;
          error?: string;
          retryable?: boolean;
          retryAt?: number;
        };
        if (controller.signal.aborted || article.id !== requestedId) return;
        if (!response.ok) {
          summarizeErrorStatus = response.status;
          summarizeRetryable =
            typeof result.retryable === 'boolean'
              ? result.retryable
              : response.status !== 422;
          summarizeRetryAt =
            typeof result.retryAt === 'number' &&
            Number.isFinite(result.retryAt)
              ? result.retryAt
              : null;
          summarizeError = result.error || 'Could not generate AI summary.';
        } else if (
          typeof result.ai_summary === 'string' &&
          result.ai_summary.trim()
        ) {
          clearSessionExpired();
          fetchedAiSummary = result.ai_summary;
          summarizeError = '';
          summarizeUnauthorized = false;
          summarizeErrorStatus = null;
          summarizeRetryable = true;
          summarizeRetryAt = null;
          void cacheReaderState(
            {
              read,
              saved,
              hidden,
              hideReason,
              thumbsUp: liked,
              boosted,
              thumbsDown: disliked,
              rejected: disliked,
              readAt: read ? (article.read_at ?? null) : null,
              explicitlyHidden,
            },
            requestedId,
          );
        } else {
          summarizeErrorStatus = response.status;
          summarizeRetryable = true;
          summarizeRetryAt = null;
          summarizeError = 'AI provider returned an empty summary.';
        }
      }
    } catch (error) {
      if (controller.signal.aborted || article.id !== requestedId) return;
      summarizeErrorStatus = null;
      summarizeRetryable = true;
      summarizeRetryAt = null;
      summarizeError = formatAiSummaryFetchError(error);
    } finally {
      if (summarizeController === controller) {
        summarizeController = null;
      }
      if (article.id === requestedId) {
        summarizing = false;
      }
    }
    if (
      (!controller.signal.aborted ||
        controller.signal.reason === READER_OFFLINE_ABORT_REASON) &&
      !isReaderDestroyed &&
      article.id === requestedId &&
      focusGuard.hadFocus
    ) {
      await tick();
      if (!isReaderDestroyed && article.id === requestedId) {
        focusGuard.restore(() =>
          focusOrigin?.isConnected ? focusOrigin : summarizeArticleButtonEl,
        );
      }
    }
  }

  async function toggleTranslation() {
    if (translating || !canManualTranslate) return;
    if (isShowingTranslation) {
      showTranslation = false;
      translateError = '';
      return;
    }
    if (activeTranslation) {
      showArticleChanges = false;
      showTranslation = true;
      translateError = '';
      return;
    }
    await translateArticle({ force: false });
  }

  async function translateArticle(options: { force?: boolean } = {}) {
    if (translating || !canManualTranslate) return;
    if (isOfflineReader) {
      translateUnauthorized = false;
      translateErrorStatus = null;
      translateRetryable = true;
      translateRetryAt = null;
      translateError =
        'Offline mode: connect to the network to translate this article.';
      return;
    }
    const requestedId = article.id;
    const focusOrigin =
      (typeof document !== 'undefined' &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null) ?? translateArticleButtonEl;
    const focusGuard = createFocusGuard(focusOrigin);
    const force = options.force === true;
    lastTranslateForce = force;
    translateController?.abort();
    const controller = new AbortController();
    translateController = controller;
    if (focusOrigin?.closest('[data-translate-error]')) {
      focusGuard.focusInterim(() => translateArticleButtonEl);
    }
    translating = true;
    translateError = '';
    translateUnauthorized = false;
    translateErrorStatus = null;
    translateRetryable = true;
    translateRetryAt = null;

    try {
      const response = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestedId)}/translate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            force,
            targetLang: preferredReadingLanguage,
          }),
          signal: controller.signal,
          timeoutMs: READER_TRANSLATE_FETCH_TIMEOUT_MS,
        },
      );
      if (response.status === 401) {
        markSessionExpired();
        if (controller.signal.aborted || article.id !== requestedId) return;
        translateUnauthorized = true;
        translateErrorStatus = 401;
        translateRetryable = false;
        translateRetryAt = null;
        translateError = 'Session expired — sign in to translate this article.';
      } else {
        const result = (await response.json().catch(() => ({}))) as {
          translation?: ArticleTranslationData | null;
          error?: string;
          retryable?: boolean;
          retryAt?: number;
        };
        if (controller.signal.aborted || article.id !== requestedId) return;
        if (!response.ok) {
          translateErrorStatus = response.status;
          translateRetryable =
            typeof result.retryable === 'boolean'
              ? result.retryable
              : response.status !== 422 && response.status !== 409;
          translateRetryAt =
            typeof result.retryAt === 'number' &&
            Number.isFinite(result.retryAt)
              ? result.retryAt
              : null;
          translateError = result.error || 'Could not translate article.';
        } else if (
          result.translation &&
          typeof result.translation.translated_html === 'string'
        ) {
          clearSessionExpired();
          activeTranslation = result.translation;
          showArticleChanges = false;
          showTranslation = true;
          translateError = '';
          translateUnauthorized = false;
          translateErrorStatus = null;
          translateRetryable = true;
          translateRetryAt = null;
        } else {
          translateErrorStatus = response.status;
          translateRetryable = true;
          translateRetryAt = null;
          translateError = 'AI provider returned an empty translation.';
        }
      }
    } catch (error) {
      if (controller.signal.aborted || article.id !== requestedId) return;
      translateErrorStatus = null;
      translateRetryable = true;
      translateRetryAt = null;
      translateError = formatAiSummaryFetchError(error).replace(
        /summary/gi,
        'translation',
      );
    } finally {
      if (translateController === controller) {
        translateController = null;
      }
      // A newer request (or an article switch) owns the flag otherwise.
      if (article.id === requestedId && translateController === null) {
        translating = false;
      }
    }
    if (
      (!controller.signal.aborted ||
        controller.signal.reason === READER_OFFLINE_ABORT_REASON) &&
      !isReaderDestroyed &&
      article.id === requestedId &&
      focusGuard.hadFocus
    ) {
      await tick();
      if (!isReaderDestroyed && article.id === requestedId) {
        focusGuard.restore(() =>
          focusOrigin?.isConnected ? focusOrigin : translateArticleButtonEl,
        );
      }
    }
  }

  const iframeUrl = $derived(
    mode === 'proxy'
      ? `/api/proxy?url=${encodeURIComponent(primaryExternalHref)}`
      : primaryExternalHref,
  );

  function clearIframeLoadTimer(): void {
    if (iframeLoadTimeout !== null) {
      clearTimeout(iframeLoadTimeout);
      iframeLoadTimeout = null;
    }
  }

  async function dismissIframeNotice(
    trigger?: HTMLElement | null,
  ): Promise<void> {
    const focusGuard = createFocusGuard(trigger ?? iframeNoticeDismissButtonEl);
    iframeNoticeDismissed = true;
    if (!focusGuard.hadFocus) return;
    await tick();
    if (!readerComponentMounted || !isEmbeddedMode) return;
    if (!focusGuard.shouldRestore()) return;
    const restored = focusGuard.restore([
      () => iframeLoadingDismissButtonEl,
      () => iframeEl,
    ]);
    if (
      !restored ||
      (typeof document !== 'undefined' &&
        isBodyOrMissingFocus(document.activeElement, document))
    ) {
      shortcutShell?.focusMainContent();
    }
  }

  async function dismissIframeLoading(): Promise<void> {
    clearIframeLoadTimer();
    if (!iframeLoading) return;
    const focusGuard = createFocusGuard([
      iframeLoadingOverlayEl,
      iframeLoadingDismissButtonEl,
    ]);
    iframeLoading = false;
    if (!focusGuard.hadFocus) return;
    await tick();
    if (!readerComponentMounted || !isEmbeddedMode) return;
    if (!focusGuard.shouldRestore()) return;
    const restored = focusGuard.restore([() => iframeEl]);
    if (
      !restored ||
      (typeof document !== 'undefined' &&
        isBodyOrMissingFocus(document.activeElement, document))
    ) {
      shortcutShell?.focusMainContent();
    }
  }

  function isIframeAlreadyReady(frame: HTMLIFrameElement | null): boolean {
    if (!frame) return false;
    try {
      const doc = frame.contentDocument;
      if (!doc) {
        return true;
      }
      return (
        doc.URL !== 'about:blank' &&
        (doc.readyState === 'complete' || doc.readyState === 'interactive')
      );
    } catch {
      return true;
    }
  }

  $effect(() => {
    if (!isEmbeddedMode) {
      activeEmbeddedUrl = '';
      clearIframeLoadTimer();
      iframeLoading = false;
      iframeNoticeDismissed = false;
      return;
    }

    const nextFrameUrl = iframeUrl;
    if (nextFrameUrl === activeEmbeddedUrl) {
      return;
    }

    const wasUnmounted = activeEmbeddedUrl === '';
    activeEmbeddedUrl = nextFrameUrl;
    iframeNoticeDismissed = false;
    clearIframeLoadTimer();

    if (wasUnmounted && isIframeAlreadyReady(untrack(() => iframeEl))) {
      iframeLoading = false;
      return;
    }

    iframeLoading = true;
    if (typeof window !== 'undefined') {
      iframeLoadTimeout = setTimeout(() => {
        iframeLoadTimeout = null;
        void dismissIframeLoading();
      }, EMBEDDED_FRAME_LOAD_TIMEOUT_MS);
    }
  });

  let touchStartX: number | null = null;
  let touchStartY: number | null = null;
  let swipeOffsetX = $state(0);
  const SWIPE_ACTION_THRESHOLD = 88;
  const SWIPE_LONG_LEFT_THRESHOLD = 168;
  const SWIPE_MAX_VERTICAL_DRIFT = 72;
  const SWIPE_EXCLUDED_SELECTOR =
    'a, button, summary, details, input, select, textarea, audio, video, table, pre, code, img, picture, figure, header, nav, .reader-action-bar, [data-reader-more], [role="dialog"], [aria-modal="true"], [contenteditable="true"], [data-no-reader-swipe]';

  const swipeHintLabel = $derived.by(() => {
    if (swipeOffsetX > SWIPE_ACTION_THRESHOLD) {
      return saved ? 'Release to Unsave' : 'Release to Save';
    }
    if (swipeOffsetX < -SWIPE_LONG_LEFT_THRESHOLD) {
      return 'Release to Dislike & Hide';
    }
    if (swipeOffsetX < -SWIPE_ACTION_THRESHOLD) {
      return canRestore ? 'Release to Restore' : 'Release to Hide';
    }
    return '';
  });

  function isSwipeExcluded(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      Boolean(target.closest(SWIPE_EXCLUDED_SELECTOR))
    );
  }

  function resetSwipeState() {
    touchStartX = null;
    touchStartY = null;
    swipeOffsetX = 0;
  }

  function handlePointerDown(e: PointerEvent) {
    if (
      isEmbeddedMode ||
      lightboxOpen ||
      readerMoreOpen ||
      e.pointerType === 'mouse' ||
      !e.isPrimary ||
      isSwipeExcluded(e.target)
    )
      return;
    touchStartX = e.clientX;
    touchStartY = e.clientY;
    swipeOffsetX = 0;
  }

  function handlePointerMove(e: PointerEvent) {
    if (!e.isPrimary || touchStartX === null || touchStartY === null) return;
    const dx = e.clientX - touchStartX;
    const dy = e.clientY - touchStartY;
    if (
      Math.abs(dy) > SWIPE_MAX_VERTICAL_DRIFT ||
      Math.abs(dy) > Math.abs(dx)
    ) {
      swipeOffsetX = 0;
      return;
    }
    if (Math.abs(dx) > 24 && Math.abs(dx) > Math.abs(dy) * 2) {
      swipeOffsetX = Math.max(-220, Math.min(220, Math.round(dx)));
    } else {
      swipeOffsetX = 0;
    }
  }

  function handlePointerUp(e: PointerEvent) {
    if (!e.isPrimary || touchStartX === null || touchStartY === null) return;
    const dx = e.clientX - touchStartX;
    const dy = e.clientY - touchStartY;
    resetSwipeState();

    if (isSwipeExcluded(e.target)) return;
    if (
      Math.abs(dy) <= SWIPE_MAX_VERTICAL_DRIFT &&
      Math.abs(dx) > Math.abs(dy) * 2
    ) {
      if (dx < -SWIPE_LONG_LEFT_THRESHOLD) void interact('thumbs_down');
      else if (dx < -SWIPE_ACTION_THRESHOLD) void interact('hide');
      else if (dx > SWIPE_ACTION_THRESHOLD) void interact('save');
    }
  }
</script>

<svelte:window onhashchange={handleReaderHashChange} />

<svelte:head>
  <title>{article.title} · Feed Me Maybe</title>
</svelte:head>

<div
  data-embedded-container={isEmbeddedMode ? '' : undefined}
  data-reader-container={isEmbeddedMode ? undefined : ''}
  class={isEmbeddedMode
    ? 'absolute inset-x-0 top-[env(safe-area-inset-top)] bottom-[calc(var(--fmm-reader-bar-height)+env(safe-area-inset-bottom))] z-0 flex flex-col bg-[var(--fmm-surface)] md:bottom-0'
    : 'mx-auto w-full max-w-[var(--reader-max-width,56rem)]'}
  style={isEmbeddedMode
    ? undefined
    : `--reader-max-width: ${readerTypographyVars['--reader-max-width']};`}
>
  {#if isEmbeddedMode}
    <div class="flex min-h-0 flex-1 flex-col">
      {#if !iframeNoticeDismissed}
        <div
          class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-1 text-xs text-[var(--fmm-ink-secondary)]"
          role="region"
          aria-label="Blocked frame recovery"
        >
          <span class="text-[var(--fmm-ink-muted)]">Blocked?</span>
          <div class="flex flex-wrap items-center gap-1">
            {#each READER_MODE_SWITCHES as option (option.mode)}
              {const isCurrentMode = $derived(mode === option.mode)}
              {const isModeDisabledOffline = $derived(
                isModeUnavailableOffline(option.mode),
              )}
              <a
                href={readerModeHref(option.mode)}
                data-sveltekit-replacestate
                aria-disabled={isModeDisabledOffline ? 'true' : undefined}
                onclick={(event) => handleModeSwitchClick(event, option, false)}
                onkeydown={(event) => handleModeSwitchKeydown(event, option)}
                aria-current={isCurrentMode ? 'page' : undefined}
                aria-label={`${option.label} mode`}
                title={isModeDisabledOffline
                  ? `${option.label} mode requires an internet connection`
                  : `Switch to ${option.label} mode`}
                class="action-btn min-h-11 rounded-none px-2.5 no-underline {isCurrentMode
                  ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                  : ''}"
              >
                {option.label}
              </a>
            {/each}
            <button
              bind:this={iframeNoticeDismissButtonEl}
              type="button"
              class="action-btn min-h-11 min-w-11 rounded-none !p-0"
              onclick={(event) => void dismissIframeNotice(event.currentTarget)}
              aria-label="Dismiss frame notice"
              title="Dismiss notice"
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
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
        </div>
      {/if}
      <div class="relative min-h-0 flex-1 w-full overflow-hidden" in:fade>
        {#if iframeLoading}
          <div
            bind:this={iframeLoadingOverlayEl}
            class="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-[var(--fmm-surface)] p-4"
            role="status"
            aria-live="polite"
          >
            <div
              class="h-8 w-8 animate-spin rounded-full border-4 border-primary-500 border-t-transparent"
            ></div>
            <p class="text-sm font-medium text-[var(--fmm-ink-secondary)]">
              {mode === 'proxy'
                ? 'Fetching via Proxy...'
                : 'Loading Article...'}
            </p>
            <button
              bind:this={iframeLoadingDismissButtonEl}
              type="button"
              class="action-btn min-h-11 rounded-none px-4"
              onclick={() => void dismissIframeLoading()}
            >
              Dismiss
            </button>
          </div>
        {/if}
        {#key iframeUrl}
          <iframe
            bind:this={iframeEl}
            src={iframeUrl}
            title={article.title}
            class="h-full w-full border-none"
            sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
            referrerpolicy="no-referrer"
            onload={() => void dismissIframeLoading()}
          ></iframe>
        {/key}
      </div>
    </div>
  {:else}
    <article
      class="reader-article glass-card glass-card-hover relative overflow-x-clip"
      data-reader-surface-theme={typography.surfaceTheme}
      style:touch-action="pan-y pinch-zoom"
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointercancel={resetSwipeState}
    >
      {#if swipeHintLabel}
        <div
          data-reader-swipe-hint
          class="pointer-events-none sticky top-3 z-30 mx-4 mt-3 flex justify-center"
          aria-live="polite"
          transition:fade={{ duration: 140 }}
        >
          <span
            class="rounded-none border px-3 py-1 text-xs font-semibold shadow-lg"
            style="background: var(--fmm-surface); border-color: color-mix(in oklch, var(--color-primary-400) 40%, transparent); color: var(--fmm-ink);"
          >
            {swipeHintLabel}
          </span>
        </div>
      {/if}

      {#if showSearchMatchBar}
        <div
          bind:this={searchMatchBarEl}
          data-search-match-bar
          data-no-reader-swipe
          data-tts-ignore
          role="region"
          aria-label="Search matches"
          class="sticky top-3 z-20 mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface)] px-3 py-1.5 text-xs text-[var(--fmm-ink)] shadow-lg md:mx-8"
        >
          <div class="flex items-center gap-2">
            <span class="font-medium text-[var(--fmm-ink-secondary)]">
              Search matches
            </span>
            <span
              data-search-match-counter
              aria-live="polite"
              aria-atomic="true"
              class="rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-1.5 py-0.5 font-mono font-semibold tabular-nums text-[var(--fmm-accent-fg)]"
            >
              {activeSearchMatchIndex + 1} / {searchMatchCount}
            </span>
          </div>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              data-search-match-prev
              class="btn btn-sm preset-tonal px-2 py-1 text-xs"
              aria-label="Previous search match"
              title="Previous search match (Shift+N)"
              onclick={() => stepSearchMatch(-1)}
            >
              Previous
            </button>
            <button
              type="button"
              data-search-match-next
              class="btn btn-sm preset-tonal px-2 py-1 text-xs"
              aria-label="Next search match"
              title="Next search match (n)"
              onclick={() => stepSearchMatch(1)}
            >
              Next
            </button>
            <button
              type="button"
              data-search-match-clear
              class="btn btn-sm preset-tonal px-2 py-1 text-xs"
              aria-label="Clear search highlights"
              title="Clear search highlights"
              onclick={clearSearchHighlights}
            >
              Clear
            </button>
          </div>
        </div>
      {/if}

      <div
        data-reader-toolbar
        class="flex flex-col gap-3 px-4 pt-4 md:px-8 md:pt-6"
      >
        <div class="flex flex-wrap items-center justify-between gap-3">
          {#if showSourceSwitcher}
            <div
              role="tablist"
              aria-label="Article content source"
              tabindex="-1"
              class="inline-flex items-center rounded-none border p-0.5"
              style="background: var(--fmm-surface); border-color: var(--fmm-rule);"
              onkeydown={handleSourceTablistKeydown}
            >
              <button
                id="reader-source-tab-feed"
                type="button"
                role="tab"
                aria-selected={activeContentSource === 'feed'}
                aria-controls="reader-article-panel"
                tabindex={activeContentSource === 'feed' ? 0 : -1}
                class="rounded-none px-3 py-1.5 text-xs font-medium transition-colors"
                style={activeContentSource === 'feed'
                  ? 'background: color-mix(in oklch, var(--color-primary-500) 18%, transparent); color: var(--color-primary-200); border: 1px solid color-mix(in oklch, var(--color-primary-400) 32%, transparent);'
                  : 'color: var(--fmm-ink-muted); border: 1px solid transparent;'}
                onclick={() => {
                  showTranslation = false;
                  selectedContentSource = 'feed';
                }}
              >
                Feed HTML
              </button>
              <button
                id="reader-source-tab-full"
                type="button"
                role="tab"
                aria-selected={activeContentSource === 'full'}
                aria-controls="reader-article-panel"
                tabindex={activeContentSource === 'full' ? 0 : -1}
                class="rounded-none px-3 py-1.5 text-xs font-medium transition-colors"
                style={activeContentSource === 'full'
                  ? 'background: color-mix(in oklch, var(--color-primary-500) 18%, transparent); color: var(--color-primary-200); border: 1px solid color-mix(in oklch, var(--color-primary-400) 32%, transparent);'
                  : 'color: var(--fmm-ink-muted); border: 1px solid transparent;'}
                onclick={() => {
                  if (hasLoadedFullText) {
                    showTranslation = false;
                    selectedContentSource = 'full';
                  } else {
                    void loadFullText({ force: true, targetMode: 'app' });
                  }
                }}
              >
                Full text
              </button>
              <button
                id="reader-source-tab-archive"
                type="button"
                role="tab"
                aria-selected={activeContentSource === 'archive'}
                aria-controls="reader-article-panel"
                tabindex={activeContentSource === 'archive' ? 0 : -1}
                class="rounded-none px-3 py-1.5 text-xs font-medium transition-colors"
                style={activeContentSource === 'archive'
                  ? 'background: color-mix(in oklch, var(--color-primary-500) 18%, transparent); color: var(--color-primary-200); border: 1px solid color-mix(in oklch, var(--color-primary-400) 32%, transparent);'
                  : 'color: var(--fmm-ink-muted); border: 1px solid transparent;'}
                onclick={() => {
                  if (hasLoadedArchiveSnapshot) {
                    showTranslation = false;
                    selectedContentSource = 'archive';
                  } else {
                    void loadFullText({
                      force: !article.has_archive_content,
                      targetMode: 'archive',
                    });
                  }
                }}
              >
                Archive
              </button>
            </div>
          {/if}
          <div class="flex flex-wrap items-center gap-2">
            <button
              bind:this={fetchFullTextButtonEl}
              type="button"
              title={isArchiveActionMode
                ? 'Fetch archived text (d)'
                : 'Fetch full text (d)'}
              class="btn preset-tonal text-xs font-medium {fetchFullTextInactive
                ? 'cursor-not-allowed opacity-65'
                : ''}"
              aria-disabled={fetchFullTextInactive}
              aria-busy={fetchingContent}
              onclick={(event) =>
                runGuardedButtonClick(event, fetchFullTextInactive, () => {
                  void loadFullText({
                    force: true,
                    targetMode: isArchiveActionMode ? 'archive' : 'app',
                  });
                })}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, fetchFullTextInactive);
              }}
            >
              {isArchiveActionMode
                ? fetchingContent
                  ? hasLoadedArchiveSnapshot
                    ? 'Refreshing archived snapshot…'
                    : 'Fetching archived text…'
                  : hasLoadedArchiveSnapshot
                    ? 'Archived text loaded'
                    : 'Fetch archived text'
                : fetchingContent
                  ? hasLoadedFullText
                    ? 'Refreshing full text…'
                    : 'Fetching full text…'
                  : hasLoadedFullText
                    ? 'Full text loaded'
                    : crawlStatus === 'failed' || fetchContentError
                      ? 'Retry full text'
                      : 'Fetch full text'}
            </button>
            {#if hasLoadedCurrentModeText}
              <button
                type="button"
                title={isArchiveActionMode
                  ? 'Refresh archived snapshot (d)'
                  : 'Refresh full text (d)'}
                class="btn preset-outlined-surface-300-700 text-xs font-medium {fetchingContent
                  ? 'cursor-not-allowed opacity-65'
                  : ''}"
                aria-disabled={fetchingContent}
                aria-busy={fetchingContent}
                onclick={(event) =>
                  runGuardedButtonClick(event, fetchingContent, () => {
                    void loadFullText({
                      force: true,
                      targetMode: isArchiveActionMode ? 'archive' : 'app',
                    });
                  })}
              >
                {isArchiveActionMode
                  ? fetchingContent
                    ? 'Refreshing archived snapshot…'
                    : 'Refresh archived snapshot'
                  : fetchingContent
                    ? 'Refreshing full text…'
                    : 'Refresh full text'}
              </button>
            {/if}
            <kbd
              aria-hidden="true"
              title="Shortcut: d"
              class="hidden rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-[var(--fmm-ink-muted)] sm:inline-block"
            >
              d
            </kbd>
            {#if canManualSummarize}
              <button
                bind:this={summarizeArticleButtonEl}
                type="button"
                data-summarize-article
                class="btn preset-outlined-surface-300-700 inline-flex items-center gap-2 {summarizing
                  ? 'cursor-not-allowed opacity-65'
                  : ''}"
                aria-disabled={summarizing}
                aria-busy={summarizing}
                onclick={(event) =>
                  runGuardedButtonClick(event, summarizing, () => {
                    void summarizeArticle({
                      force:
                        Boolean(visibleAiSummary) || bodyUpgradedClientSide,
                    });
                  })}
                onkeydown={(event) => {
                  guardAriaDisabledKeydown(event, summarizing);
                }}
              >
                {#if summarizing}
                  <span
                    class="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
                    aria-hidden="true"
                  ></span>
                  <span>
                    {visibleAiSummary ? 'Regenerating…' : 'Summarizing…'}
                  </span>
                {:else}
                  <span>{visibleAiSummary ? 'Regenerate' : 'Summarize'}</span>
                  <kbd
                    class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-1.5 py-0.5 font-mono text-[11px] opacity-75"
                  >
                    Shift+G
                  </kbd>
                {/if}
              </button>
            {/if}
            {#if canManualTranslate}
              <button
                bind:this={translateArticleButtonEl}
                type="button"
                data-translate-article
                data-translate-highlighted={isForeignLanguageArticle &&
                !isShowingTranslation
                  ? 'true'
                  : undefined}
                class="btn inline-flex items-center gap-2 {isShowingTranslation ||
                isForeignLanguageArticle
                  ? 'preset-tonal-primary'
                  : 'preset-outlined-surface-300-700'} {translating
                  ? 'cursor-not-allowed opacity-65'
                  : ''}"
                aria-disabled={translating}
                aria-busy={translating}
                onclick={(event) =>
                  runGuardedButtonClick(event, translating, () => {
                    void toggleTranslation();
                  })}
                onkeydown={(event) => {
                  guardAriaDisabledKeydown(event, translating);
                }}
              >
                {#if translating}
                  <span
                    class="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
                    aria-hidden="true"
                  ></span>
                  <span>Translating…</span>
                {:else}
                  <span>
                    {isShowingTranslation ? 'Show original' : 'Translate'}
                  </span>
                  <kbd
                    class="rounded-none border px-1.5 py-0.5 font-mono text-[11px] {isShowingTranslation ||
                    isForeignLanguageArticle
                      ? 'border-current/30 bg-current/10 text-current'
                      : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] opacity-75'}"
                  >
                    Q
                  </kbd>
                {/if}
              </button>
            {/if}
          </div>
        </div>
        {#if mode === 'app' && crawlStatus === 'pending' && !hasLoadedFullText && !fetchingContent}
          <p
            role="status"
            aria-live="polite"
            class="flex w-full items-center gap-2 rounded-none border px-3.5 py-2 text-xs"
            style="color: var(--color-primary-200); border-color: color-mix(in oklch, var(--color-primary-400) 24%, transparent); background: color-mix(in oklch, var(--color-primary-500) 10%, transparent);"
          >
            <span
              class="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-primary-400 border-t-transparent"
              aria-hidden="true"
            ></span>
            Loading full article text from publisher in the background…
          </p>
        {:else if mode === 'app' && crawlStatus === 'failed' && !hasLoadedFullText && !fetchContentError}
          <div
            role="status"
            class="flex w-full flex-wrap items-center justify-between gap-2 rounded-none border px-3.5 py-2 text-xs"
            style="color: var(--fmm-warning-fg); border-color: color-mix(in oklch, var(--color-warning-500, #f59e0b) 35%, transparent); background: color-mix(in oklch, var(--color-warning-900, #78350f) 24%, transparent);"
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
                class="shrink-0"
              >
                <path
                  d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"
                /><line x1="12" y1="9" x2="12" y2="13" /><line
                  x1="12"
                  y1="17"
                  x2="12.01"
                  y2="17"
                />
              </svg>
              <span>
                Automatic full-text extraction was unavailable. Showing
                preserved feed HTML.
              </span>
            </span>
            {#if parentFeedSelectorSettingsHref}
              <a
                href={parentFeedSelectorSettingsHref}
                class="shrink-0 font-medium underline underline-offset-2 transition-colors hover:opacity-85"
                style="color: var(--fmm-warning-fg);"
              >
                Edit CSS selectors
              </a>
            {/if}
          </div>
        {/if}
        {#if fetchContentError}
          <div
            role="alert"
            class="flex w-full flex-wrap items-center justify-between gap-2 rounded-none border px-3.5 py-2 text-xs"
            style="color: var(--fmm-warning-fg); border-color: color-mix(in oklch, var(--color-warning-500, #f59e0b) 35%, transparent); background: color-mix(in oklch, var(--color-warning-900, #78350f) 24%, transparent);"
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
                class="shrink-0"
              >
                <path
                  d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"
                /><line x1="12" y1="9" x2="12" y2="13" /><line
                  x1="12"
                  y1="17"
                  x2="12.01"
                  y2="17"
                />
              </svg>
              <span>{fetchContentError}</span>
            </span>
            {#if fetchContentUnauthorized}
              <a
                href={readerSignInHref}
                data-reader-signin
                class="btn preset-filled-primary-500 text-xs no-underline"
              >
                Sign in
              </a>
            {:else if parentFeedSelectorSettingsHref}
              <a
                href={parentFeedSelectorSettingsHref}
                class="shrink-0 font-medium underline underline-offset-2 transition-colors hover:opacity-85"
                style="color: var(--fmm-warning-fg);"
              >
                Edit CSS selectors
              </a>
            {/if}
          </div>
        {/if}
        {#if summarizeError}
          <div
            role="alert"
            data-summarize-error
            class="flex w-full flex-wrap items-center justify-between gap-3 rounded-none border px-3.5 py-2.5 text-xs"
            style="color: var(--fmm-error-fg); border-color: color-mix(in oklch, var(--color-error-400) 30%, transparent); background: color-mix(in oklch, var(--color-error-500) 12%, transparent);"
          >
            <span>{summarizeErrorDisplay}</span>
            <div class="flex flex-wrap items-center gap-2">
              {#if summarizeUnauthorized || summarizeErrorStatus === 401}
                <a
                  href={readerSignInHref}
                  class="btn btn-sm preset-tonal-surface no-underline"
                >
                  Sign in
                </a>
              {:else}
                {#if summarizeErrorStatus === 409}
                  <a
                    href="/settings/ai"
                    class="btn btn-sm preset-tonal-surface no-underline"
                  >
                    Open AI settings
                  </a>
                {/if}
                {#if summarizeRetryable && canManualSummarize}
                  <button
                    type="button"
                    data-retry-summarize
                    class="btn btn-sm preset-tonal-surface"
                    onclick={() =>
                      void summarizeArticle({ force: lastSummarizeForce })}
                  >
                    Retry
                  </button>
                {/if}
              {/if}
            </div>
          </div>
        {/if}
        {#if translateError}
          <div
            role="alert"
            data-translate-error
            class="flex w-full flex-wrap items-center justify-between gap-3 rounded-none border px-3.5 py-2.5 text-xs"
            style="color: var(--fmm-error-fg); border-color: color-mix(in oklch, var(--color-error-400) 30%, transparent); background: color-mix(in oklch, var(--color-error-500) 12%, transparent);"
          >
            <span>{translateErrorDisplay}</span>
            <div class="flex flex-wrap items-center gap-2">
              {#if translateUnauthorized || translateErrorStatus === 401}
                <a
                  href={readerSignInHref}
                  class="btn btn-sm preset-tonal-surface no-underline"
                >
                  Sign in
                </a>
              {:else}
                {#if translateErrorStatus === 409 || translateErrorStatus === 429}
                  <a
                    href="/settings/ai"
                    class="btn btn-sm preset-tonal-surface no-underline"
                  >
                    Open AI settings
                  </a>
                {/if}
                {#if translateRetryable && canManualTranslate}
                  <button
                    type="button"
                    data-retry-translate
                    class="btn btn-sm preset-tonal-surface"
                    onclick={() =>
                      void translateArticle({ force: lastTranslateForce })}
                  >
                    Retry
                  </button>
                {/if}
              {/if}
            </div>
          </div>
        {/if}
        {#if mode === 'archive' && pageData.archiveFailed && !archiveSnapshotConfirmed}
          <div
            role="status"
            class="flex w-full flex-wrap items-center justify-between gap-2 rounded-none border px-3.5 py-2 text-xs"
            style="color: var(--fmm-warning-fg); border-color: color-mix(in oklch, var(--color-warning-500, #f59e0b) 35%, transparent); background: color-mix(in oklch, var(--color-warning-900, #78350f) 24%, transparent);"
          >
            <span>
              Archived snapshot was unavailable or shorter than stored text;
              showing saved feed content instead.
            </span>
            {#if parentFeedSelectorSettingsHref}
              <a
                href={parentFeedSelectorSettingsHref}
                class="shrink-0 font-medium underline underline-offset-2 transition-colors hover:opacity-85"
                style="color: var(--fmm-warning-fg);"
              >
                Edit CSS selectors
              </a>
            {/if}
          </div>
        {/if}
      </div>

      {#if shouldShowHero()}
        <button
          bind:this={heroTriggerEl}
          type="button"
          class="group relative mt-3 block w-full overflow-hidden text-left"
          onclick={(event) => openLightbox(0, event.currentTarget)}
          aria-label="Open article image"
        >
          <img
            src={heroImageUrl}
            alt={articleImages[0]?.alt || `Illustration for ${article.title}`}
            class="h-64 w-full object-cover transition-transform duration-300 group-hover:scale-[1.01] md:h-80 cursor-zoom-in"
            decoding="async"
            fetchpriority="high"
            onerror={() => (heroImageBroken = true)}
          />
          <div
            class="pointer-events-none absolute inset-0 bg-gradient-to-t from-[var(--color-surface-950)] via-transparent to-transparent opacity-80"
          ></div>
        </button>
      {:else if showHero && typography.hideImages}
        <button
          type="button"
          class="article-image-placeholder mt-3"
          data-reader-image-placeholder="true"
          data-reader-hero-placeholder="true"
          data-tts-ignore=""
          onclick={revealHeroImage}
        >
          <span class="article-image-placeholder-label">Show image</span>
          <span class="article-image-placeholder-caption">
            {articleImages[0]?.alt || `Illustration for ${article.title}`}
          </span>
        </button>
      {/if}

      <div
        bind:this={readerArticleEl}
        data-reader-body
        lang={effectiveArticleLang}
        dir={effectiveArticleDir}
        class="px-4 pt-4 pb-8 md:p-8 md:pb-24"
        style="--reader-font-scale: {fontScale};"
      >
        <div class="mb-6">
          <div
            class="flex flex-wrap items-center gap-2 text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            {#if parentFeedHref}
              <a
                href={parentFeedHref}
                title={`Open ${article.feed_title || 'feed'} (F)`}
                class="inline-flex items-center gap-1.5 rounded-none border px-2.5 py-0.5 font-medium no-underline transition-colors hover:brightness-110"
                style="background: color-mix(in oklch, var(--color-primary-500) 15%, transparent); border-color: color-mix(in oklch, var(--color-primary-400) 28%, transparent); color: var(--color-primary-300);"
              >
                <span>{article.feed_title || 'Unknown Feed'}</span>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                  class="opacity-80"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
                <kbd
                  aria-hidden="true"
                  class="hidden rounded-none border px-1 py-0.5 font-mono text-[10px] leading-none sm:inline-block"
                  style="background: color-mix(in oklch, var(--color-primary-400) 15%, transparent); border-color: color-mix(in oklch, var(--color-primary-300) 25%, transparent); color: var(--color-primary-200);"
                >
                  F
                </kbd>
              </a>
            {:else}
              <span
                class="inline-flex items-center gap-1.5 px-2 py-0.5 font-medium"
                style="background: color-mix(in oklch, var(--color-primary-500) 10%, transparent); color: var(--color-primary-300); border-radius: 0;"
              >
                {article.feed_title || 'Unknown Feed'}
              </span>
            {/if}
            {#if article.author}
              {#if authorSearchHref}
                <a
                  href={authorSearchHref}
                  data-author-search-link
                  class="flex items-center gap-1 underline-offset-2 transition-colors hover:text-primary-400 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                  title={`More articles by ${article.author.trim()}`}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <path
                      d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"
                    /><circle cx="12" cy="7" r="4" />
                  </svg>
                  {#key `${article.id}:${article.author}`}
                    <span bind:this={readerAuthorEl}>{article.author}</span>
                  {/key}
                </a>
              {:else}
                <span class="flex items-center gap-1">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    aria-hidden="true"
                  >
                    <path
                      d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"
                    /><circle cx="12" cy="7" r="4" />
                  </svg>
                  {#key `${article.id}:${article.author}`}
                    <span bind:this={readerAuthorEl}>{article.author}</span>
                  {/key}
                </span>
              {/if}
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
                <rect x="3" y="4" width="18" height="18" rx="2" ry="2" /><line
                  x1="16"
                  y1="2"
                  x2="16"
                  y2="6"
                /><line x1="8" y1="2" x2="8" y2="6" /><line
                  x1="3"
                  y1="10"
                  x2="21"
                  y2="10"
                />
              </svg>
              {article.published_at
                ? new Date(article.published_at).toLocaleDateString(undefined, {
                    weekday: 'short',
                    year: 'numeric',
                    month: 'short',
                    day: 'numeric',
                  })
                : ''}
            </span>
            {#if readingTimeLabel}
              <span
                data-reading-time-cue
                class="flex items-center gap-1 tabular-nums"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="10" /><polyline
                    points="12 6 12 12 16 14"
                  />
                </svg>
                {readingTimeLabel}
              </span>
            {/if}
            {#if article.feed_site_url}
              <a
                href={article.feed_site_url}
                class="flex items-center gap-1 underline transition-colors hover:text-primary-400"
                target="_blank"
                rel="noopener noreferrer"
                referrerpolicy="no-referrer"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path
                    d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                  /><polyline points="15 3 21 3 21 9" /><line
                    x1="10"
                    y1="14"
                    x2="21"
                    y2="3"
                  />
                </svg>
                Visit Source
              </a>
            {/if}
            {#if discussionHref}
              <a
                href={discussionHref}
                class="flex items-center gap-1 underline transition-colors hover:text-primary-400"
                target="_blank"
                rel="noopener noreferrer"
                referrerpolicy="no-referrer"
                title="Open discussion (c)"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="12"
                  height="12"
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
                Discussion
              </a>
            {/if}
            {#if discoverableLinkedSite}
              <button
                type="button"
                class="flex items-center gap-1 underline transition-colors hover:text-primary-400"
                onclick={() => handleDiscoverLinkedSite()}
                title={`Find feed for ${discoverableLinkedSite.host}`}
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
                  <path d="M4 11a9 9 0 0 1 9 9" /><path
                    d="M4 4a16 16 0 0 1 16 16"
                  /><circle cx="5" cy="19" r="1" />
                </svg>
                Find feed for {discoverableLinkedSite.host}
              </button>
            {/if}
            {#if hasRevisionHistory}
              <span
                data-article-edited-badge
                class="reader-edited-badge inline-flex items-center gap-1 rounded-none border px-2 py-0.5 font-medium"
                title={editedFullTimestamp
                  ? `Updated ${editedFullTimestamp}${revisionCount > 1 ? ` (${revisionCount} edits)` : ''}`
                  : 'Article updated by publisher'}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="11"
                  height="11"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path
                    d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"
                  />
                </svg>
                <span>
                  Edited{editedDateLabel ? ` ${editedDateLabel}` : ''}
                </span>
              </span>
              {#if canShowArticleChanges}
                <button
                  type="button"
                  data-toggle-article-changes
                  data-no-reader-swipe
                  aria-pressed={isShowingArticleChanges}
                  class={[
                    'reader-diff-toggle inline-flex items-center gap-1 rounded-none border px-2 py-0.5 font-medium transition-colors',
                    { 'is-active': isShowingArticleChanges },
                  ]}
                  onclick={() => {
                    showTranslation = false;
                    showArticleChanges = !showArticleChanges;
                  }}
                >
                  {isShowingArticleChanges ? 'Hide changes' : 'Show changes'}
                </button>
              {/if}
            {/if}
          </div>
          {#key `${article.id}:${displayArticleTitle}:${Boolean(titleDiffTokens)}`}
            <h1
              bind:this={articleTitleEl}
              tabindex="-1"
              class="mt-3 font-bold leading-tight focus:outline-none"
              style="color: var(--fmm-ink); text-shadow: 0 2px 4px rgba(0,0,0,0.3); font-size: clamp({(
                1.5 * fontScale
              ).toFixed(3)}rem, 2.5vw, {(1.875 * fontScale).toFixed(3)}rem);"
            >
              {#if titleDiffTokens}
                {#each titleDiffTokens as token, index (index)}
                  {#if token.type === 'added'}
                    <ins class="reader-diff-added">{token.text}</ins>
                  {:else if token.type === 'removed'}
                    <del class="reader-diff-removed">{token.text}</del>
                  {:else}
                    {token.text}
                  {/if}
                {/each}
              {:else}
                {displayArticleTitle}
              {/if}
            </h1>
          {/key}
          <div
            class="mt-3"
            data-reader-tag-editor
            data-no-reader-swipe
            data-tts-ignore
          >
            <ArticleTagEditor
              bind:this={tagEditor}
              articleId={article.id}
              tags={readerUserTags}
              suggestions={readerAllTags}
              disabled={isOfflineReader}
              tagHrefBase="/saved"
              onClose={() => shortcutShell?.focusMainContent()}
              onTagsChange={(id, nextTags) => {
                if (article.id === id) {
                  const updatedTags = [...nextTags];
                  readerUserTags = updatedTags;
                  const merged = [...readerAllTags];
                  for (const tag of updatedTags) {
                    if (
                      !merged.some(
                        (existing) =>
                          existing.toLowerCase() === tag.toLowerCase(),
                      )
                    ) {
                      merged.push(tag);
                    }
                  }
                  readerAllTags = merged;
                  if (typeof window !== 'undefined' && !isOfflineReader) {
                    const snapshot = captureArticleSnapshot({
                      read,
                      saved,
                      hidden,
                      hideReason,
                      thumbsUp: liked,
                      boosted,
                      thumbsDown: disliked,
                      rejected: disliked,
                      readAt: read ? (article.read_at ?? null) : null,
                      explicitlyHidden,
                    });
                    snapshot.user_tags = updatedTags;
                    void cacheArticles(offlineScope(), [snapshot]).catch(
                      () => undefined,
                    );
                  }
                }
              }}
            />
          </div>
          <div
            class="mt-2.5"
            data-reader-note-editor
            data-no-reader-swipe
            data-tts-ignore
          >
            <ArticleNoteEditor
              bind:this={noteEditor}
              articleId={article.id}
              note={article.note === null ? '' : article.note}
              noteUpdatedAt={article.note_updated_at}
              disabled={isOfflineReader}
              hasAudioEnclosure={isAudioEnclosure}
              currentAudioTime={displayedAudioTime}
              audioDurationSeconds={enclosureDurationSeconds}
              onSeekAudio={handleAudioSeekTo}
              onEscape={() => shortcutShell?.focusMainContent()}
              onNoteChange={(id, nextNote, nextNoteUpdatedAt) => {
                if (article.id === id) {
                  readerNoteOverride = {
                    articleId: id,
                    note: nextNote,
                    updatedAt: nextNoteUpdatedAt,
                  };
                }
                void cacheReaderNote(id, nextNote, nextNoteUpdatedAt).catch(
                  () => undefined,
                );
              }}
            />
          </div>
        </div>

        <div
          class="sr-only"
          role="status"
          aria-live="polite"
          data-auto-hide-status
        >
          {attributionStatusAnnouncement}
        </div>
        <div
          class="sr-only"
          role="status"
          aria-live="polite"
          data-code-copy-status
        >
          {codeCopyStatusAnnouncement}
        </div>

        {#if siblingCoverage.length > 0}
          <section
            data-sibling-coverage
            data-no-reader-swipe
            data-tts-ignore
            aria-label="Also covered by"
            class="mb-6 rounded-none border px-3.5 py-2.5 text-xs"
            style="background: var(--fmm-surface); border-color: var(--fmm-rule); color: var(--fmm-ink-secondary);"
          >
            <div
              class="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em]"
              style="color: var(--fmm-ink-muted);"
            >
              Also covered by
            </div>
            <ul class="space-y-1.5">
              {#each siblingCoverage as sibling (sibling.id)}
                {const siblingHref = $derived(
                  buildReaderArticleHref(sibling.id, {
                    from: returnPath,
                    related: true,
                  }),
                )}
                {const siblingDateLabel = $derived(
                  sibling.published_at
                    ? new Date(sibling.published_at).toLocaleDateString(
                        undefined,
                        {
                          month: 'short',
                          day: 'numeric',
                        },
                      )
                    : '',
                )}
                <li class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex min-w-0 flex-1 items-center gap-2">
                    <a
                      href={siblingHref}
                      data-sveltekit-preload-data="false"
                      data-sveltekit-preload-code="false"
                      data-sibling-article-link={sibling.id}
                      class="inline-flex min-w-0 items-center gap-1.5 font-medium underline-offset-2 transition-colors hover:text-[var(--fmm-accent)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                      style="color: var(--fmm-ink);"
                      title={sibling.title || sibling.feed_title}
                    >
                      <span class="shrink-0" style="color: var(--fmm-accent);">
                        {sibling.feed_title || 'Unknown Feed'}
                      </span>
                      {#if sibling.title && sibling.title.trim() !== displayArticleTitle.trim()}
                        <span aria-hidden="true" class="opacity-50">·</span>
                        <span class="truncate font-normal opacity-85">
                          {sibling.title}
                        </span>
                      {/if}
                    </a>
                    {#if sibling.read}
                      <span
                        data-sibling-read-badge
                        class="shrink-0 text-[10px] font-medium"
                        style="color: var(--fmm-ink-muted);"
                      >
                        Read
                      </span>
                    {/if}
                    {#if siblingDateLabel}
                      <span
                        class="shrink-0 tabular-nums text-[10px]"
                        style="color: var(--fmm-ink-muted);"
                      >
                        {siblingDateLabel}
                      </span>
                    {/if}
                  </div>
                  {#if sibling.comments_url}
                    <a
                      href={sibling.comments_url}
                      data-sibling-discussion-link={sibling.id}
                      target="_blank"
                      rel="noopener noreferrer"
                      referrerpolicy="no-referrer"
                      class="inline-flex shrink-0 items-center gap-1 text-[11px] text-primary-300 underline-offset-2 hover:text-primary-200 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400"
                      aria-label="Discussion on {sibling.feed_title ||
                        'Unknown Feed'}"
                    >
                      Discussion
                    </a>
                  {/if}
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if showAutoHideAttributionBanner}
          <section
            bind:this={attributionBannerEl}
            data-auto-hide-banner
            data-no-reader-swipe
            data-tts-ignore
            aria-label="Auto-hidden notice"
            class="mb-6 flex flex-col justify-between gap-3 rounded-none border px-4 py-3.5 text-sm sm:flex-row sm:items-center"
            style="background: color-mix(in oklch, var(--color-warning-500) 10%, transparent); border-color: color-mix(in oklch, var(--color-warning-400) 35%, transparent);"
          >
            <div class="min-w-0 flex-1">
              <div
                class="flex items-center gap-2 font-semibold"
                style="color: var(--fmm-warning-fg);"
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
                  class="shrink-0"
                >
                  <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
                  <path
                    d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"
                  />
                  <path
                    d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"
                  />
                  <line x1="2" x2="22" y1="2" y2="22" />
                </svg>
                <h2>Auto-hidden by your preferences</h2>
              </div>
              <AutoHideAttribution
                features={matchedFeatures}
                {archivingPrefId}
                compact
                offline={isOfflineReader}
                showMemoryLink={false}
                onArchive={(feature, trigger) =>
                  void archivePreferenceFromReader(feature, trigger)}
              />
            </div>
            <div
              class="flex shrink-0 flex-row items-center justify-between gap-2 sm:flex-col sm:items-end sm:justify-center"
            >
              {#if canRestore}
                <button
                  bind:this={restoreStoryBannerButtonEl}
                  type="button"
                  data-auto-hide-restore
                  class="rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-3 py-1.5 text-xs font-semibold text-[var(--fmm-warning-fg)] transition-colors hover:bg-warning-500/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  aria-disabled={Boolean(pendingAction)}
                  aria-busy={pendingAction === 'hide'}
                  onclick={(event) =>
                    runGuardedButtonClick(event, Boolean(pendingAction), () => {
                      void restoreStoryFromAttributionBanner(
                        event.currentTarget,
                      );
                    })}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, Boolean(pendingAction));
                  }}
                >
                  {pendingAction === 'hide' ? 'Restoring…' : 'Restore story'}
                </button>
              {/if}
              <a
                bind:this={attributionMemoryLinkEl}
                href={attributionMemoryHref}
                class="whitespace-nowrap text-xs text-[var(--fmm-ink-muted)] no-underline transition-colors hover:text-warning-200 hover:underline focus-visible:rounded-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70"
              >
                Memory settings →
              </a>
            </div>
          </section>
        {/if}

        {#if resumeCheckpoint}
          <div
            bind:this={checkpointBannerEl}
            data-reading-checkpoint-banner
            data-no-reader-swipe
            data-tts-ignore
            role="region"
            aria-label="Reading checkpoint"
            class="mb-6 flex flex-wrap items-center justify-between gap-3 border px-4 py-3 text-sm"
            style="background: color-mix(in oklch, var(--color-primary-500) 8%, transparent); border-color: color-mix(in oklch, var(--color-primary-400) 24%, transparent); border-radius: 0;"
          >
            <div class="min-w-0 flex-1">
              <div
                class="font-semibold"
                style="color: var(--color-primary-200);"
              >
                Resume reading
              </div>
              <p
                class="mt-0.5 truncate text-xs"
                style="color: var(--fmm-ink-secondary);"
              >
                {#if resumeCheckpoint.headingText}
                  Saved at “{resumeCheckpoint.headingText}” ({Math.round(
                    resumeCheckpoint.ratio * 100,
                  )}%)
                {:else}
                  Saved at {Math.round(resumeCheckpoint.ratio * 100)}% through
                  article
                {/if}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <button
                type="button"
                data-resume-reading
                class="btn btn-sm preset-filled-primary-500"
                aria-label="Resume reading"
                onclick={resumeFromCheckpoint}
              >
                Resume
              </button>
              <button
                type="button"
                data-dismiss-reading-checkpoint
                class="btn btn-sm preset-tonal"
                aria-label="Dismiss reading checkpoint"
                onclick={dismissResumeCheckpoint}
              >
                Dismiss
              </button>
            </div>
          </div>
        {/if}

        {#if visibleAiSummary}
          <section
            data-ai-summary-card
            class="mb-6 border p-5"
            style="background: color-mix(in oklch, var(--color-secondary-500) 6%, transparent); border-color: color-mix(in oklch, var(--color-secondary-500) 15%, transparent); border-radius: 0;"
          >
            <div class="mb-2 flex items-center justify-between gap-3">
              <div
                class="flex items-center gap-2 text-sm font-semibold"
                style="color: var(--fmm-accent-secondary);"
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
                  <path
                    d="M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5"
                  /><path d="M8.5 8.5v.01" /><path d="M16 15.5v.01" /><path
                    d="M12 12v.01"
                  /><path d="M11 17v.01" /><path d="M7 14v.01" />
                </svg>
                AI Summary
              </div>
            </div>
            <div
              class="prose prose-sm prose-glass max-w-none leading-relaxed"
              style="color: color-mix(in oklch, var(--color-surface-100) 75%, transparent); font-size: {(
                fontScale * 0.875
              ).toFixed(3)}rem;"
            >
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              {@html formatContent(
                visibleAiSummary,
                primaryExternalHref,
                article.archive_url ?? undefined,
              )}
            </div>
          </section>
        {:else if summarizing}
          <div
            role="status"
            aria-live="polite"
            data-summarize-loading
            class="mb-6 flex items-center gap-2.5 border px-4 py-3 text-sm"
            style="background: color-mix(in oklch, var(--color-secondary-500) 6%, transparent); border-color: color-mix(in oklch, var(--color-secondary-500) 18%, transparent); color: var(--fmm-accent-secondary); border-radius: 0;"
          >
            <span
              class="inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"
              aria-hidden="true"
            ></span>
            <span>Generating AI summary…</span>
          </div>
        {:else if hasStaleSummaryAfterUpgrade}
          <div
            data-ai-summary-stale
            class="mb-6 flex flex-wrap items-center justify-between gap-3 border px-4 py-3 text-xs"
            style="background: color-mix(in oklch, var(--color-secondary-500) 6%, transparent); border-color: color-mix(in oklch, var(--color-secondary-500) 18%, transparent); color: var(--fmm-accent-secondary); border-radius: 0;"
          >
            <span>
              Full article text loaded. Regenerate the AI summary to cover the
              full body.
            </span>
            <button
              type="button"
              data-regenerate-summary
              class="btn btn-sm border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)]"
              style="border-color: color-mix(in oklch, var(--color-secondary-400) 35%, transparent); color: var(--fmm-accent-secondary);"
              onclick={() => void summarizeArticle({ force: true })}
            >
              Regenerate
            </button>
          </div>
        {/if}

        {#if hasOutline}
          <nav
            bind:this={outlineNavEl}
            aria-label="Table of contents"
            data-no-reader-swipe
            class="mb-6 border"
            style="overflow-anchor: none; background: var(--fmm-surface); border-color: var(--fmm-rule); border-radius: 0;"
          >
            <button
              bind:this={readerOutlineButton}
              type="button"
              class="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs font-semibold tracking-wide transition-colors hover:bg-[var(--fmm-surface-hover)]"
              style="color: var(--fmm-ink-secondary);"
              aria-expanded={outlineOpen}
              aria-controls="reader-outline-list"
              onclick={() => void toggleOutline(readerOutlineButton)}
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
                  class="rounded-none px-1.5 py-0.5 text-[11px] font-medium"
                  style="background: color-mix(in oklch, var(--color-surface-100) 8%, transparent); color: var(--fmm-ink-muted);"
                >
                  {outlineHeadings.length}
                </span>
              </span>
              <span class="flex items-center gap-2">
                <kbd
                  aria-hidden="true"
                  class="hidden rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-1.5 py-0.5 font-mono text-[11px] font-normal text-[var(--fmm-ink-muted)] sm:inline-block"
                  title="Press [ to toggle table of contents"
                >
                  [
                </kbd>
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
                  class="transition-transform duration-150 {outlineOpen
                    ? 'rotate-180'
                    : ''}"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </span>
            </button>

            {#if outlineOpen}
              <ol
                bind:this={readerOutlineList}
                id="reader-outline-list"
                class="max-h-60 scroll-mt-14 overflow-y-auto border-t px-2 py-2 text-sm"
                style="border-color: var(--fmm-rule);"
              >
                {#each outlineHeadings as heading (heading.id)}
                  {const isActive = $derived(activeHeadingId === heading.id)}
                  {const depth = $derived(
                    Math.max(0, heading.level - minOutlineHeadingLevel),
                  )}
                  <li>
                    <a
                      href={`#${heading.id}`}
                      onclick={(event) =>
                        handleOutlineLinkClick(event, heading.id)}
                      aria-current={isActive ? 'location' : undefined}
                      class="block truncate rounded-none border-l-2 py-1 pr-2.5 text-[13px] leading-snug no-underline transition-colors hover:bg-[var(--fmm-surface-hover)]"
                      style="padding-left: {(0.625 + depth * 0.875).toFixed(
                        3,
                      )}rem; border-color: {isActive
                        ? 'var(--color-primary-400)'
                        : 'transparent'}; color: {isActive
                        ? 'var(--color-primary-300)'
                        : 'var(--color-surface-200)'}; background: {isActive
                        ? 'color-mix(in oklch, var(--color-primary-500) 8%, transparent)'
                        : 'transparent'};"
                    >
                      {heading.text}
                    </a>
                  </li>
                {/each}
              </ol>
            {/if}
          </nav>
        {/if}

        {#if hasArticleLinks}
          <section
            bind:this={linksNavEl}
            aria-label="Links"
            data-reader-links-panel
            data-no-reader-swipe
            data-tts-ignore
            class="mb-6 border"
            style="overflow-anchor: none; background: var(--fmm-surface); border-color: var(--fmm-rule); border-radius: 0;"
          >
            <button
              bind:this={readerLinksButton}
              type="button"
              data-reader-links-toggle
              class="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs font-semibold tracking-wide transition-colors hover:bg-[var(--fmm-surface-hover)]"
              style="color: var(--fmm-ink-secondary);"
              aria-expanded={linksPanelOpen}
              aria-controls="reader-links-list"
              onclick={toggleLinksPanel}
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
                  <path
                    d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
                  />
                  <path
                    d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
                  />
                </svg>
                <span>Links</span>
                <span
                  data-reader-links-count
                  class="rounded-none px-1.5 py-0.5 text-[11px] font-medium"
                  style="background: color-mix(in oklch, var(--color-surface-100) 8%, transparent); color: var(--fmm-ink-muted);"
                >
                  {articleLinks.length}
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
                class="transition-transform duration-150 {linksPanelOpen
                  ? 'rotate-180'
                  : ''}"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>

            {#if linksPanelOpen}
              <ul
                id="reader-links-list"
                class="max-h-72 scroll-mt-14 divide-y overflow-y-auto border-t text-sm"
                style="border-color: var(--fmm-rule); --tw-divide-opacity: 1;"
              >
                {#each articleLinks as link (link.normalizedUrl)}
                  {const saveState = $derived(
                    linkSaveStates[link.normalizedUrl],
                  )}
                  <li
                    data-reader-link-row
                    class="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                    style="border-color: var(--fmm-rule);"
                  >
                    <div class="min-w-0 flex-1">
                      <a
                        href={link.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-reader-link-external
                        class="inline-flex max-w-full items-center gap-1.5 text-[13px] font-medium leading-snug no-underline hover:underline"
                        style="color: var(--fmm-ink);"
                      >
                        <span class="truncate">{link.label}</span>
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
                          class="shrink-0 opacity-60"
                        >
                          <path d="M15 3h6v6" />
                          <path d="M10 14 21 3" />
                          <path
                            d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                          />
                        </svg>
                      </a>
                      <div
                        data-reader-link-host
                        class="truncate text-[11px]"
                        style="color: var(--fmm-ink-muted);"
                      >
                        {link.host}
                      </div>
                      {#if saveState?.kind === 'error'}
                        <p
                          data-reader-link-error
                          role="alert"
                          class="mt-1 text-xs"
                          style="color: var(--fmm-error-fg);"
                        >
                          {saveState.message}
                        </p>
                      {/if}
                    </div>

                    <div class="flex shrink-0 items-center gap-2">
                      {#if saveState?.kind === 'saved' || saveState?.kind === 'duplicate'}
                        <span
                          data-reader-link-status={saveState.kind}
                          role="status"
                          aria-live="polite"
                          class="text-xs font-medium"
                          style="color: {saveState.kind === 'duplicate'
                            ? 'var(--fmm-accent-fg)'
                            : 'var(--fmm-success-fg)'};"
                        >
                          {saveState.kind === 'duplicate'
                            ? 'Already saved'
                            : 'Saved'}
                        </span>
                        <a
                          href={`/articles/${saveState.articleId}`}
                          data-reader-link-open-saved
                          class="text-xs font-medium underline underline-offset-2 hover:opacity-80"
                          style="color: var(--fmm-ink-secondary);"
                        >
                          Open
                        </a>
                      {:else}
                        <button
                          type="button"
                          data-reader-link-save
                          aria-disabled={saveState?.kind === 'saving'}
                          aria-busy={saveState?.kind === 'saving'}
                          class="btn btn-sm border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] aria-disabled:opacity-60"
                          style="border-color: var(--fmm-rule); color: var(--fmm-ink-secondary); border-radius: 0;"
                          onclick={(event) =>
                            void saveReaderLink(link, event.currentTarget)}
                        >
                          {saveState?.kind === 'saving'
                            ? 'Saving...'
                            : 'Save page'}
                        </button>
                      {/if}
                    </div>
                  </li>
                {/each}
              </ul>
            {/if}
          </section>
        {/if}

        {#if resolvedEnclosure}
          <section
            id="reader-enclosure-player"
            data-tts-ignore
            data-no-reader-swipe
            aria-label={resolvedEnclosure.kind === 'video'
              ? 'Attached video'
              : 'Attached audio'}
            class="mb-6 rounded-none border p-4"
            style="border-color: var(--fmm-rule); background: var(--fmm-surface);"
          >
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div
                class="flex items-center gap-2 text-xs font-medium tracking-wide uppercase"
                style="color: var(--fmm-ink-secondary);"
              >
                {#if resolvedEnclosure.kind === 'video'}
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
                    style="color: var(--color-primary-400);"
                  >
                    <path
                      d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"
                    />
                    <rect x="2" y="6" width="14" height="12" rx="2" />
                  </svg>
                  <span>Attached video</span>
                {:else}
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
                    style="color: var(--color-primary-400);"
                  >
                    <path
                      d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"
                    />
                  </svg>
                  <span>Attached audio</span>
                {/if}
                {#if enclosureDurationLabel}
                  <span aria-hidden="true" class="opacity-60">·</span>
                  <span
                    id="reader-enclosure-duration"
                    class="tabular-nums normal-case"
                  >
                    {enclosureDurationLabel}
                  </span>
                {/if}
              </div>

              <a
                href={resolvedEnclosure.url}
                target="_blank"
                rel="noopener noreferrer"
                download
                class="inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs font-medium no-underline transition-colors hover:bg-[var(--fmm-surface-hover)]"
                style="border-color: var(--fmm-rule); color: var(--color-primary-300);"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
                <span>
                  Download{enclosureSizeLabel ? ` (${enclosureSizeLabel})` : ''}
                </span>
              </a>
            </div>

            {#if isOfflineReader}
              <p
                id="reader-enclosure-offline-hint"
                class="mb-3 text-xs leading-snug text-[var(--fmm-ink-muted)]"
              >
                Streaming {resolvedEnclosure.kind} requires a connection — media files
                are not cached offline. Use the download link when you’re back online.
              </p>
            {/if}

            {#if resolvedEnclosure.kind === 'video'}
              {#key activeEnclosureKey}
                <!-- svelte-ignore a11y_media_has_caption -->
                <video
                  bind:this={enclosureMediaEl}
                  controls
                  preload="none"
                  playsinline
                  class="max-h-[70vh] w-full rounded-none bg-black"
                  src={resolvedEnclosure.url}
                  onloadedmetadata={handleEnclosureLoadedMetadata}
                  onplay={handleEnclosurePlay}
                  ontimeupdate={handleEnclosureTimeUpdate}
                  onpause={handleEnclosurePauseOrSeeked}
                  onseeked={handleEnclosurePauseOrSeeked}
                  onended={handleEnclosureEnded}
                  onerror={() => {
                    enclosurePlaybackErrorUrl = resolvedEnclosure.url;
                  }}
                  onloadeddata={() => {
                    if (enclosurePlaybackErrorUrl === resolvedEnclosure.url) {
                      enclosurePlaybackErrorUrl = null;
                    }
                  }}
                  oncanplay={() => {
                    if (enclosurePlaybackErrorUrl === resolvedEnclosure.url) {
                      enclosurePlaybackErrorUrl = null;
                    }
                  }}
                ></video>
              {/key}
            {:else}
              <div
                id="reader-enclosure-audio-bar"
                data-enclosure-url={resolvedEnclosure.url}
                class="flex flex-wrap items-center gap-3 rounded-none border px-3 py-2.5"
                style="border-color: var(--fmm-rule); background: var(--fmm-surface);"
              >
                <button
                  id="reader-enclosure-play-toggle"
                  type="button"
                  class="reader-enclosure-control inline-flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-none border transition-colors hover:bg-primary-500/30 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400"
                  style="border-color: color-mix(in oklch, var(--color-primary-400) 40%, transparent); background: color-mix(in oklch, var(--color-primary-500) 20%, transparent); color: var(--color-primary-200);"
                  aria-label={isCurrentAudioPlaying
                    ? 'Pause audio'
                    : 'Play audio'}
                  onclick={handleAudioPlayToggle}
                >
                  {#if isCurrentAudioPlaying}
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <rect x="6" y="4" width="4" height="16" rx="1" />
                      <rect x="14" y="4" width="4" height="16" rx="1" />
                    </svg>
                  {:else}
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <polygon points="6 4 20 12 6 20 6 4" />
                    </svg>
                  {/if}
                </button>

                <div class="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    class="shrink-0 text-xs tabular-nums text-[var(--fmm-ink-muted)]"
                  >
                    {formatAudioTime(displayedAudioTime)}
                  </span>
                  <input
                    id="reader-enclosure-seek"
                    type="range"
                    min="0"
                    max={displayedAudioDuration}
                    step="1"
                    value={displayedAudioDuration > 0
                      ? Math.min(
                          displayedAudioDuration,
                          Math.max(0, displayedAudioTime),
                        )
                      : 0}
                    disabled={isOfflineReader ||
                      !isCurrentAudioMetadataReady ||
                      displayedAudioDuration <= 0}
                    aria-label="Seek audio"
                    class="w-full min-w-0 accent-primary-400 disabled:cursor-not-allowed disabled:opacity-45"
                    oninput={handleAudioSeekInput}
                  />
                  <span
                    class="shrink-0 text-xs tabular-nums text-[var(--fmm-ink-muted)]"
                  >
                    {displayedAudioDuration > 0
                      ? formatAudioTime(displayedAudioDuration)
                      : '--:--'}
                  </span>
                </div>

                <div class="flex shrink-0 items-center gap-2">
                  <button
                    id="reader-enclosure-play-next"
                    type="button"
                    class="reader-enclosure-control inline-flex min-h-8 items-center justify-center rounded-none border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400"
                    style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                    aria-label={`Play next: ${article.title}`}
                    onclick={() => handleAudioEnqueue('next')}
                  >
                    Play next
                  </button>
                  <button
                    id="reader-enclosure-add-up-next"
                    type="button"
                    class="reader-enclosure-control inline-flex min-h-8 items-center justify-center rounded-none border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400"
                    style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                    aria-label={`Add to Up Next: ${article.title}`}
                    onclick={() => handleAudioEnqueue('last')}
                  >
                    Add to Up Next
                  </button>
                </div>
              </div>
            {/if}

            <div
              id="reader-enclosure-controls"
              class="mt-3 flex flex-wrap items-center justify-between gap-2"
            >
              <div class="flex flex-wrap items-center gap-2">
                <button
                  id="reader-enclosure-skip-back"
                  type="button"
                  disabled={isOfflineReader || !isEnclosureSkipReady}
                  class="reader-enclosure-control inline-flex min-h-8 items-center justify-center rounded-none border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400 disabled:cursor-not-allowed disabled:opacity-45"
                  style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                  aria-label="Skip back 15 seconds"
                  onclick={() => seekEnclosureBy(-15)}
                >
                  -15s
                </button>
                <button
                  id="reader-enclosure-skip-forward"
                  type="button"
                  disabled={isOfflineReader || !isEnclosureSkipReady}
                  class="reader-enclosure-control inline-flex min-h-8 items-center justify-center rounded-none border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400 disabled:cursor-not-allowed disabled:opacity-45"
                  style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                  aria-label="Skip forward 30 seconds"
                  onclick={() => seekEnclosureBy(30)}
                >
                  +30s
                </button>
                {#if isAudioEnclosure && !isOfflineReader}
                  <button
                    id="reader-enclosure-bookmark-timestamp"
                    type="button"
                    disabled={article.note === undefined}
                    class="reader-enclosure-control inline-flex min-h-8 items-center justify-center gap-1 rounded-none border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400 disabled:cursor-not-allowed disabled:opacity-45"
                    style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                    aria-label={`Bookmark timestamp ${formatAudioTime(displayedAudioTime)} in note`}
                    onclick={() => void handleBookmarkAudioTimestamp()}
                  >
                    Bookmark {formatAudioTime(displayedAudioTime)}
                  </button>
                {/if}
              </div>

              <div class="flex flex-wrap items-center gap-2">
                {#if isCurrentAudioActive && rootAudioState.sleepTimerMode !== 'off'}
                  <span
                    id="reader-enclosure-sleep-status"
                    class="inline-flex min-h-8 items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs font-medium tabular-nums"
                    style="border-color: var(--fmm-rule); color: var(--fmm-accent-fg); background: var(--fmm-surface-active);"
                  >
                    Sleep:
                    {rootAudioState.sleepTimerMode === 'duration'
                      ? formatAudioTime(
                          rootAudioState.sleepTimerRemainingSeconds ?? 0,
                        )
                      : 'End of episode'}
                  </span>
                {/if}

                <label
                  class="inline-flex items-center gap-2 text-xs text-[var(--fmm-ink-muted)]"
                >
                  <span>Speed</span>
                  <select
                    id="reader-enclosure-speed"
                    aria-label="Playback speed"
                    {@attach fromAction(syncSelectElementValue, () => ({
                      value: String(activeEnclosurePlaybackRate),
                      count: ENCLOSURE_PLAYBACK_RATES.length,
                    }))}
                    onchange={(event) => {
                      const parsed = Number(event.currentTarget.value);
                      const matched = ENCLOSURE_PLAYBACK_RATES.find(
                        (rate) => rate === parsed,
                      );
                      if (matched !== undefined) {
                        applyEnclosurePlaybackRate(matched);
                      }
                    }}
                    class="reader-enclosure-control min-h-8 rounded-none border bg-[var(--fmm-surface)] px-2 py-1 text-xs font-medium tabular-nums text-[var(--fmm-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary-400"
                    style="border-color: var(--fmm-rule);"
                  >
                    {#each ENCLOSURE_PLAYBACK_RATES as rate (rate)}
                      <option
                        value={String(rate)}
                        selected={activeEnclosurePlaybackRate === rate}
                      >
                        {rate}x
                      </option>
                    {/each}
                  </select>
                </label>
              </div>
            </div>

            {#if isAudioEnclosure && podcastChapters.length > 0}
              <div
                id="reader-enclosure-chapters"
                class="mt-3 border-t pt-3"
                style="border-color: var(--fmm-rule);"
              >
                <button
                  id="reader-enclosure-chapters-toggle"
                  type="button"
                  aria-expanded={chaptersExpanded}
                  aria-controls="reader-enclosure-chapters-list"
                  class="flex w-full items-center justify-between gap-2 rounded-none px-1 py-1 text-left text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                  style="color: var(--fmm-ink);"
                  onclick={() => {
                    chaptersExpanded = !chaptersExpanded;
                  }}
                >
                  <span class="flex min-w-0 items-center gap-2">
                    <span
                      class="shrink-0 uppercase tracking-wide"
                      style="color: var(--fmm-ink-secondary);"
                    >
                      Chapters ({podcastChapters.length})
                    </span>
                    {#if activeChapter && !chaptersExpanded}
                      <span aria-hidden="true" class="opacity-50">·</span>
                      <span
                        class="truncate text-[var(--fmm-ink-muted)]"
                        title={activeChapter.title}
                      >
                        {activeChapter.title}
                      </span>
                    {/if}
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
                    class="shrink-0 transition-transform"
                    style="color: var(--fmm-ink-muted); transform: rotate({chaptersExpanded
                      ? '180deg'
                      : '0deg'});"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>

                {#if chaptersExpanded}
                  <ol
                    id="reader-enclosure-chapters-list"
                    class="mt-2 max-h-64 space-y-1 overflow-y-auto pr-0.5"
                  >
                    {#each podcastChapters as chapter, index (`${chapter.startTime}:${index}`)}
                      {const isActiveChapter = $derived(
                        index === activeChapterIndex,
                      )}
                      <li class="flex items-center gap-1.5">
                        <button
                          type="button"
                          class={[
                            'reader-chapter-row flex min-w-0 flex-1 items-center gap-2.5 rounded-none border px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]',
                            { 'is-active': isActiveChapter },
                          ]}
                          aria-current={isActiveChapter ? 'true' : undefined}
                          aria-label="Jump to {chapter.title} ({formatAudioTime(
                            chapter.startTime,
                          )})"
                          onclick={() => handleAudioSeekTo(chapter.startTime)}
                        >
                          <span
                            class="shrink-0 font-mono text-[11px] tabular-nums"
                            style="color: {isActiveChapter
                              ? 'var(--fmm-accent-fg)'
                              : 'var(--fmm-ink-muted)'};"
                          >
                            {formatAudioTime(chapter.startTime)}
                          </span>
                          <span class="min-w-0 flex-1 truncate">
                            {chapter.title}
                          </span>
                          {#if isActiveChapter && isCurrentAudioPlaying}
                            <span
                              class="shrink-0 text-[10px] font-semibold uppercase tracking-wide"
                              style="color: var(--fmm-accent-fg);"
                            >
                              Playing
                            </span>
                          {/if}
                        </button>
                        {#if chapter.url}
                          <a
                            href={chapter.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label="Open chapter link for {chapter.title}"
                            class="reader-chapter-link inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-none border transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                            style="border-color: var(--fmm-rule); color: var(--fmm-ink-muted);"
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
                              <path
                                d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                              />
                              <polyline points="15 3 21 3 21 9" />
                              <line x1="10" y1="14" x2="21" y2="3" />
                            </svg>
                          </a>
                        {/if}
                      </li>
                    {/each}
                  </ol>
                {/if}
              </div>
            {/if}

            {#if isAudioEnclosure && transcriptSourceUrl}
              <div
                id="reader-enclosure-transcript"
                class="mt-3 border-t pt-3"
                style="border-color: var(--fmm-rule);"
              >
                <button
                  bind:this={transcriptToggleEl}
                  id="reader-enclosure-transcript-toggle"
                  type="button"
                  aria-expanded={transcriptExpanded}
                  aria-controls={transcriptExpanded
                    ? 'reader-enclosure-transcript-panel'
                    : undefined}
                  class="flex w-full items-center justify-between gap-2 rounded-none px-1 py-1 text-left text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                  style="color: var(--fmm-ink);"
                  onclick={handleToggleTranscript}
                >
                  <span
                    class="shrink-0 uppercase tracking-wide"
                    style="color: var(--fmm-ink-secondary);"
                  >
                    {#if podcastTranscript}
                      {`Transcript (${podcastTranscript.cues.length} ${podcastTranscript.cues.length === 1 ? 'cue' : 'cues'})`}
                    {:else}
                      Transcript
                    {/if}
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
                    class="shrink-0 transition-transform"
                    style="color: var(--fmm-ink-muted); transform: rotate({transcriptExpanded
                      ? '180deg'
                      : '0deg'});"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>

                {#if transcriptExpanded}
                  <div
                    id="reader-enclosure-transcript-panel"
                    class="mt-2 border-t pt-2"
                    style="border-color: var(--fmm-rule);"
                  >
                    {#if transcriptLoading}
                      <p
                        id="reader-enclosure-transcript-loading"
                        role="status"
                        class="px-1 py-2 text-xs"
                        style="color: var(--fmm-ink-muted);"
                      >
                        Loading transcript...
                      </p>
                    {:else if transcriptError}
                      <div
                        id="reader-enclosure-transcript-error"
                        role="alert"
                        class="flex flex-wrap items-center justify-between gap-2 px-1 py-1.5 text-xs"
                        style="color: var(--fmm-ink-secondary);"
                      >
                        <span>{transcriptError}</span>
                        <button
                          bind:this={transcriptRetryButtonEl}
                          id="reader-enclosure-transcript-retry"
                          type="button"
                          class="rounded-none border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                          style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                          onclick={(event) =>
                            loadPodcastTranscript(true, event.currentTarget)}
                        >
                          Retry
                        </button>
                      </div>
                    {:else if !podcastTranscript || podcastTranscript.cues.length === 0}
                      <p
                        id="reader-enclosure-transcript-empty"
                        class="px-1 py-2 text-xs"
                        style="color: var(--fmm-ink-muted);"
                      >
                        No transcript cues available.
                      </p>
                    {:else}
                      <div class="mb-2 flex items-center justify-between gap-3">
                        <input
                          bind:this={transcriptSearchInputEl}
                          id="reader-enclosure-transcript-search"
                          type="search"
                          bind:value={transcriptSearchQuery}
                          placeholder="Search transcript..."
                          aria-label="Search transcript"
                          class="min-w-0 flex-1 rounded-none border bg-transparent px-2.5 py-1 text-xs focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]"
                          style="border-color: var(--fmm-rule); color: var(--fmm-ink);"
                        />
                        <span
                          id="reader-enclosure-transcript-match-count"
                          role="status"
                          class="shrink-0 font-mono text-[11px] tabular-nums"
                          style="color: var(--fmm-ink-muted);"
                        >
                          {#if normalizedTranscriptQuery}
                            {`${filteredTranscriptCues.length} ${filteredTranscriptCues.length === 1 ? 'match' : 'matches'}`}
                          {/if}
                        </span>
                      </div>

                      {#if filteredTranscriptCues.length === 0}
                        <p
                          id="reader-enclosure-transcript-no-matches"
                          class="border-t px-1 py-3 text-xs"
                          style="border-color: var(--fmm-rule); color: var(--fmm-ink-muted);"
                        >
                          No matching transcript lines.
                        </p>
                      {:else}
                        <ol
                          id="reader-enclosure-transcript-list"
                          class="max-h-[260px] divide-y overflow-y-auto border-t pr-0.5"
                          style="border-color: var(--fmm-rule); --tw-divide-color: var(--fmm-rule);"
                        >
                          {#each filteredTranscriptCues as entry (`${entry.cue.startTime ?? 'u'}:${entry.index}`)}
                            {const cue = $derived(entry.cue)}
                            {const isActiveCue = $derived(
                              podcastTranscript.timed &&
                                entry.index === activeTranscriptCueIndex,
                            )}
                            <li style="border-color: var(--fmm-rule);">
                              {#if cue.startTime !== null}
                                {const cueStartTime = $derived(cue.startTime)}
                                <button
                                  type="button"
                                  class={[
                                    'reader-transcript-row flex w-full items-baseline gap-3 rounded-none px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fmm-focus-ring)]',
                                    { 'is-active': isActiveCue },
                                  ]}
                                  aria-current={isActiveCue
                                    ? 'true'
                                    : undefined}
                                  onclick={() =>
                                    handleAudioSeekTo(cueStartTime)}
                                >
                                  <span
                                    class="shrink-0 font-mono text-[11px] tabular-nums"
                                    style="color: {isActiveCue
                                      ? 'var(--fmm-accent-fg)'
                                      : 'var(--fmm-ink-muted)'};"
                                  >
                                    {formatAudioTime(cueStartTime)}
                                  </span>
                                  <span
                                    class="min-w-0 flex-1 break-words [overflow-wrap:anywhere] leading-relaxed"
                                  >
                                    {#if cue.speaker}
                                      <strong class="mr-1 font-semibold">
                                        {cue.speaker}:
                                      </strong>
                                    {/if}
                                    {cue.text}
                                  </span>
                                  {#if isActiveCue && isCurrentAudioPlaying}
                                    <span
                                      class="shrink-0 text-[10px] font-semibold uppercase tracking-wide"
                                      style="color: var(--fmm-accent-fg);"
                                    >
                                      Playing
                                    </span>
                                  {/if}
                                </button>
                              {:else}
                                <div
                                  class="reader-transcript-row flex w-full items-baseline gap-3 px-2.5 py-2 text-left text-xs"
                                >
                                  <span
                                    class="min-w-0 flex-1 break-words [overflow-wrap:anywhere] leading-relaxed"
                                  >
                                    {#if cue.speaker}
                                      <strong class="mr-1 font-semibold">
                                        {cue.speaker}:
                                      </strong>
                                    {/if}
                                    {cue.text}
                                  </span>
                                </div>
                              {/if}
                            </li>
                          {/each}
                        </ol>
                      {/if}
                    {/if}
                  </div>
                {/if}
              </div>
            {/if}

            {#if hasEnclosurePlaybackError}
              <p
                id="reader-enclosure-playback-error"
                role="alert"
                class="mt-3 text-xs leading-snug text-[var(--fmm-error-fg)]"
              >
                {#if isAudioEnclosure && audioPlaybackErrorMessage}
                  {audioPlaybackErrorMessage}
                {:else if isOfflineReader}
                  Unable to play this {resolvedEnclosure.kind} while offline. Reconnect
                  and try again, or use the download link when online.
                {:else}
                  Unable to load this {resolvedEnclosure.kind}. Check your
                  connection and try again, or use the download link.
                {/if}
              </p>
            {/if}
          </section>
        {/if}

        {#if showFeedCommentaryCallout}
          <details
            bind:open={feedCommentaryOpen}
            class="reader-feed-commentary mb-6 rounded-none border"
            data-feed-commentary-callout
            data-tts-ignore
          >
            <summary
              class="reader-feed-commentary-summary flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs select-none"
              data-feed-commentary-summary
            >
              <span class="flex min-w-0 items-center gap-2">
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
                  class="reader-feed-commentary-chevron shrink-0"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
                <span class="reader-feed-commentary-title font-semibold">
                  Feed author's note
                </span>
                {#if article.feed_title?.trim()}
                  <span
                    class="reader-feed-commentary-feed truncate rounded-none px-1.5 py-0.5 text-[11px] font-medium"
                    data-feed-commentary-feed-title
                  >
                    {article.feed_title.trim()}
                  </span>
                {/if}
              </span>
              {#if feedPermalinkHref}
                <a
                  href={feedPermalinkHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="reader-feed-commentary-permalink inline-flex shrink-0 items-center gap-1 rounded-none px-2 py-0.5 text-[11px] font-medium no-underline transition-colors"
                  data-feed-commentary-permalink
                  onclick={(event) => event.stopPropagation()}
                >
                  <span>Feed post</span>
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
                    <path d="M15 3h6v6" />
                    <path d="M10 14 21 3" />
                    <path
                      d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                    />
                  </svg>
                </a>
              {/if}
            </summary>
            <div
              class="reader-feed-commentary-body prose prose-sm prose-glass max-w-none min-w-0 overflow-x-auto break-words border-t px-4 py-3.5 leading-relaxed"
              data-feed-commentary-body
              lang={resolvedArticleLang}
              dir="auto"
              style="--reader-font-scale: {readerTypographyVars[
                '--reader-font-scale'
              ]}; --reader-font-family: {readerTypographyVars[
                '--reader-font-family'
              ]}; --reader-line-height: {readerTypographyVars[
                '--reader-line-height'
              ]}; font-size: {(fontScale * 0.975).toFixed(3)}rem;"
            >
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              {@html renderedFeedCommentary}
            </div>
          </details>
        {/if}

        {#if isShowingTranslation && activeTranslation}
          <div
            role="status"
            data-translation-banner
            data-tts-ignore
            dir="ltr"
            class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-none border px-3.5 py-2 text-xs"
            style="color: var(--color-primary-200); border-color: color-mix(in oklch, var(--color-primary-400) 28%, transparent); background: color-mix(in oklch, var(--color-primary-500) 10%, transparent);"
          >
            <span>
              {#if translationSourceLabel}
                Translated from <strong>{translationSourceLabel}</strong> to
                <strong>{translationTargetLabel}</strong>
              {:else}
                Translated to <strong>{translationTargetLabel}</strong>
              {/if}
            </span>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-translation-show-original
                class="btn btn-sm preset-tonal-surface"
                onclick={() => {
                  showTranslation = false;
                }}
              >
                Show original
              </button>
              <button
                type="button"
                data-translation-retranslate
                class="btn btn-sm preset-outlined-surface-300-700"
                aria-disabled={translating}
                aria-busy={translating}
                onclick={(event) =>
                  runGuardedButtonClick(event, translating, () => {
                    void translateArticle({ force: true });
                  })}
                onkeydown={(event) => {
                  guardAriaDisabledKeydown(event, translating);
                }}
              >
                Retranslate
              </button>
            </div>
          </div>
        {/if}

        <div
          id="reader-article-panel"
          role={showSourceSwitcher ? 'tabpanel' : undefined}
          aria-labelledby={showSourceSwitcher
            ? `reader-source-tab-${activeContentSource}`
            : undefined}
          class="prose prose-glass max-w-none min-w-0 overflow-x-auto break-words"
          data-hide-images={typography.hideImages ? 'true' : undefined}
          bind:this={articleContentEl}
          lang={effectiveArticleLang}
          dir={effectiveArticleDir}
          style="--reader-font-scale: {readerTypographyVars[
            '--reader-font-scale'
          ]}; --reader-font-family: {readerTypographyVars[
            '--reader-font-family'
          ]}; --reader-line-height: {readerTypographyVars[
            '--reader-line-height'
          ]}; font-size: {(fontScale * 1.125).toFixed(3)}rem;"
        >
          {#if isShowingTranslation && activeTranslation}
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html `<!--s-->${renderedArticleContent}<!--e-->`}
          {:else if isShowingArticleChanges && bodyDiffParagraphs}
            <div class="reader-diff-view" data-article-diff-body>
              <div class="reader-diff-banner" data-tts-ignore>
                <span>
                  Showing changes from previous version{editedFullTimestamp
                    ? ` (${editedFullTimestamp})`
                    : ''}
                </span>
                <span class="reader-diff-legend" aria-hidden="true">
                  <ins class="reader-diff-added">Added</ins>
                  <del class="reader-diff-removed">Removed</del>
                </span>
              </div>
              {#if bodyDiffParagraphs.length > 0}
                {#each bodyDiffParagraphs as paragraph, paragraphIndex (paragraphIndex)}
                  <p class="reader-diff-paragraph">
                    {#each paragraph.tokens as token, tokenIndex (tokenIndex)}
                      {#if token.type === 'added'}
                        <ins class="reader-diff-added">{token.text}</ins>
                      {:else if token.type === 'removed'}
                        <del class="reader-diff-removed">{token.text}</del>
                      {:else}
                        {token.text}
                      {/if}
                    {/each}
                  </p>
                {/each}
              {:else}
                <p
                  data-tts-ignore
                  class="italic"
                  style="color: var(--fmm-ink-muted);"
                >
                  No body text changes detected.
                </p>
              {/if}
            </div>
          {:else if activeBodyContent}
            <!-- Comment sentinels keep Svelte's block boundaries intact when
              highlights wrap or split a first/last top-level text node. -->
            <!-- eslint-disable-next-line svelte/no-at-html-tags -->
            {@html `<!--s-->${renderedArticleContent}<!--e-->`}
          {:else if article.summary}
            <div class="leading-relaxed">
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              {@html `<!--s-->${renderedSummaryFallback}<!--e-->`}
            </div>
          {:else}
            <p
              data-tts-ignore
              class="italic"
              style="color: var(--fmm-ink-muted);"
            >
              No content available.
            </p>
          {/if}
        </div>

        {#if unanchoredHighlights.length > 0}
          <section
            class="reader-unanchored-highlights"
            data-unanchored-highlights
            data-tts-ignore
            aria-label="Unanchored highlights"
          >
            <div class="reader-unanchored-highlights-header">
              <h2 class="reader-unanchored-highlights-title">
                Unanchored highlights ({unanchoredHighlights.length})
              </h2>
              <p class="reader-unanchored-highlights-hint">
                Saved on another view of this article and not matched in the
                active text.
              </p>
            </div>
            <ul class="reader-unanchored-highlights-list">
              {#each unanchoredHighlights as hl (hl.id)}
                <li
                  class="reader-unanchored-highlight-item"
                  data-unanchored-highlight-id={hl.id}
                >
                  <blockquote class="reader-unanchored-highlight-quote">
                    {hl.quoteText}
                  </blockquote>
                  {#if editingUnanchoredId === hl.id}
                    <div class="reader-highlight-editor-inline">
                      <textarea
                        class="reader-highlight-note-input"
                        data-unanchored-note-input
                        bind:value={unanchoredNoteDraft}
                        maxlength={MAX_HIGHLIGHT_NOTE_LENGTH}
                        rows="2"
                        placeholder="Add a short note (optional)..."
                        aria-label="Highlight note"></textarea>
                      <div class="reader-highlight-actions">
                        <button
                          type="button"
                          class="reader-selection-popover-btn reader-selection-popover-btn-primary"
                          data-unanchored-save-note
                          disabled={highlightSaving || isOfflineReader}
                          onclick={() => void saveUnanchoredNote(hl.id)}
                        >
                          Save note
                        </button>
                        <button
                          type="button"
                          class="reader-selection-popover-btn"
                          onclick={() => {
                            editingUnanchoredId = null;
                            unanchoredNoteDraft = '';
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  {:else}
                    {#if hl.note}
                      <p
                        class="reader-unanchored-highlight-note"
                        data-unanchored-highlight-note
                      >
                        {hl.note}
                      </p>
                    {/if}
                    <div class="reader-highlight-actions">
                      <button
                        type="button"
                        class="reader-selection-popover-btn"
                        data-unanchored-edit-note
                        disabled={highlightSaving || isOfflineReader}
                        onclick={() => {
                          if (isOfflineReader) return;
                          editingUnanchoredId = hl.id;
                          unanchoredNoteDraft = hl.note;
                        }}
                      >
                        {hl.note ? 'Edit note' : 'Add note'}
                      </button>
                      <button
                        type="button"
                        class="reader-selection-popover-btn reader-selection-popover-btn-danger"
                        data-unanchored-delete
                        disabled={highlightSaving || isOfflineReader}
                        onclick={() => void deleteHighlightById(hl.id)}
                      >
                        Delete highlight
                      </button>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        {#if !isOfflineReader}
          {#key article.id}
            <RelatedReading
              articleId={article.id}
              from={returnPath}
              signInHref={readerSignInHref}
            />
          {/key}
        {/if}

        {#if isRedditPost}
          {#key article.id}
            <RedditComments
              permalink={redditThreadPermalink}
              useProxy={Boolean(article.feed_use_proxy)}
            />
          {/key}
        {/if}
      </div>

      <span id={READER_SPEECH_DESCRIPTION_ID} class="sr-only" data-tts-ignore>
        {activeSpeechDescription}
      </span>
      <div
        id="reader-tts-status"
        class="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-tts-ignore
      >
        {speechState === 'paused' ? pausedSpeechStatus : ''}
      </div>
    </article>
  {/if}

  {#if lightboxOpen && activeLightboxImage}
    <div
      class="fixed inset-0 z-[70] overscroll-contain bg-black/95"
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      aria-label="Article image viewer"
      data-no-reader-swipe
      in:fade={{ duration: 160 }}
      bind:this={lightboxBackdropEl}
    >
      <div class="flex h-full w-full flex-col">
        <div
          class="flex items-center justify-between gap-3 px-3 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] md:p-4"
        >
          <div class="text-xs font-medium text-white/70" role="status">
            {lightboxIndex + 1} / {articleImages.length}
          </div>
          <button
            type="button"
            class="action-btn h-10 w-10 rounded-none !border-white/25 !bg-white/15 !p-0 !text-white hover:!bg-white/25"
            onclick={closeLightbox}
            aria-label="Close image viewer"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.25"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <div
          class="relative flex min-h-0 flex-1 select-none items-center justify-center px-3 pb-3 md:px-6 md:pb-6"
          role="group"
          aria-label="Image stage"
          style:touch-action="pan-x pan-y pinch-zoom"
          onpointerdown={handleLightboxPointerDown}
          onpointermove={handleLightboxPointerMove}
          onpointerup={handleLightboxPointerUp}
          onpointercancel={handleLightboxPointerCancel}
        >
          {#if articleImages.length > 1}
            <button
              type="button"
              class="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-none border border-white/20 bg-black/40 p-3 text-white/90 transition hover:bg-black/60 md:left-6"
              onclick={() => goToLightboxImage(-1)}
              aria-label="Previous image"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
              >
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
          {/if}

          <div
            class="flex h-full w-full min-h-0 min-w-0 items-center justify-center"
          >
            <img
              src={activeLightboxSrc}
              alt={activeLightboxImage.alt ||
                activeLightboxImage.title ||
                activeLightboxImage.caption ||
                (activeLightboxImage.source === 'hero'
                  ? `Illustration for ${article.title}`
                  : `Article image ${lightboxIndex + 1}`)}
              title={activeLightboxImage.title || undefined}
              class="max-h-full max-w-full select-none object-contain"
              draggable="false"
              decoding="async"
              onerror={() => handleLightboxImageError(lightboxIndex)}
            />
          </div>

          {#if articleImages.length > 1}
            <button
              type="button"
              class="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-none border border-white/20 bg-black/40 p-3 text-white/90 transition hover:bg-black/60 md:right-6"
              onclick={() => goToLightboxImage(1)}
              aria-label="Next image"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.5"
              >
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          {/if}
        </div>

        {#if activeLightboxCaption || activeLightboxImage.linkHref || articleImages.length > 1}
          <div
            data-lightbox-keep-open
            class="border-t border-white/20 bg-black/65 px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6"
          >
            {#if activeLightboxCaption || activeLightboxImage.linkHref}
              <div
                class="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 {articleImages.length >
                1
                  ? 'mb-3'
                  : ''}"
              >
                {#if activeLightboxCaption}
                  <p
                    class="max-h-24 min-w-0 flex-1 overflow-y-auto text-sm leading-relaxed text-white/85"
                  >
                    {activeLightboxCaption}
                  </p>
                {/if}
                {#if activeLightboxImage.linkHref}
                  <a
                    href={activeLightboxImage.linkHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerpolicy="no-referrer"
                    class="action-btn ml-auto shrink-0 rounded-none !border-white/25 !bg-white/15 px-3.5 !text-white no-underline hover:!bg-white/25"
                  >
                    <span>Open link</span>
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
                      <path
                        d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                      />
                      <polyline points="15 3 21 3 21 9" />
                      <line x1="10" y1="14" x2="21" y2="3" />
                    </svg>
                  </a>
                {/if}
              </div>
            {/if}

            {#if articleImages.length > 1}
              <div class="flex gap-2 overflow-x-auto pb-1">
                {#each articleImages as image, index (image.src)}
                  <button
                    type="button"
                    class="relative h-16 w-24 flex-none overflow-hidden rounded-none border transition md:h-20 md:w-28 {index ===
                    lightboxIndex
                      ? 'border-primary-400 ring-1 ring-primary-400'
                      : 'border-[var(--fmm-rule)] opacity-70 hover:opacity-100'}"
                    onclick={() => (lightboxIndex = index)}
                    aria-label={`Show image ${index + 1}`}
                    aria-pressed={index === lightboxIndex}
                  >
                    <img
                      src={resolveLightboxImageSrc(image, index)}
                      alt=""
                      class="h-full w-full object-cover"
                      draggable="false"
                      loading="lazy"
                      decoding="async"
                      onerror={() => handleLightboxImageError(index)}
                    />
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <!-- Floating Action Bar -->
  {#if isReaderMode}
    <div
      data-reader-progress-bar
      class="pointer-events-none fixed left-0 right-0 top-0 z-[60] h-1 bg-[var(--fmm-surface)]"
      aria-hidden="true"
    >
      <div
        class="h-full bg-gradient-to-r from-primary-400 via-secondary-400 to-primary-400 transition-[width] duration-150"
        style="width: {readingProgress}%;"
      ></div>
    </div>
    {#if !lightboxOpen && progressPillDisplay}
      <button
        bind:this={progressPillEl}
        type="button"
        class="reader-progress-pill tabular-nums"
        data-reader-progress-pill
        data-no-reader-swipe
        data-progress-mode={typography.progressIndicator}
        data-reader-surface-theme={typography.surfaceTheme}
        data-reader-focus={readerFocusActive ? 'true' : undefined}
        aria-label={progressPillAriaLabel}
        title={progressPillTitle}
        onclick={cycleProgressIndicator}
      >
        {progressPillDisplay.text}
      </button>
    {/if}
  {/if}

  {#if isReaderMode && footnotePopover && !lightboxOpen}
    <div
      bind:this={footnotePopoverEl}
      class={[
        'reader-footnote-popover',
        { 'reader-footnote-popover-docked': footnotePopoverMode === 'docked' },
      ]}
      data-footnote-popover
      data-footnote-placement={footnotePopoverPlacement}
      data-no-reader-swipe
      role="dialog"
      aria-modal="false"
      aria-label={footnotePopover.label}
      style={footnotePopoverStyle}
      in:fly={{
        y: footnotePopoverPlacement === 'above' ? 6 : -6,
        duration: 150,
      }}
      out:fade={{ duration: 110 }}
    >
      <div class="reader-footnote-popover-header">
        <span class="reader-footnote-popover-title">
          {footnotePopover.label}
        </span>
        <button
          type="button"
          class="reader-footnote-popover-close"
          onclick={() => closeFootnotePopover({ restoreFocus: true })}
          aria-label="Close footnote preview"
          title="Close"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.25"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </div>
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="reader-footnote-popover-body prose-glass"
        onclick={handleFootnotePopoverBodyClick}
      >
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        {@html footnotePopover.html}
      </div>
      <div class="reader-footnote-popover-footer">
        <button
          type="button"
          class="reader-footnote-popover-jump"
          data-footnote-jump
          onclick={jumpToFootnoteFromPopover}
        >
          <span>Jump to footnote</span>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.25"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
    </div>
  {/if}

  {#if isReaderMode && selectionPopover && !lightboxOpen && !readerMoreOpen && !readerSnoozeOpen && !footnotePopover}
    <div
      bind:this={selectionPopoverEl}
      class={[
        'reader-selection-popover',
        {
          'reader-selection-popover-docked': selectionPopoverMode === 'docked',
          'reader-selection-popover-highlight': activePopoverHighlight,
        },
      ]}
      data-selection-popover
      data-highlight-popover={activePopoverHighlight
        ? activePopoverHighlight.id
        : undefined}
      data-selection-placement={selectionPopoverPlacement}
      data-no-reader-swipe
      data-tts-ignore
      role="toolbar"
      aria-label={activePopoverHighlight
        ? 'Highlight actions'
        : 'Selection actions'}
      style={selectionPopoverStyle}
      onfocusout={handleSelectionPopoverFocusOut}
      in:fly={{
        y: selectionPopoverPlacement === 'above' ? 6 : -6,
        duration: 140,
      }}
      out:fade={{ duration: 100 }}
    >
      {#if activePopoverHighlight}
        <div class="reader-highlight-popover-body">
          {#if highlightNoteEditing}
            <div
              class="reader-highlight-editor-inline"
              data-highlight-note-editor
            >
              <textarea
                bind:this={highlightNoteInputEl}
                class="reader-highlight-note-input"
                data-highlight-note-input
                bind:value={highlightNoteDraft}
                maxlength={MAX_HIGHLIGHT_NOTE_LENGTH}
                rows="2"
                placeholder="Add a short note (optional)..."
                aria-label="Highlight note"
                onkeydown={handleHighlightNoteKeydown}></textarea>
              <div class="reader-highlight-actions">
                <button
                  type="button"
                  class="reader-selection-popover-btn reader-selection-popover-btn-primary"
                  data-highlight-save-note
                  disabled={highlightSaving || isOfflineReader}
                  onclick={() =>
                    void saveHighlightNote(
                      activePopoverHighlight.id,
                      highlightNoteDraft,
                    )}
                >
                  Save note
                </button>
                <button
                  type="button"
                  class="reader-selection-popover-btn"
                  data-highlight-skip-note
                  disabled={highlightSaving}
                  onclick={() => closeSelectionPopover({ restoreFocus: true })}
                >
                  {activePopoverHighlight.note ? 'Cancel' : 'Skip'}
                </button>
                <button
                  type="button"
                  class="reader-selection-popover-btn reader-selection-popover-btn-danger"
                  data-highlight-delete
                  disabled={highlightSaving || isOfflineReader}
                  onclick={() =>
                    void deleteHighlightById(activePopoverHighlight.id)}
                >
                  Delete
                </button>
              </div>
            </div>
          {:else}
            {#if activePopoverHighlight.note}
              <p class="reader-highlight-note-text" data-highlight-note-text>
                {activePopoverHighlight.note}
              </p>
            {/if}
            <div class="reader-highlight-actions">
              <button
                type="button"
                class="reader-selection-popover-btn reader-selection-popover-btn-primary"
                data-highlight-edit-note
                disabled={highlightSaving || isOfflineReader}
                onclick={(event) => {
                  event.stopPropagation();
                  startEditingPopoverNote();
                }}
              >
                {activePopoverHighlight.note ? 'Edit note' : 'Add note'}
              </button>
              <button
                type="button"
                class="reader-selection-popover-btn reader-selection-popover-btn-danger"
                data-highlight-delete
                disabled={highlightSaving || isOfflineReader}
                onclick={() =>
                  void deleteHighlightById(activePopoverHighlight.id)}
              >
                Delete highlight
              </button>
            </div>
          {/if}
        </div>
      {:else}
        <button
          type="button"
          class="reader-selection-popover-btn"
          data-selection-copy-quote
          onpointerdown={(event) => event.preventDefault()}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => void copySelectedQuote()}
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
            <path
              d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"
            />
            <path
              d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"
            />
          </svg>
          <span>Copy quote</span>
        </button>
        <button
          type="button"
          class="reader-selection-popover-btn reader-selection-popover-btn-highlight"
          data-selection-highlight
          disabled={highlightSaving || isOfflineReader || isShowingTranslation}
          title={isShowingTranslation
            ? 'Show the original to highlight'
            : undefined}
          onpointerdown={(event) => event.preventDefault()}
          onmousedown={(event) => event.preventDefault()}
          onclick={() => void createHighlightFromSelection()}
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
            <path d="m9 11-6 6v3h9l3-3" />
            <path
              d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"
            />
          </svg>
          <span>Highlight</span>
        </button>
        {#if selectionPopover.canListen}
          <button
            type="button"
            class="reader-selection-popover-btn reader-selection-popover-btn-primary"
            data-selection-listen
            onpointerdown={(event) => event.preventDefault()}
            onmousedown={(event) => event.preventDefault()}
            onclick={listenFromSelectedPassage}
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
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
            </svg>
            <span>Listen from here</span>
          </button>
        {/if}
      {/if}
    </div>
  {/if}

  {#if isReaderMode && anchorReturn && !readerMoreOpen && !lightboxOpen}
    <div
      bind:this={returnPillEl}
      class="reader-return-pill"
      data-reader-return-pill
      data-no-reader-swipe
      role="group"
      aria-label="Reading position"
      in:fly={{ y: 10, duration: 180 }}
      out:fade={{ duration: 120 }}
    >
      <button
        type="button"
        class="reader-return-pill-action"
        onclick={returnToReadingPosition}
        aria-label="Back to reading position"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.25"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
        </svg>
        <span>Back to reading</span>
      </button>
      <button
        type="button"
        class="reader-return-pill-dismiss"
        onclick={dismissAnchorReturn}
        aria-label="Dismiss back to reading"
        title="Dismiss"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.25"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      </button>
    </div>
  {/if}

  <div
    class={[
      'reader-action-bar',
      { 'reader-action-bar-tts': isReaderMode && isSpeechActive },
    ]}
    role="group"
    aria-label="Article reader actions"
    data-no-reader-swipe
    in:fly={{ y: 16, duration: 220 }}
  >
    {#snippet ttsSpeakerIcon(variant: TtsSpeakerIconVariant)}
      {const size = $derived(variant === 'primary' ? 18 : 16)}
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M11 5 6 9H2v6h4l5 4z" /><path
          d="M15.54 8.46a5 5 0 0 1 0 7.07"
        /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
      </svg>
    {/snippet}

    {#snippet ttsTransportIcon(kind: TtsTransportIconKind, size: number)}
      {#if kind === 'previous'}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polygon points="19 20 9 12 19 4 19 20" /><line
            x1="5"
            y1="19"
            x2="5"
            y2="5"
          />
        </svg>
      {:else if kind === 'pause'}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="6" y="5" width="4" height="14" rx="1" /><rect
            x="14"
            y="5"
            width="4"
            height="14"
            rx="1"
          />
        </svg>
      {:else if kind === 'play'}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
      {:else if kind === 'next'}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polygon points="5 4 15 12 5 20 5 4" /><line
            x1="19"
            y1="5"
            x2="19"
            y2="19"
          />
        </svg>
      {:else if kind === 'stop'}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <rect x="6" y="6" width="12" height="12" rx="2" />
        </svg>
      {:else}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2" /><line
            x1="12"
            y1="2"
            x2="12"
            y2="5"
          /><line x1="12" y1="19" x2="12" y2="22" /><line
            x1="2"
            y1="12"
            x2="5"
            y2="12"
          /><line x1="19" y1="12" x2="22" y2="12" />
        </svg>
      {/if}
    {/snippet}

    {#snippet ttsRateIcon(direction: TtsRateDirection, strokeWidth: number)}
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width={strokeWidth}
        stroke-linecap="round"
        aria-hidden="true"
      >
        {#if direction === 'up'}
          <path d="M12 5v14" />
        {/if}
        <path d="M5 12h14" />
      </svg>
    {/snippet}

    {#snippet ttsRateStatus(className: string, showTitle: boolean)}
      <span
        class={className}
        role="status"
        aria-live="polite"
        title={showTitle ? `Speech speed: ${formattedSpeechRate}` : undefined}
      >
        {#if speechLoading}
          Loading…
        {:else}
          <span class="sr-only">Speech speed </span>{formattedSpeechRate}
        {/if}
      </span>
    {/snippet}

    {#snippet ttsActionButton(spec: TtsActionButtonSpec)}
      <button
        {@attach fromAction(registerTtsButton, () => spec.refSlot)}
        type="button"
        class={spec.className}
        aria-disabled={spec.inactive}
        onclick={(event) => {
          if (spec.inactive !== undefined) {
            runGuardedButtonClick(event, spec.inactive, spec.onclick);
          } else {
            spec.onclick();
          }
        }}
        onkeydown={spec.inactive !== undefined
          ? (event) => {
              guardAriaDisabledKeydown(event, Boolean(spec.inactive));
            }
          : undefined}
        aria-label={spec.ariaLabel}
        title={spec.title}
      >
        {#if spec.speakerVariant}
          {@render ttsSpeakerIcon(spec.speakerVariant)}
        {:else if spec.transportIcon}
          {@render ttsTransportIcon(
            spec.transportIcon,
            spec.transportIconSize ?? 16,
          )}
        {:else if spec.rateIcon}
          {@render ttsRateIcon(spec.rateIcon, spec.rateStrokeWidth ?? 2)}
        {/if}
        {#if spec.visibleLabel}
          <span class={spec.labelClass}>{spec.visibleLabel}</span>
        {/if}
      </button>
    {/snippet}

    {#if isReaderMode && isSpeechActive}
      <div
        bind:this={ttsControlsEl}
        class="reader-tts-controls"
        role="group"
        aria-label="Speech playback controls"
      >
        {@render ttsActionButton({
          className: 'reader-bar-btn',
          inactive: atFirstSpeechBlock,
          onclick: () => skipSpeechBlock(-1),
          ariaLabel: 'Previous spoken block',
          title: 'Previous spoken block (←)',
          transportIcon: 'previous',
        })}

        {@render ttsActionButton({
          refSlot: 'ttsToggle',
          className: 'reader-bar-btn reader-bar-btn-active',
          onclick: toggleSpeech,
          ariaLabel: speechToggleAriaLabel,
          title: speechToggleTitle,
          transportIcon: isSpeaking ? 'pause' : 'play',
        })}

        {@render ttsActionButton({
          className: 'reader-bar-btn',
          inactive: atLastSpeechBlock,
          onclick: () => skipSpeechBlock(1),
          ariaLabel: 'Next spoken block',
          title: 'Next spoken block (→)',
          transportIcon: 'next',
        })}

        {@render ttsActionButton({
          className: 'reader-bar-btn',
          onclick: () => stopSpeech(),
          ariaLabel: 'Stop reading aloud',
          title: 'Stop reading aloud (Shift+P)',
          transportIcon: 'stop',
          transportIconSize: 15,
        })}

        {@render ttsActionButton({
          className: 'reader-bar-btn',
          onclick: () => {
            jumpToSpokenBlock();
          },
          ariaLabel: toolbarSpeechJumpLabel,
          title: toolbarSpeechJumpLabel,
          transportIcon: 'jump',
        })}

        {@render ttsActionButton({
          className: 'reader-bar-btn',
          inactive: atMinSpeechRate,
          onclick: stepSpeechRateDown,
          ariaLabel: 'Decrease speech speed',
          title: 'Decrease speech speed (,)',
          rateIcon: 'down',
          rateStrokeWidth: 2.5,
        })}

        {@render ttsRateStatus('reader-tts-rate', true)}

        {@render ttsActionButton({
          className: 'reader-bar-btn',
          inactive: atMaxSpeechRate,
          onclick: stepSpeechRateUp,
          ariaLabel: 'Increase speech speed',
          title: 'Increase speech speed (.)',
          rateIcon: 'up',
          rateStrokeWidth: 2.5,
        })}

        <div class="reader-bar-divider" aria-hidden="true"></div>
      </div>
    {/if}

    <div class="reader-bar-primary">
      <a
        bind:this={backToListLinkEl}
        href={returnPath}
        data-sveltekit-preload-code="eager"
        data-sveltekit-replacestate
        onclick={handleBackLinkClick}
        class="reader-bar-btn"
        aria-label="Back to article list"
        title="Back"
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
          aria-hidden="true"
        >
          <path d="m15 18-6-6 6-6" />
        </svg>
      </a>

      {#if previousId}
        <a
          bind:this={previousArticleLinkEl}
          class="reader-bar-btn"
          href={readerHref(previousId)}
          onclick={(event) => handleNeighborLinkClick(event, previousId)}
          data-sveltekit-replacestate
          aria-label="Previous article"
          title="Previous article (k)"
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
            aria-hidden="true"
          >
            <path d="M19 12H5" /><path d="m12 19-7-7 7-7" />
          </svg>
        </a>
      {/if}
      {#if nextId}
        <a
          class="reader-bar-btn"
          href={readerHref(nextId)}
          onclick={(event) => handleNeighborLinkClick(event, nextId)}
          data-sveltekit-replacestate
          aria-label="Next article"
          title="Next article (j)"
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
            aria-hidden="true"
          >
            <path d="M5 12h14" /><path d="m12 5 7 7-7 7" />
          </svg>
        </a>
      {:else if canLoadMoreNext}
        <button
          bind:this={loadMoreNextButtonEl}
          type="button"
          class="reader-bar-btn"
          aria-label="Next article"
          aria-busy={prefetchingQueue}
          title={prefetchingQueue
            ? 'Loading next article…'
            : failedPrefetchKey
              ? 'Retry loading next article (j)'
              : 'Next article (j)'}
          onclick={(event) =>
            void handleLoadMoreNext({ trigger: event.currentTarget })}
        >
          {#if prefetchingQueue}
            <span
              class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
              aria-hidden="true"
            ></span>
          {:else}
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
              <path d="M5 12h14" /><path d="m12 5 7 7-7 7" />
            </svg>
          {/if}
        </button>
      {/if}

      <div class="reader-bar-divider" aria-hidden="true"></div>

      <ToggleButton
        class="reader-bar-btn"
        pressedClass="reader-bar-btn-saved"
        busy={pendingAction === 'save'}
        disabled={Boolean(pendingAction)}
        onclick={() => void interact('save')}
        pressed={saved}
        label="Save article"
        iconOnly
        title={saved ? 'Saved (s)' : 'Save article (s)'}
      >
        {#snippet icon()}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill={saved ? 'currentColor' : 'none'}
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
          </svg>
        {/snippet}
      </ToggleButton>

      <ToggleButton
        class="reader-bar-btn"
        pressedClass="reader-bar-btn-read"
        busy={pendingAction === 'read' || pendingAction === 'unread'}
        disabled={Boolean(pendingAction)}
        onclick={() => void toggleRead()}
        pressed={read}
        label="Read article"
        iconOnly
        title={read ? 'Mark as unread (m)' : 'Mark as read (m)'}
      >
        {#snippet icon()}
          {#if read}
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
              <circle cx="12" cy="12" r="9" />
              <path d="m8.5 12.5 2.5 2.5 4.5-5" />
            </svg>
          {:else}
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
              <path d="m5 12 4 4L19 6" />
            </svg>
          {/if}
        {/snippet}
      </ToggleButton>

      {#if isReaderMode && !isSpeechActive}
        {@render ttsActionButton({
          refSlot: 'readAloud',
          className: 'reader-bar-btn',
          onclick: startSpeech,
          ariaLabel: 'Read article aloud',
          title: 'Listen to article (p)',
          speakerVariant: 'primary',
        })}
      {/if}

      <details
        bind:this={readerSnoozeDetailsEl}
        class="reader-bar-snooze"
        data-reader-snooze
        bind:open={readerSnoozeOpen}
        {@attach fromAction(disclosureMenu, () => ({
          onOpenChange: (open) => {
            readerSnoozeOpen = open;
            if (!open) {
              readerSnoozeRestoreMainFocus = false;
            }
          },
          onEscapeClose: () => {
            if (!readerSnoozeRestoreMainFocus) return false;
            readerSnoozeRestoreMainFocus = false;
            shortcutShell?.focusMainContent();
            return true;
          },
        }))}
      >
        <summary
          class={[
            'reader-bar-btn',
            {
              'reader-bar-btn-active': isSnoozed,
              'reader-bar-btn-open': readerSnoozeOpen,
            },
          ]}
          aria-label={isSnoozed
            ? `Snoozed until ${formatArticleSnoozedUntil(snoozedUntil as number)}`
            : 'Snooze article'}
          aria-controls="reader-snooze-menu"
          aria-expanded={readerSnoozeOpen}
          title={isSnoozed
            ? `Snoozed until ${formatArticleSnoozedUntil(snoozedUntil as number)}`
            : 'Snooze article'}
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
            aria-hidden="true"
          >
            <circle cx="12" cy="13" r="8" />
            <path d="M12 9v4l2 2" />
            <path d="M5 3 2 6" />
            <path d="m22 6-3-3" />
          </svg>
        </summary>
        <div
          id="reader-snooze-menu"
          class="absolute bottom-full left-1/2 z-40 mb-2 flex w-56 -translate-x-1/2 flex-col gap-1 rounded-none border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] p-1.5 shadow-xl"
          role="group"
          aria-label="Snooze options"
        >
          {#if isSnoozed}
            <div
              class="px-2.5 py-1 text-[11px] font-medium text-[var(--fmm-ink-secondary)]"
            >
              Snoozed until {formatArticleSnoozedUntil(snoozedUntil as number)}
            </div>
            <button
              type="button"
              class="action-btn min-h-9 w-full justify-start rounded-none px-2.5 text-sm"
              disabled={Boolean(pendingAction)}
              onclick={() => {
                closeReaderSnooze();
                void unsnoozeArticle();
              }}
            >
              Unsnooze
            </button>
            <div class="my-0.5 border-t border-[var(--fmm-rule)]"></div>
          {/if}
          <div
            class="px-2.5 py-0.5 text-[11px] font-semibold tracking-wider text-[var(--fmm-ink-muted)] uppercase"
          >
            Snooze until
          </div>
          {#each ARTICLE_SNOOZE_PRESETS as preset (preset.id)}
            <button
              type="button"
              class="action-btn min-h-9 w-full justify-start rounded-none px-2.5 text-sm"
              data-reader-snooze-preset={preset.id}
              disabled={Boolean(pendingAction)}
              onclick={() => {
                closeReaderSnooze();
                void snoozeArticle(preset);
              }}
            >
              {getArticleSnoozePresetLabel(preset)}
            </button>
          {/each}
        </div>
      </details>

      <button
        type="button"
        class="reader-bar-btn"
        onclick={() => void shareArticle()}
        aria-label="Share article"
        title="Share article"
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
          aria-hidden="true"
        >
          <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle
            cx="18"
            cy="19"
            r="3"
          /><path d="m8.6 13.5 6.8 4" /><path d="m15.4 6.5-6.8 4" />
        </svg>
      </button>

      <ToggleButton
        class="reader-bar-btn hidden md:inline-flex"
        pressedClass="reader-bar-btn-active"
        onclick={toggleReaderFocusMode}
        pressed={readerFocusActive}
        label="Focus mode"
        iconOnly
        aria-controls="app-sidebar"
        data-reader-focus-toggle
        title={readerFocusActive ? 'Exit focus mode (])' : 'Focus mode (])'}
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
            <rect width="18" height="18" x="3" y="3" rx="2" />
            <path d="M9 3v18" />
            {#if readerFocusActive}
              <path d="m14 9 3 3-3 3" />
            {:else}
              <path d="m16 15-3-3 3-3" />
            {/if}
          </svg>
        {/snippet}
      </ToggleButton>

      <details
        bind:this={readerMoreDetailsEl}
        class="reader-bar-more"
        data-reader-more
        bind:open={readerMoreOpen}
        {@attach fromAction(disclosureMenu, () => ({
          onOpenChange: (open) => {
            readerMoreOpen = open;
          },
        }))}
      >
        <summary
          bind:this={readerMoreSummaryEl}
          class={['reader-bar-btn', { 'reader-bar-btn-open': readerMoreOpen }]}
          aria-label="More reader actions"
          aria-controls="reader-more-actions"
          aria-expanded={readerMoreOpen}
          title="More reader actions"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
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
          id="reader-more-actions"
          bind:this={readerMoreActionsEl}
          class="absolute bottom-full left-1/2 z-40 mb-2 flex w-[min(24rem,calc(100vw-1rem))] -translate-x-1/2 flex-col items-stretch justify-start gap-1.5 overflow-y-auto overscroll-contain rounded-none border p-2 shadow-2xl"
          role="group"
          aria-label="Additional reader controls"
          style="max-height: max(5rem, min(28rem, calc(100dvh - var(--fmm-reader-toast-bottom, 6rem) - 1rem - env(safe-area-inset-top)))); background: var(--fmm-surface); border-color: var(--fmm-rule);"
        >
          <div class="flex w-full items-center gap-1">
            <ToggleButton
              class="action-btn min-h-11 flex-1 rounded-none px-3"
              pressedClass="!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]"
              busy={pendingAction === 'thumbs_up'}
              disabled={Boolean(pendingAction) || reactionsLocked}
              onclick={() => {
                closeReaderMore();
                void interact('thumbs_up');
              }}
              pressed={liked}
              label="Like"
              accessibleLabel="Like article"
              labelClass="ml-1.5"
              title={liked ? 'Remove like' : 'Like'}
            >
              {#snippet icon()}
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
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
              class="action-btn min-h-11 flex-1 rounded-none px-3 {disliked
                ? '!text-[var(--fmm-error-fg)] !bg-[var(--fmm-error-bg)] !border-[var(--fmm-error-border)]'
                : ''}"
              aria-disabled={Boolean(pendingAction) || reactionsLocked}
              aria-busy={pendingAction === 'thumbs_down'}
              onclick={(event) =>
                runGuardedButtonClick(
                  event,
                  Boolean(pendingAction) || reactionsLocked,
                  () => {
                    closeReaderMore();
                    void interact('thumbs_down');
                  },
                )}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(
                  event,
                  Boolean(pendingAction) || reactionsLocked,
                );
              }}
              aria-label="Dislike and hide article"
              title="Dislike and hide"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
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
              <span class="ml-1.5">Dislike</span>
            </button>
          </div>

          {#if isReaderMode}
            {const decreaseScaleDisabled = $derived(
              fontScale <= MIN_FONT_SCALE,
            )}
            {const increaseScaleDisabled = $derived(
              fontScale >= MAX_FONT_SCALE,
            )}
            <div
              class="flex w-full flex-col gap-1.5 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-1.5"
              role="group"
              aria-label="Reading typography"
            >
              <div class="flex items-center justify-between gap-2 px-1">
                <span
                  class="text-[11px] font-semibold tracking-wider text-[var(--fmm-ink-muted)] uppercase"
                >
                  Typography
                </span>
                <button
                  type="button"
                  class="action-btn min-h-8 rounded-none px-2.5 text-xs"
                  aria-disabled={isDefaultTypography}
                  aria-label="Reset typography"
                  title="Reset typography to defaults"
                  onclick={(event) =>
                    runGuardedButtonClick(event, isDefaultTypography, () =>
                      resetTypography(),
                    )}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, isDefaultTypography);
                  }}
                >
                  Reset
                </button>
              </div>

              <div
                class="flex w-full items-center gap-1"
                role="group"
                aria-label="Text size"
              >
                <button
                  type="button"
                  class="action-btn min-h-10 flex-1 rounded-none px-3"
                  aria-disabled={decreaseScaleDisabled}
                  onclick={(event) =>
                    runGuardedButtonClick(event, decreaseScaleDisabled, () =>
                      adjustFontScale(-FONT_SCALE_STEP),
                    )}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, decreaseScaleDisabled);
                  }}
                  aria-label="Decrease text size"
                  title="Decrease text size"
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
                    aria-hidden="true"
                  >
                    <path d="M3.5 18 8 6l4.5 12" />
                    <path d="M5.2 14h5.6" />
                    <path d="M15 12h6" />
                  </svg>
                </button>
                <span
                  data-reader-font-scale-value
                  class="min-w-12 text-center text-xs font-medium tabular-nums text-[var(--fmm-ink-secondary)]"
                  aria-live="polite"
                >
                  {Math.round(fontScale * 100)}%
                </span>
                <button
                  type="button"
                  class="action-btn min-h-10 flex-1 rounded-none px-3"
                  aria-disabled={increaseScaleDisabled}
                  onclick={(event) =>
                    runGuardedButtonClick(event, increaseScaleDisabled, () =>
                      adjustFontScale(FONT_SCALE_STEP),
                    )}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, increaseScaleDisabled);
                  }}
                  aria-label="Increase text size"
                  title="Increase text size"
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
                    aria-hidden="true"
                  >
                    <path d="M3.5 18 8 6l4.5 12" />
                    <path d="M5.2 14h5.6" />
                    <path d="M18 9v6" />
                    <path d="M15 12h6" />
                  </svg>
                </button>
              </div>

              <div
                class="grid w-full grid-cols-3 gap-1"
                role="group"
                aria-label="Typeface"
              >
                {#each READER_FONT_FAMILY_OPTIONS as option (option.value)}
                  {const active = $derived(
                    typography.fontFamily === option.value,
                  )}
                  <button
                    type="button"
                    class="action-btn min-h-9 rounded-none px-2 text-xs {active
                      ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                      : ''}"
                    aria-pressed={active}
                    onclick={() => setFontFamily(option.value)}
                  >
                    {option.label}
                  </button>
                {/each}
              </div>

              <div
                class="grid w-full grid-cols-3 gap-1"
                role="group"
                aria-label="Line spacing"
              >
                {#each READER_LINE_SPACING_OPTIONS as option (option.value)}
                  {const active = $derived(
                    typography.lineSpacing === option.value,
                  )}
                  <button
                    type="button"
                    class="action-btn min-h-9 rounded-none px-2 text-xs {active
                      ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                      : ''}"
                    aria-pressed={active}
                    onclick={() => setLineSpacing(option.value)}
                  >
                    {option.label}
                  </button>
                {/each}
              </div>

              <div
                class="grid w-full grid-cols-3 gap-1"
                role="group"
                aria-label="Column width"
              >
                {#each READER_COLUMN_WIDTH_OPTIONS as option (option.value)}
                  {const active = $derived(
                    typography.columnWidth === option.value,
                  )}
                  <button
                    type="button"
                    class="action-btn min-h-9 rounded-none px-2 text-xs {active
                      ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                      : ''}"
                    aria-pressed={active}
                    onclick={() => setColumnWidth(option.value)}
                  >
                    {option.label}
                  </button>
                {/each}
              </div>

              <div
                class="grid w-full grid-cols-2 gap-1"
                role="group"
                aria-label="Reading theme"
              >
                {#each READER_SURFACE_THEME_OPTIONS as option (option.value)}
                  {const active = $derived(
                    typography.surfaceTheme === option.value,
                  )}
                  <button
                    type="button"
                    class="action-btn min-h-9 justify-start gap-2 rounded-none px-2.5 text-xs {active
                      ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                      : ''}"
                    aria-pressed={active}
                    data-reader-theme-option={option.value}
                    onclick={() => setSurfaceTheme(option.value)}
                  >
                    <span
                      aria-hidden="true"
                      class="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-none border text-[9px] font-bold leading-none"
                      style="background-color: {option.swatchBg}; color: {option.swatchFg}; border-color: {option.swatchBorder};"
                    >
                      A
                    </span>
                    <span class="truncate">{option.label}</span>
                  </button>
                {/each}
              </div>

              <button
                type="button"
                class="action-btn min-h-9 w-full justify-between gap-2 rounded-none px-2.5 text-xs {typography.hideImages
                  ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                  : ''}"
                aria-pressed={typography.hideImages}
                data-reader-hide-images-toggle
                onclick={() => setHideImages(!typography.hideImages)}
              >
                <span>Hide images</span>
                <span
                  aria-hidden="true"
                  class="text-[10px] font-semibold tracking-wider uppercase"
                >
                  {typography.hideImages ? 'On' : 'Off'}
                </span>
              </button>

              <button
                type="button"
                class="action-btn min-h-9 w-full justify-between gap-2 rounded-none px-2.5 text-xs {typography.paragraphFocus
                  ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                  : ''}"
                aria-pressed={typography.paragraphFocus}
                data-reader-paragraph-focus-toggle
                onclick={() => setParagraphFocus(!typography.paragraphFocus)}
              >
                <span>Paragraph focus</span>
                <span
                  aria-hidden="true"
                  class="text-[10px] font-semibold tracking-wider uppercase"
                >
                  {typography.paragraphFocus ? 'On' : 'Off'}
                </span>
              </button>

              <div class="flex flex-col gap-1 pt-0.5">
                <span
                  class="px-1 text-[10px] font-semibold tracking-wider text-[var(--fmm-ink-muted)] uppercase"
                >
                  Progress pill
                </span>
                <div
                  class="grid w-full grid-cols-3 gap-1"
                  role="group"
                  aria-label="Progress indicator"
                >
                  {#each READER_PROGRESS_INDICATOR_OPTIONS as option (option.value)}
                    {const active = $derived(
                      typography.progressIndicator === option.value,
                    )}
                    <button
                      type="button"
                      class="action-btn min-h-9 rounded-none px-2 text-xs {active
                        ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                        : ''}"
                      aria-pressed={active}
                      data-reader-progress-option={option.value}
                      onclick={() => setProgressIndicator(option.value)}
                    >
                      {option.label}
                    </button>
                  {/each}
                </div>
              </div>
            </div>

            {#if hasOutline}
              <button
                type="button"
                class="action-btn min-h-11 w-full rounded-none px-3"
                onclick={() => void jumpToReaderOutline()}
                aria-controls={outlineOpen ? 'reader-outline-list' : undefined}
                aria-label={`Outline (${outlineHeadings.length}) — jump to table of contents`}
                title="Jump to table of contents"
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
                  <line x1="8" y1="6" x2="21" y2="6" />
                  <line x1="8" y1="12" x2="21" y2="12" />
                  <line x1="8" y1="18" x2="21" y2="18" />
                  <line x1="3" y1="6" x2="3.01" y2="6" />
                  <line x1="3" y1="12" x2="3.01" y2="12" />
                  <line x1="3" y1="18" x2="3.01" y2="18" />
                </svg>
                <span class="ml-1.5">Outline ({outlineHeadings.length})</span>
              </button>
            {/if}

            {#if hasArticleLinks}
              <button
                type="button"
                data-reader-links-jump
                class="action-btn min-h-11 w-full rounded-none px-3"
                onclick={() => void jumpToReaderLinks()}
                aria-controls={linksPanelOpen ? 'reader-links-list' : undefined}
                aria-label={`Links (${articleLinks.length}) — jump to article links`}
                title="Jump to article links"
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
                    d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
                  />
                  <path
                    d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
                  />
                </svg>
                <span class="ml-1.5">Links ({articleLinks.length})</span>
              </button>
            {/if}

            <div
              class="flex w-full flex-col gap-1 border-y border-[var(--fmm-rule)] py-1.5"
              role="group"
              aria-label="Read aloud controls"
            >
              <div class="flex w-full items-center gap-1">
                {#if !isSpeechActive}
                  {@render ttsActionButton({
                    refSlot: 'moreListen',
                    className: 'action-btn min-h-11 flex-1 rounded-none px-3',
                    onclick: () => {
                      closeReaderMore();
                      startSpeech();
                    },
                    ariaLabel: 'Listen to article',
                    title: 'Listen to article (p)',
                    speakerVariant: 'menu',
                    visibleLabel: 'Listen',
                    labelClass: 'ml-1.5',
                  })}
                {:else}
                  {@render ttsActionButton({
                    refSlot: 'moreSpeechToggle',
                    className: 'action-btn min-h-11 flex-1 rounded-none px-3',
                    onclick: toggleSpeech,
                    ariaLabel: speechToggleAriaLabel,
                    title: speechToggleTitle,
                    transportIcon: isSpeaking ? 'pause' : 'play',
                    transportIconSize: 15,
                    visibleLabel: isSpeaking ? 'Pause' : 'Resume',
                    labelClass: 'ml-1.5',
                  })}
                {/if}
                {#if isSpeechActive}
                  {@render ttsActionButton({
                    refSlot: 'moreStop',
                    className: 'action-btn min-h-11 flex-1 rounded-none px-3',
                    onclick: () => {
                      closeReaderMore();
                      stopSpeech();
                    },
                    ariaLabel: 'Stop reading aloud',
                    title: 'Stop reading aloud (Shift+P)',
                    transportIcon: 'stop',
                    transportIconSize: 15,
                    visibleLabel: 'Stop',
                    labelClass: 'ml-1.5',
                  })}
                {/if}
              </div>

              {#if isSpeechActive}
                <div
                  bind:this={moreSpeechNavGroupEl}
                  class="flex w-full items-center gap-1"
                >
                  {@render ttsActionButton({
                    className: 'action-btn min-h-11 flex-1 rounded-none px-2.5',
                    inactive: atFirstSpeechBlock,
                    onclick: () => skipSpeechBlock(-1),
                    ariaLabel: 'Previous spoken block',
                    title: 'Previous spoken block (←)',
                    visibleLabel: 'Previous',
                  })}
                  {@render ttsActionButton({
                    className: 'action-btn min-h-11 flex-1 rounded-none px-2.5',
                    inactive: atLastSpeechBlock,
                    onclick: () => skipSpeechBlock(1),
                    ariaLabel: 'Next spoken block',
                    title: 'Next spoken block (→)',
                    visibleLabel: 'Next',
                  })}
                  {@render ttsActionButton({
                    className:
                      'action-btn min-h-11 flex-[1.3] rounded-none px-2.5',
                    onclick: () => {
                      closeReaderMore({ focusSummary: false });
                      if (!jumpToSpokenBlock()) {
                        focusElement(readerMoreSummaryEl);
                      }
                    },
                    ariaLabel: menuSpeechJumpLabels.ariaLabel,
                    title: menuSpeechJumpLabels.title,
                    visibleLabel: menuSpeechJumpLabels.visibleLabel,
                  })}
                </div>
              {/if}

              <div class="flex w-full items-center gap-1">
                {@render ttsActionButton({
                  className: 'action-btn min-h-11 flex-1 rounded-none px-3',
                  inactive: atMinSpeechRate,
                  onclick: stepSpeechRateDown,
                  ariaLabel: 'Slower speech speed',
                  title: 'Decrease speech speed (,)',
                  rateIcon: 'down',
                  rateStrokeWidth: 2,
                  visibleLabel: 'Slower',
                  labelClass: 'ml-1',
                })}
                {@render ttsRateStatus(
                  'inline-flex min-h-11 min-w-14 items-center justify-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2.5 text-xs font-semibold tabular-nums text-[var(--fmm-accent-fg)]',
                  false,
                )}
                {@render ttsActionButton({
                  className: 'action-btn min-h-11 flex-1 rounded-none px-3',
                  inactive: atMaxSpeechRate,
                  onclick: stepSpeechRateUp,
                  ariaLabel: 'Faster speech speed',
                  title: 'Increase speech speed (.)',
                  rateIcon: 'up',
                  rateStrokeWidth: 2,
                  visibleLabel: 'Faster',
                  labelClass: 'ml-1',
                })}
              </div>

              {#if speechEngine === 'device'}
                <label class="flex w-full flex-col gap-1 px-1 pt-0.5">
                  <span
                    class="text-[0.6875rem] font-medium text-[var(--fmm-ink-muted)]"
                  >
                    Voice
                  </span>
                  <select
                    data-reader-speech-voice
                    class="select glass-input min-h-11 w-full rounded-none px-3 text-xs"
                    {@attach fromAction(syncSelectElementValue, () => ({
                      value: selectedSpeechVoiceValue,
                      count: groupedSpeechVoices.length,
                    }))}
                    onchange={handleSpeechVoiceSelectChange}
                  >
                    <option value="" selected={selectedSpeechVoiceValue === ''}>
                      Automatic (article language)
                    </option>
                    {#if hasPendingPreferredVoiceOption}
                      <option
                        value={preferredVoiceURI}
                        selected={selectedSpeechVoiceValue ===
                          preferredVoiceURI}
                      >
                        Saved voice ({preferredVoiceURI})
                      </option>
                    {/if}
                    {#each groupedSpeechVoices as group (group.lang)}
                      <optgroup label={group.label}>
                        {#each group.voices as voice (voice.voiceURI || `${voice.name}-${voice.lang}`)}
                          {const voiceOptionValue = $derived(
                            voice.voiceURI || voice.name,
                          )}
                          <option
                            value={voiceOptionValue}
                            selected={selectedSpeechVoiceValue ===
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
                <p class="px-1 text-xs text-[var(--fmm-ink-muted)]">
                  {speechEngine === 'server'
                    ? 'Server voice'
                    : 'Downloaded voice'}
                  {#if !isOfflineReader}
                    · <a class="underline" href="/settings#read-aloud">
                      Change
                    </a>
                  {/if}
                </p>
              {/if}

              <ToggleButton
                data-reader-speech-auto-advance
                pressed={speechAutoAdvance}
                label="Auto-advance"
                accessibleLabel="Auto-advance to next article"
                title="Automatically continue reading the next queued article"
                class="action-btn min-h-11 w-full rounded-none px-3"
                pressedClass="!border-[var(--fmm-accent-border)] !bg-[var(--fmm-surface-active)] !text-[var(--fmm-accent-fg)]"
                onclick={toggleSpeechAutoAdvance}
              />
            </div>
          {/if}

          <div
            class="grid w-full grid-cols-2 gap-1"
            role="group"
            aria-label="Open mode"
          >
            {#each READER_MODE_SWITCHES as option (option.mode)}
              {const isCurrentMode = $derived(mode === option.mode)}
              {const isModeDisabledOffline = $derived(
                isModeUnavailableOffline(option.mode),
              )}
              <a
                href={readerModeHref(option.mode)}
                data-sveltekit-replacestate
                aria-disabled={isModeDisabledOffline ? 'true' : undefined}
                aria-describedby={isModeDisabledOffline
                  ? 'reader-offline-mode-hint'
                  : undefined}
                onclick={(event) => handleModeSwitchClick(event, option, true)}
                onkeydown={(event) => handleModeSwitchKeydown(event, option)}
                aria-current={isCurrentMode ? 'page' : undefined}
                aria-label={`${option.label} mode`}
                title={isModeDisabledOffline
                  ? `${option.label} mode requires an internet connection`
                  : `Switch to ${option.label} mode`}
                class="action-btn min-h-11 rounded-none px-3 no-underline {isCurrentMode
                  ? '!text-[var(--fmm-accent-fg)] !bg-[var(--fmm-surface-active)] !border-[var(--fmm-accent-border)]'
                  : ''}"
              >
                {option.label}
              </a>
            {/each}
          </div>
          {#if isOfflineReader}
            <p
              id="reader-offline-mode-hint"
              class="px-2 text-center text-[11px] leading-snug text-[var(--fmm-ink-muted)]"
            >
              Proxy and Archive require a connection — server extraction is
              unavailable offline.
            </p>
          {/if}

          <div
            class="flex w-full flex-col gap-1 border-t border-[var(--fmm-rule)] pt-1.5"
            role="group"
            aria-label="Export article"
          >
            <button
              type="button"
              data-reader-copy-markdown
              class="action-btn min-h-11 w-full rounded-none px-3"
              aria-disabled={!canExportArticleMarkdown}
              onclick={(event) =>
                runGuardedButtonClick(event, !canExportArticleMarkdown, () => {
                  void copyArticleAsMarkdown();
                })}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, !canExportArticleMarkdown);
              }}
              aria-label="Copy as Markdown"
              title="Copy article as Markdown"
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
                <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                <path
                  d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
                />
              </svg>
              <span class="ml-1.5">Copy as Markdown</span>
            </button>
            <button
              type="button"
              data-reader-download-markdown
              class="action-btn min-h-11 w-full rounded-none px-3"
              aria-disabled={!canExportArticleMarkdown}
              onclick={(event) =>
                runGuardedButtonClick(event, !canExportArticleMarkdown, () => {
                  downloadArticleAsMarkdown();
                })}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, !canExportArticleMarkdown);
              }}
              aria-label="Download .md"
              title="Download article as .md file"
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
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span class="ml-1.5">Download .md</span>
            </button>
            <button
              type="button"
              data-reader-print
              class="action-btn min-h-11 w-full rounded-none px-3"
              aria-disabled={!canPrintArticle}
              onclick={(event) =>
                runGuardedButtonClick(event, !canPrintArticle, () => {
                  printArticle();
                })}
              onkeydown={(event) => {
                guardAriaDisabledKeydown(event, !canPrintArticle);
              }}
              aria-label="Print / Save as PDF"
              title="Print article or save as PDF"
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
                  d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"
                />
                <path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6" />
                <rect x="6" y="14" width="12" height="8" rx="1" />
              </svg>
              <span class="ml-1.5">Print / Save as PDF</span>
            </button>
          </div>

          <a
            href={sourceHref}
            target="_blank"
            rel="noopener noreferrer"
            referrerpolicy="no-referrer"
            class="action-btn min-h-11 w-full rounded-none px-3 no-underline hover:!text-[var(--fmm-accent-fg)]"
            onclick={() => closeReaderMore()}
            aria-label={mode === 'archive'
              ? 'Source (archived)'
              : 'Source (original)'}
            title={mode === 'archive'
              ? 'Open Archived Source'
              : 'Open Original Source'}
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
              <path
                d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
              /><polyline points="15 3 21 3 21 9" /><line
                x1="10"
                y1="14"
                x2="21"
                y2="3"
              />
            </svg>
            <span class="ml-1.5">Source</span>
          </a>

          {#if discussionHref}
            <a
              href={discussionHref}
              target="_blank"
              rel="noopener noreferrer"
              referrerpolicy="no-referrer"
              class="action-btn min-h-11 w-full rounded-none px-3 no-underline hover:!text-[var(--fmm-accent-fg)]"
              onclick={() => closeReaderMore()}
              aria-label="Discussion thread"
              title="Open Discussion Thread"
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
              <span class="ml-1.5">Discussion</span>
            </a>
          {/if}

          <button
            type="button"
            data-reader-send-external
            class="action-btn min-h-11 w-full rounded-none px-3 hover:!text-[var(--fmm-accent-fg)]"
            aria-disabled={sendingExternalService}
            aria-busy={sendingExternalService}
            onclick={(event) =>
              runGuardedButtonClick(event, sendingExternalService, () => {
                closeReaderMore();
                void sendCurrentArticleToExternalService();
              })}
            onkeydown={(event) => {
              guardAriaDisabledKeydown(event, sendingExternalService);
            }}
            aria-label="Send to external service"
            title="Send to external service (Shift+S)"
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
              <path d="M22 2 11 13" /><path d="m22 2-7 20-4-9-9-4Z" />
            </svg>
            <span class="ml-1.5">Send to external service</span>
          </button>

          {#if discoverableLinkedSite}
            <button
              type="button"
              class="action-btn min-h-11 w-full rounded-none px-3 hover:!text-[var(--fmm-accent-fg)]"
              onclick={() => handleDiscoverLinkedSite({ fromMoreMenu: true })}
              title={`Find feed for ${discoverableLinkedSite.host}`}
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
                <path d="M4 11a9 9 0 0 1 9 9" /><path
                  d="M4 4a16 16 0 0 1 16 16"
                /><circle cx="5" cy="19" r="1" />
              </svg>
              <span class="ml-1.5 truncate">
                Find feed for {discoverableLinkedSite.host}
              </span>
            </button>
          {/if}

          {#if muteAuthorName || muteTags.length > 0}
            <div
              class="flex w-full flex-col gap-1 border-t border-[var(--fmm-rule)] pt-1.5"
              role="group"
              aria-label="Mute rules"
            >
              {#if muteAuthorName}
                <button
                  type="button"
                  data-reader-mute-author
                  class="action-btn min-h-11 w-full rounded-none px-3"
                  aria-disabled={Boolean(mutingRuleKey)}
                  onclick={(event) =>
                    runGuardedButtonClick(event, Boolean(mutingRuleKey), () => {
                      closeReaderMore();
                      void muteRuleFromReader('author', muteAuthorName);
                    })}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, Boolean(mutingRuleKey));
                  }}
                  aria-label="Mute author {muteAuthorName}"
                  title="Mute author: {muteAuthorName}"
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
                  <span class="ml-1.5 truncate">
                    Mute author: {muteAuthorName}
                  </span>
                </button>
              {/if}
              {#each muteTags as tag (tag)}
                <button
                  type="button"
                  data-reader-mute-tag={tag}
                  class="action-btn min-h-11 w-full rounded-none px-3"
                  aria-disabled={Boolean(mutingRuleKey)}
                  onclick={(event) =>
                    runGuardedButtonClick(event, Boolean(mutingRuleKey), () => {
                      closeReaderMore();
                      void muteRuleFromReader('tag', tag);
                    })}
                  onkeydown={(event) => {
                    guardAriaDisabledKeydown(event, Boolean(mutingRuleKey));
                  }}
                  aria-label="Mute tag {tag}"
                  title="Mute tag: {tag}"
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
                    <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
                  </svg>
                  <span class="ml-1.5 truncate">Mute tag: {tag}</span>
                </button>
              {/each}
            </div>
          {/if}

          <button
            type="button"
            class="action-btn min-h-11 w-full rounded-none px-3 !inline-flex {canRestore
              ? '!text-[var(--fmm-success-fg)] hover:!text-[var(--fmm-success-fg)]'
              : 'hover:!text-[var(--fmm-error-fg)]'}"
            aria-disabled={Boolean(pendingAction)}
            aria-busy={pendingAction === 'hide'}
            onclick={(event) =>
              runGuardedButtonClick(event, Boolean(pendingAction), () => {
                closeReaderMore();
                void interact('hide');
              })}
            onkeydown={(event) => {
              guardAriaDisabledKeydown(event, Boolean(pendingAction));
            }}
            aria-label={canRestore ? 'Restore article' : 'Hide article'}
            title={canRestore ? 'Restore Article' : 'Hide Article'}
          >
            {#if canRestore}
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
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            {:else}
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
                <path d="M3 6h18" /><path
                  d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"
                /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
              </svg>
            {/if}
            <span class="ml-1.5">{canRestore ? 'Restore' : 'Hide'}</span>
          </button>
        </div>
      </details>
    </div>
  </div>
</div>

<style>
  :global(#main-content:has(.reader-action-bar)) {
    padding-top: env(safe-area-inset-top);
    padding-inline: 0;
    padding-bottom: calc(
      var(--fmm-reader-bar-height) + env(safe-area-inset-bottom) + 0.5rem
    );
    scroll-padding-bottom: calc(
      var(--fmm-reader-bar-height) + env(safe-area-inset-bottom) + 1rem
    );
  }

  :global(.prose-glass table) {
    display: block;
    max-width: 100%;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }

  :global(.prose-glass pre) {
    max-width: 100%;
    overflow-x: auto;
  }

  :global(.prose-glass a[data-image-link='true']),
  :global(.prose-glass a[data-image-link='true'] img) {
    cursor: zoom-in;
  }

  :global(.prose-glass.prose h1) {
    font-size: 1.6em;
  }

  :global(.prose-glass.prose h2) {
    font-size: 1.35em;
  }

  :global(.prose-glass.prose h3) {
    font-size: 1.15em;
  }

  :global(.prose-glass.prose h4) {
    font-size: 1.05em;
  }

  :global(.prose-glass.prose ul) {
    list-style-type: disc;
  }

  :global(.prose-glass.prose ol) {
    list-style-type: decimal;
  }

  .reader-feed-commentary {
    background: color-mix(in oklch, var(--color-surface-900) 65%, transparent);
    border-color: color-mix(
      in oklch,
      var(--color-primary-400) 28%,
      transparent
    );
  }

  .reader-feed-commentary-summary {
    cursor: pointer;
    list-style: none;
    color: var(--color-surface-200);
    transition: background-color 150ms ease;
  }

  .reader-feed-commentary-summary::-webkit-details-marker {
    display: none;
  }

  .reader-feed-commentary-summary:hover {
    background: color-mix(in oklch, var(--color-surface-100) 4%, transparent);
  }

  .reader-feed-commentary-summary:focus-visible {
    outline: 2px solid var(--color-primary-400);
    outline-offset: -2px;
    border-radius: 0.5rem;
  }

  .reader-feed-commentary-chevron {
    color: var(--color-primary-400);
    transform: rotate(-90deg);
    transition: transform 150ms ease;
  }

  .reader-feed-commentary[open] .reader-feed-commentary-chevron {
    transform: rotate(0deg);
  }

  .reader-feed-commentary-title {
    color: var(--color-primary-200);
  }

  .reader-feed-commentary-feed {
    background: color-mix(in oklch, var(--color-surface-100) 8%, transparent);
    color: var(--color-surface-300);
  }

  .reader-feed-commentary-permalink {
    color: var(--color-primary-300);
    border: 1px solid
      color-mix(in oklch, var(--color-primary-400) 24%, transparent);
    background: color-mix(in oklch, var(--color-primary-500) 10%, transparent);
  }

  .reader-feed-commentary-permalink:hover {
    color: var(--fmm-accent-fg);
    background: color-mix(in oklch, var(--color-primary-500) 20%, transparent);
    border-color: color-mix(
      in oklch,
      var(--color-primary-400) 42%,
      transparent
    );
  }

  .reader-feed-commentary-body {
    border-color: color-mix(
      in oklch,
      var(--color-surface-100) 10%,
      transparent
    );
  }

  .reader-edited-badge {
    background: color-mix(
      in oklch,
      var(--color-warning-500, #f59e0b) 16%,
      transparent
    );
    border-color: color-mix(
      in oklch,
      var(--color-warning-400, #fbbf24) 32%,
      transparent
    );
    color: var(--fmm-warning-fg);
  }

  .reader-diff-toggle {
    background: color-mix(in oklch, var(--color-surface-700) 45%, transparent);
    border-color: color-mix(
      in oklch,
      var(--color-surface-500) 40%,
      transparent
    );
    color: var(--color-surface-100);
    cursor: pointer;
  }

  .reader-diff-toggle:hover {
    background: color-mix(in oklch, var(--color-primary-500) 20%, transparent);
    border-color: color-mix(
      in oklch,
      var(--color-primary-400) 45%,
      transparent
    );
    color: var(--color-primary-200);
  }

  .reader-diff-toggle.is-active {
    background: color-mix(in oklch, var(--color-primary-500) 24%, transparent);
    border-color: color-mix(
      in oklch,
      var(--color-primary-400) 55%,
      transparent
    );
    color: var(--fmm-accent-fg);
  }

  .reader-diff-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem 1rem;
    margin-bottom: 1.25rem;
    padding: 0.625rem 0.875rem;
    border-radius: 0.5rem;
    border: 1px solid
      color-mix(in oklch, var(--color-surface-500) 35%, transparent);
    background: color-mix(in oklch, var(--color-surface-800) 55%, transparent);
    color: var(--color-surface-200);
    font-size: 0.8125rem;
    line-height: 1.4;
  }

  .reader-diff-legend {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .reader-diff-paragraph {
    line-height: var(--reader-line-height, 1.75);
    margin-bottom: 1.15em;
  }

  :global(.reader-diff-added) {
    background: color-mix(
      in oklch,
      var(--color-success-500, #22c55e) 24%,
      transparent
    );
    color: var(--fmm-success-fg);
    text-decoration: none;
    border-radius: 0.2rem;
    padding: 0.05em 0.18em;
  }

  :global(.reader-diff-removed) {
    background: color-mix(
      in oklch,
      var(--color-error-500, #ef4444) 24%,
      transparent
    );
    color: var(--fmm-error-fg);
    text-decoration: line-through;
    border-radius: 0.2rem;
    padding: 0.05em 0.18em;
  }

  :global(.reader-timestamp-button) {
    padding: 0.05em 0.3em;
    /* Follows the reader paper theme, which can differ from the app theme. */
    border: 1px solid color-mix(in oklch, currentColor 35%, transparent);
    background: color-mix(in oklch, currentColor 8%, transparent);
    color: inherit;
    font-family:
      ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.9em;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  :global(.reader-timestamp-button:hover) {
    border-color: currentColor;
  }

  :global(.reader-timestamp-button:focus-visible) {
    outline: 2px solid currentColor;
    outline-offset: 1px;
  }

  .reader-chapter-row {
    border-color: var(--fmm-rule);
    background: transparent;
    color: var(--fmm-ink);
  }

  .reader-chapter-row:hover {
    background: var(--fmm-surface-hover);
  }

  .reader-chapter-row.is-active {
    border-color: var(--fmm-accent-border);
    background: var(--fmm-surface-active);
  }

  .reader-transcript-row {
    background: transparent;
    color: var(--fmm-ink);
  }

  button.reader-transcript-row:hover {
    background: var(--fmm-surface-hover);
  }

  .reader-transcript-row.is-active {
    background: var(--fmm-surface-active);
  }

  :global(#main-content:has(.reader-action-bar-tts)) {
    padding-bottom: calc(
      (var(--fmm-reader-bar-height) * 2) + env(safe-area-inset-bottom) + 0.75rem
    );
    scroll-padding-bottom: calc(
      (var(--fmm-reader-bar-height) * 2) + env(safe-area-inset-bottom) + 1.25rem
    );
  }

  @media (max-width: 767px) {
    .reader-article,
    .reader-article:hover {
      border: 0;
      border-radius: 0;
      background: transparent;
      box-shadow: none;
      transform: none;
    }
  }

  @media (min-width: 768px) {
    :global(#main-content:has(.reader-action-bar)) {
      padding-top: max(2rem, env(safe-area-inset-top));
      padding-inline: 2rem;
      padding-bottom: calc(4.75rem + env(safe-area-inset-bottom));
      scroll-padding-bottom: calc(5.5rem + env(safe-area-inset-bottom));
    }

    :global(#main-content:has(.reader-action-bar-tts)) {
      padding-bottom: calc(8rem + env(safe-area-inset-bottom));
      scroll-padding-bottom: calc(8.75rem + env(safe-area-inset-bottom));
    }
  }

  @media (min-width: 1024px) {
    :global(#main-content:has(.reader-action-bar-tts)) {
      padding-bottom: calc(4.75rem + env(safe-area-inset-bottom));
      scroll-padding-bottom: calc(5.5rem + env(safe-area-inset-bottom));
    }
  }
</style>
