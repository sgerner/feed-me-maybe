<script lang="ts">
  import { getContext, onDestroy, onMount, tick, untrack } from 'svelte';
  import {
    AUDIO_SKIP_MAX_SECS,
    AUDIO_SKIP_MIN_SECS,
    ENCLOSURE_PLAYBACK_RATES,
    isEnclosurePlaybackRate,
  } from '#lib/constants/audio-playback.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import PullToRefresh from '#lib/components/PullToRefresh.svelte';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import ArticleSortPills from '#lib/components/ArticleSortPills.svelte';
  import FeedConfirmDialog from '#lib/components/FeedConfirmDialog.svelte';
  import FilterRulePreviewPanel from '#lib/components/FilterRulePreviewPanel.svelte';
  import FilterRuleStatsSummary from '#lib/components/FilterRuleStatsSummary.svelte';
  import OpmlImportPreviewModal from '#lib/components/OpmlImportPreviewModal.svelte';
  import type {
    FilterRulePreviewResponse,
    FilterRuleRetroactiveApplyResponse,
    FilterRuleRetroactiveUndoResponse,
    FilterRuleStatsByCategory,
  } from '#lib/filter-rule-preview.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import {
    createOpmlImportController,
    type OpmlImportPreviewState,
  } from '#lib/client/opml-import.ts';
  import type { DiscoveredCandidateOption } from '#lib/components/FeedSubscriptionForm.svelte';
  import {
    formatPreviewPostDate,
    type FeedPreviewCandidate,
    type FeedPreviewResponse,
  } from '#lib/feed-preview.ts';
  import { parseWebScrapeSelectorsFromMetadata } from '#lib/web-scrape.ts';
  import { validateUrlRewriteRule } from '#lib/url-rewrite.ts';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar, {
    type FeedToolbarMarkAllReadConfig,
  } from '#lib/components/FeedToolbar.svelte';
  import {
    applyTriageActionToArticle,
    type ScopedMarkReadResponse,
  } from '#lib/client/triage.ts';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import {
    FEED_SNOOZE_PRESETS,
    formatSnoozedUntil,
    isFeedSnoozed,
  } from '#lib/feed-snooze.ts';
  import {
    backfillFeedOlderPosts,
    buildFeedFirstPageHref,
    cancelFeedSync,
    formatClearFeedResultToast,
    formatSavedBookmarkDeleteWarning,
    getFeedSyncAnnouncement,
    retryFailedCrawls,
    syncFeed,
  } from '#lib/feeds.ts';
  import { ARTICLE_OPEN_MODES } from '#lib/constants/article-open-modes.ts';
  import {
    DEDUP_STRATEGIES,
    normalizeDedupStrategy,
    type DedupStrategy,
  } from '#lib/constants/dedup-strategies.ts';
  import {
    ARTICLE_SORT_OPTIONS,
    isArticleSort,
    type ArticleSort,
  } from '#lib/constants/article-sort.ts';
  import { fly, fade } from 'svelte/transition';
  import { goto, refreshAll } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import { normalizeCategory } from '#lib/category.ts';
  import {
    extractClientUrlCredentials,
    extractPendingRedirectTargetUrl,
    formatUrlOriginHost,
    sanitizeDisplayHttpUrl,
    sanitizeExternalHttpUrl,
  } from '#lib/redirect-banner.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
    subscribeSessionAuth,
  } from '#lib/client/session-auth.ts';
  import { buildLoginHref } from '#lib/redirect.ts';
  import {
    getCachedArticles,
    hasSyntheticOfflineFallback,
    refreshCachedSnapshot,
    replayOfflineMutations,
    syncOfflineFeedAction,
  } from '#lib/offline/index.ts';
  import {
    createFocusGuard,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import { attachFocusTrap } from '#lib/utils/focus-trap.ts';
  import {
    buildFeedSearchHref,
    completeFeedStateMutation,
    emitFeedStateMutation,
    SHELL_FEED_STATE_CONTEXT_KEY,
    type ShellFeedStateContext,
  } from '#lib/utils/sidebar-state.ts';

  type FeedArticle = {
    id: string;
    url: string;
    external_url?: string | null;
    comments_url?: string | null;
    title: string;
    author?: string | null;
    summary?: string | null;
    image_url?: string | null;
    categories?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    read?: boolean;
    saved?: boolean;
    hidden?: boolean;
    heuristic_score?: number | null;
    combined_score?: number | null;
    reading_time_minutes?: number | null;
    feed_title?: string | null;
    feed_url?: string | null;
    feed_open_mode?: string | null;
  };

  type FeedData = {
    url?: string;
    id?: string;
    title?: string | null;
    custom_title?: boolean | number | null;
    description?: string | null;
    site_url?: string | null;
    blogroll_url?: string | null;
    next_page_url?: string | null;
    category?: string | null;
    enabled?: boolean | number;
    error_count: number;
    poll_suspended_reason?: string | null;
    last_http_status?: number | null;
    redirected_from_url?: string | null;
    article_count?: number;
    saved_count?: number;
    last_fetch_status?: string | null;
    last_fetch_at?: number | null;
    last_error?: string | null;
    open_mode?: string | null;
    default_sort?: string | null;
    dedup_strategy?: string | null;
    poll_interval_mins?: number | null;
    auto_mark_read_days?: number | null;
    max_unread_items?: number | null;
    audio_playback_rate?: number | null;
    audio_skip_intro_secs?: number | null;
    audio_skip_outro_secs?: number | null;
    hide_globally?: boolean | number | null;
    ignore_entry_updates?: boolean | number | null;
    snoozed_until?: number | null;
    use_proxy?: boolean | number | null;
    fetch_full_text?: boolean | number | null;
    css_selector?: string | null;
    auth_username?: string | null;
    has_auth_password?: boolean;
    auth_password_unreadable?: boolean;
    has_cookie_header?: boolean;
    cookie_header_unreadable?: boolean;
    has_custom_headers?: boolean;
    custom_headers_unreadable?: boolean;
    custom_header_names?: string[];
    user_agent?: string | null;
    remove_selector?: string | null;
    url_rewrite_rules?: string | null;
    block_rules?: string | null;
    keep_rules?: string | null;
    mark_read_rules?: string | null;
    auto_save_rules?: string | null;
    auto_tag_rules?: string | null;
    source_type?: string | null;
    source_metadata?: string | null;
    webhook_token_prefix?: string | null;
    has_webhook_token?: boolean;
  };

  type FeedFetchLogItem = {
    id: string;
    feedId: string;
    status: string;
    articlesFound: number;
    articlesNew: number;
    errorMessage: string;
    startedAt: number | null;
    completedAt: number | null;
    createdAt: number;
  };

  type SelectorPreviewResponse = {
    article: {
      id: string;
      title: string;
      url: string;
    };
    title: string;
    content: string;
    plainTextLength: number;
    selectorMatches: number;
    removedMatches: number;
    matchCounts: {
      selector: number;
      removed: number;
    };
    mode: 'selector' | 'readability';
    usedFallback: boolean;
    finalUrl: string;
  };

  let {
    data: pageData,
  }: {
    data: {
      articles: FeedArticle[];
      feed: FeedData;
      feedFilterRuleStats?: FilterRuleStatsByCategory | null;
      feedHealth?: {
        status?: string;
        dormant?: boolean;
        basePollIntervalMins?: number;
        effectivePollIntervalMins?: number;
        quietBackoffMultiplier?: number;
        nextDueAt?: number | null;
        lastFetchAt?: number | null;
        lastSuccessAt?: number | null;
        lastFetchStatus?: string;
        lastError?: string;
        crawlFailureCount?: number;
        crawlPendingCount?: number;
        lastCrawlError?: string;
      } | null;
      blogrollSubscription?: {
        id: string;
        url: string;
        enabled?: boolean;
      } | null;
      fetchLogs?: FeedFetchLogItem[];
      feedId: string;
      globalAutoMarkReadDays?: number;
      page: number;
      totalPages: number;
      totalArticles?: number;
      initialHasMore?: boolean;
      nextCursor?: string | null;
      hiddenContentLimit?: number | null;
      showHiddenContent?: boolean;
      unreadOnly?: boolean;
      sort?: ArticleSort;
      snapshotAt?: number;
      snapshotRevision?: number;
      proxyAvailable?: boolean;
      feedCategories?: string[];
      userId?: string | null;
      previewArticles?: Array<{
        id: string;
        url: string;
        title: string;
      }>;
      redirectTargetUrl?: string | null;
      collidingFeed?: {
        id: string;
        title: string;
        url: string;
      } | null;
      mergeTargetFeeds?: Array<{
        id: string;
        title: string;
        url: string;
        category: string | null;
      }>;
      offlineFallback?: boolean;
    };
  } = $props();

  type SettingsBaseline = {
    title: string;
    feedUrl: string;
    category: string;
    enabled: boolean;
    hideGlobally: boolean;
    ignoreEntryUpdates: boolean;
    openMode: string;
    defaultSort: string;
    dedupStrategy: DedupStrategy;
    pollInterval: string;
    autoMarkReadDays: string;
    maxUnreadItems: string;
    audioPlaybackRate: string;
    audioSkipIntroSecs: string;
    audioSkipOutroSecs: string;
    useProxy: boolean;
    fetchFullText: boolean;
    cssSelector: string;
    removeSelector: string;
    urlRewriteRules: string;
    blockRules: string;
    keepRules: string;
    markReadRules: string;
    autoSaveRules: string;
    autoTagRules: string;
    authUsername: string;
    userAgent: string;
    scrapeItemSelector: string;
    scrapeTitleSelector: string;
    scrapeLinkSelector: string;
    scrapeSummarySelector: string;
    scrapeDateSelector: string;
  };

  function createSettingsBaseline(
    sourceFeed: FeedData | undefined,
  ): SettingsBaseline {
    const scrapeSelectors = parseWebScrapeSelectorsFromMetadata(
      sourceFeed?.source_metadata,
    );
    return {
      title: String(sourceFeed?.title ?? ''),
      feedUrl: sourceFeed?.url ?? '',
      category: String(sourceFeed?.category ?? ''),
      enabled: Boolean(sourceFeed?.enabled),
      hideGlobally: Boolean(sourceFeed?.hide_globally),
      ignoreEntryUpdates: Boolean(sourceFeed?.ignore_entry_updates),
      openMode: sourceFeed?.open_mode ?? '',
      defaultSort: isArticleSort(sourceFeed?.default_sort)
        ? sourceFeed.default_sort
        : '',
      dedupStrategy: normalizeDedupStrategy(sourceFeed?.dedup_strategy),
      pollInterval:
        sourceFeed?.poll_interval_mins == null
          ? ''
          : String(sourceFeed.poll_interval_mins),
      autoMarkReadDays:
        sourceFeed?.auto_mark_read_days == null
          ? ''
          : String(sourceFeed.auto_mark_read_days),
      maxUnreadItems:
        sourceFeed?.max_unread_items == null || sourceFeed.max_unread_items <= 0
          ? ''
          : String(sourceFeed.max_unread_items),
      audioPlaybackRate:
        sourceFeed?.audio_playback_rate == null
          ? ''
          : String(sourceFeed.audio_playback_rate),
      audioSkipIntroSecs:
        sourceFeed?.audio_skip_intro_secs == null
          ? ''
          : String(sourceFeed.audio_skip_intro_secs),
      audioSkipOutroSecs:
        sourceFeed?.audio_skip_outro_secs == null
          ? ''
          : String(sourceFeed.audio_skip_outro_secs),
      useProxy: Boolean(sourceFeed?.use_proxy),
      fetchFullText: Boolean(sourceFeed?.fetch_full_text),
      cssSelector: String(sourceFeed?.css_selector ?? ''),
      removeSelector: String(sourceFeed?.remove_selector ?? ''),
      urlRewriteRules: String(sourceFeed?.url_rewrite_rules ?? ''),
      blockRules: String(sourceFeed?.block_rules ?? ''),
      keepRules: String(sourceFeed?.keep_rules ?? ''),
      markReadRules: String(sourceFeed?.mark_read_rules ?? ''),
      autoSaveRules: String(sourceFeed?.auto_save_rules ?? ''),
      autoTagRules: String(sourceFeed?.auto_tag_rules ?? ''),
      authUsername: String(sourceFeed?.auth_username ?? ''),
      userAgent: String(sourceFeed?.user_agent ?? ''),
      scrapeItemSelector: scrapeSelectors.item_selector,
      scrapeTitleSelector: scrapeSelectors.title_selector,
      scrapeLinkSelector: scrapeSelectors.link_selector,
      scrapeSummarySelector: scrapeSelectors.summary_selector ?? '',
      scrapeDateSelector: scrapeSelectors.date_selector ?? '',
    };
  }

  const initialBaseline = untrack(() => createSettingsBaseline(pageData.feed));
  let articles = $state<FeedArticle[]>(untrack(() => pageData.articles ?? []));
  let feed = $state<FeedData>(
    untrack(() => pageData.feed ?? { error_count: 0 }),
  );
  const isWebhookFeed = $derived(feed.source_type === 'webhook');
  let rotatingWebhookToken = $state(false);
  let confirmingWebhookRotate = $state(false);
  let rotatedWebhookUrl = $state('');
  let rotatedWebhookCopied = $state(false);
  let webhookRotateError = $state('');
  let showSettings = $state(
    untrack(() => pageStore.url?.searchParams?.get('settings') === '1'),
  );
  let saving = $state(false);
  let savingSelectorRules = $state(false);
  let deleting = $state(false);
  let clearing = $state(false);
  let merging = $state(false);
  let saveSuccess = $state(false);
  let confirmingAction = $state<'delete' | 'clear' | 'merge' | null>(null);
  let confirmingBannerMerge = $state(false);
  let selectedMergeTargetId = $state('');
  let confirmDialogEl = $state<HTMLDivElement | null>(null);
  let bannerConfirmDialogEl = $state<HTMLDivElement | null>(null);
  let saveButtonEl = $state<HTMLButtonElement | null>(null);
  let deleteButtonEl = $state<HTMLButtonElement | null>(null);
  let clearButtonEl = $state<HTMLButtonElement | null>(null);
  let mergeButtonEl = $state<HTMLButtonElement | null>(null);
  let bannerMergeButtonEl = $state<HTMLButtonElement | null>(null);
  let toolbarRef = $state<{ triggerMarkAllRead: () => void } | null>(null);
  let lastMarkReadArticles: FeedArticle[] = [];
  let lastRemovedMarkReadEntries: Array<{
    article: FeedArticle;
    index: number;
  }> = [];

  async function rotateWebhookToken() {
    if (rotatingWebhookToken || !feed.id) return;
    rotatingWebhookToken = true;
    webhookRotateError = '';
    rotatedWebhookCopied = false;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${feed.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'rotate_webhook_token' }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        feed?: FeedData;
        webhookUrl?: string;
      };
      if (res.status === 401) {
        markSessionExpired();
        webhookRotateError = 'Session expired. Sign in again to rotate token.';
        return;
      }
      if (!res.ok || !payload.webhookUrl) {
        webhookRotateError =
          payload.error || 'Failed to rotate webhook ingest token.';
        return;
      }
      if (payload.feed) {
        feed = { ...feed, ...payload.feed };
      }
      rotatedWebhookUrl = payload.webhookUrl;
      confirmingWebhookRotate = false;
      addToast(
        'Webhook ingest token rotated. Copy the new URL now.',
        'success',
      );
    } catch {
      webhookRotateError = 'Failed to rotate webhook ingest token.';
    } finally {
      rotatingWebhookToken = false;
    }
  }

  async function copyRotatedWebhookUrl() {
    if (!rotatedWebhookUrl) return;
    try {
      await navigator.clipboard.writeText(rotatedWebhookUrl);
      rotatedWebhookCopied = true;
      addToast('New webhook ingest URL copied.', 'success');
    } catch {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = rotatedWebhookUrl;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
        rotatedWebhookCopied = true;
        addToast('New webhook ingest URL copied.', 'success');
      } catch {
        addToast('Copy the URL manually from the field.', 'warning');
      }
    }
  }

  function handleScopedMarkReadApplied(result: ScopedMarkReadResponse): void {
    const affected = new Set(
      result.loadedAffectedArticleIds?.length
        ? result.loadedAffectedArticleIds
        : result.affectedArticleIds,
    );
    if (currentUnreadOnly) {
      const removed: Array<{ article: FeedArticle; index: number }> = [];
      const remaining: FeedArticle[] = [];
      for (let idx = 0; idx < articles.length; idx += 1) {
        const item = articles[idx];
        if (affected.has(item.id)) {
          removed.push({ article: item, index: idx });
        } else {
          remaining.push(item);
        }
      }
      lastRemovedMarkReadEntries = removed;
      articles = remaining;
      if (remaining.length === 0) {
        void refreshAll().catch(() => {});
      }
      return;
    }
    lastMarkReadArticles = articles;
    articles = articles.map((item) =>
      affected.has(item.id) ? applyTriageActionToArticle(item, 'read') : item,
    );
  }

  function handleScopedMarkReadUndo(restoredArticleIds: string[]): void {
    const restored = new Set(restoredArticleIds);
    if (currentUnreadOnly) {
      const next = [...articles];
      const entriesToRestore = lastRemovedMarkReadEntries
        .filter((entry) => restored.has(entry.article.id))
        .sort((a, b) => a.index - b.index);
      for (const entry of entriesToRestore) {
        const existingIdx = next.findIndex(
          (item) => item.id === entry.article.id,
        );
        if (existingIdx >= 0) {
          next[existingIdx] = applyTriageActionToArticle(
            entry.article,
            'unread',
          );
        } else {
          next.splice(
            Math.min(entry.index, next.length),
            0,
            applyTriageActionToArticle(entry.article, 'unread'),
          );
        }
      }
      if (entriesToRestore.length > 0) {
        articles = next;
      }
    } else {
      const previousById = new Map(
        lastMarkReadArticles.map((item) => [item.id, item]),
      );
      articles = articles.map((item) => {
        if (!restored.has(item.id)) return item;
        return (
          previousById.get(item.id) ??
          applyTriageActionToArticle(item, 'unread')
        );
      });
    }
    void refreshAll().catch(() => {});
  }

  const markAllReadConfig = $derived<FeedToolbarMarkAllReadConfig | undefined>(
    pageData.showHiddenContent
      ? undefined
      : {
          feedId: pageData.feedId ?? feed.id,
          scopeLabel: feed.title?.trim()
            ? `“${feed.title.trim()}”`
            : 'this feed',
          snapshotAt: pageData.snapshotAt,
          getLoadedArticleIds: () => articles.map((item) => item.id),
          onApplied: handleScopedMarkReadApplied,
          onUndo: handleScopedMarkReadUndo,
        },
  );

  type SaveSettingsField =
    | 'url'
    | 'poll_interval_mins'
    | 'auto_mark_read_days'
    | 'max_unread_items'
    | 'audio_playback_rate'
    | 'audio_skip_intro_secs'
    | 'audio_skip_outro_secs'
    | 'css_selector'
    | 'auth_username'
    | 'auth_password'
    | 'cookie_header'
    | 'custom_headers'
    | 'user_agent'
    | 'default_sort'
    | 'remove_selector'
    | 'url_rewrite_rules'
    | 'block_rules'
    | 'keep_rules'
    | 'mark_read_rules'
    | 'auto_save_rules'
    | 'auto_tag_rules'
    | 'item_selector'
    | 'title_selector'
    | 'link_selector'
    | 'summary_selector'
    | 'date_selector';

  // Settings form state + baseline snapshot for dirty tracking
  let baseline = $state<SettingsBaseline>(initialBaseline);
  let title = $state(initialBaseline.title);
  let feedUrl = $state(initialBaseline.feedUrl);
  let saveError = $state('');
  let saveErrorField = $state<SaveSettingsField | null>(null);
  let category = $state(initialBaseline.category);
  let enabled = $state(initialBaseline.enabled);
  let hideGlobally = $state(initialBaseline.hideGlobally);
  let ignoreEntryUpdates = $state(initialBaseline.ignoreEntryUpdates);
  let snoozeBusy = $state(false);
  let snoozeActionsEl: HTMLDivElement | null = $state(null);
  const snoozedUntil = $derived(
    typeof feed.snoozed_until === 'number' &&
      Number.isFinite(feed.snoozed_until)
      ? feed.snoozed_until
      : null,
  );
  const isSnoozed = $derived(isFeedSnoozed(snoozedUntil));
  let openMode = $state(initialBaseline.openMode);
  let defaultSort = $state(initialBaseline.defaultSort);
  let dedupStrategy = $state<DedupStrategy>(initialBaseline.dedupStrategy);
  const selectedDedupStrategyInfo = $derived(
    DEDUP_STRATEGIES.find((option) => option.value === dedupStrategy) ??
      DEDUP_STRATEGIES[0],
  );
  let pollInterval = $state<string | number | null>(
    initialBaseline.pollInterval,
  );
  let autoMarkReadDays = $state<string | number | null>(
    initialBaseline.autoMarkReadDays,
  );
  let maxUnreadItems = $state<string | number | null>(
    initialBaseline.maxUnreadItems,
  );
  const globalAutoMarkReadDays = $derived(pageData.globalAutoMarkReadDays ?? 0);
  let audioPlaybackRate = $state(initialBaseline.audioPlaybackRate);
  let audioSkipIntroSecs = $state<string | number | null>(
    initialBaseline.audioSkipIntroSecs,
  );
  let audioSkipOutroSecs = $state<string | number | null>(
    initialBaseline.audioSkipOutroSecs,
  );
  let useProxy = $state(initialBaseline.useProxy);
  let fetchFullText = $state(initialBaseline.fetchFullText);
  let cssSelector = $state(initialBaseline.cssSelector);
  let authUsername = $state(initialBaseline.authUsername);
  let authPassword = $state('');
  let clearAuthPassword = $state(false);
  let cookieHeader = $state('');
  let clearCookieHeader = $state(false);
  let customHeaders = $state('');
  let clearCustomHeaders = $state(false);
  let userAgent = $state(initialBaseline.userAgent);

  const hasConfiguredSensitiveHeaders = $derived(
    Boolean(
      authUsername.trim() ||
      authPassword.length > 0 ||
      ((feed.has_auth_password || feed.auth_password_unreadable) &&
        !clearAuthPassword) ||
      cookieHeader.trim().length > 0 ||
      ((feed.has_cookie_header || feed.cookie_header_unreadable) &&
        !clearCookieHeader) ||
      customHeaders.trim().length > 0 ||
      ((feed.has_custom_headers || feed.custom_headers_unreadable) &&
        !clearCustomHeaders),
    ),
  );

  type ConnectionTestResult =
    | {
        ok: true;
        httpStatus: number;
        format: string;
        itemCount: number;
        title: string;
        usedProxy: boolean;
        proxyBypassedForAuth: boolean;
      }
    | {
        ok: false;
        error: string;
        httpStatus: number | null;
        usedProxy: boolean;
        proxyBypassedForAuth: boolean;
      };

  let testingConnection = $state(false);
  let connectionTestResult = $state<ConnectionTestResult | null>(null);
  let testConnectionButtonEl = $state<HTMLButtonElement | null>(null);

  let removeSelector = $state(initialBaseline.removeSelector);
  let urlRewriteRules = $state(initialBaseline.urlRewriteRules);
  let blockRules = $state(initialBaseline.blockRules);
  let keepRules = $state(initialBaseline.keepRules);
  let markReadRules = $state(initialBaseline.markReadRules);
  let autoSaveRules = $state(initialBaseline.autoSaveRules);
  let autoTagRules = $state(initialBaseline.autoTagRules);
  let scrapeItemSelector = $state(initialBaseline.scrapeItemSelector);
  let scrapeTitleSelector = $state(initialBaseline.scrapeTitleSelector);
  let scrapeLinkSelector = $state(initialBaseline.scrapeLinkSelector);
  let scrapeSummarySelector = $state(initialBaseline.scrapeSummarySelector);
  let scrapeDateSelector = $state(initialBaseline.scrapeDateSelector);
  let scrapePreviewLoading = $state(false);
  let scrapePreviewError = $state('');
  let scrapePreviewCandidate = $state<FeedPreviewCandidate | null>(null);
  let reloadingArticles = $state(false);

  // Live selector preview drawer state
  let showPreviewDrawer = $state(false);
  let selectedPreviewArticleId = $state('');
  let previewLoading = $state(false);
  let previewError = $state('');
  let previewResult = $state<SelectorPreviewResponse | null>(null);
  let showPreviewHtmlSource = $state(false);
  let previewTriggerEl = $state<HTMLButtonElement | null>(null);
  let previewDrawerEl = $state<HTMLElement | null>(null);
  let previewTestButtonEl = $state<HTMLButtonElement | null>(null);
  let previewModeToggleEl = $state<HTMLButtonElement | null>(null);
  let previewPreviouslyFocused: HTMLElement | null = null;
  let previewRestoreFocusOnClose = true;
  let reloadButtonEl = $state<HTMLButtonElement | null>(null);
  let filterPreviewOpen = $state(false);
  let filterPreviewLoading = $state(false);
  let filterPreviewError = $state('');
  let filterPreviewResult = $state<FilterRulePreviewResponse | null>(null);
  let feedFilterRuleStats = $state<FilterRuleStatsByCategory | null>(
    untrack(() => pageData.feedFilterRuleStats ?? null),
  );
  let filterApplyLoading = $state(false);
  let filterApplyError = $state('');
  let filterApplyResult = $state<FilterRuleRetroactiveApplyResponse | null>(
    null,
  );
  let filterUndoLoading = $state(false);
  let filterUndoError = $state('');
  let filterUndoResult = $state<FilterRuleRetroactiveUndoResponse | null>(null);
  let filterPreviewSnapshot = $state<{
    blockRules: string;
    keepRules: string;
    markReadRules: string;
    autoSaveRules: string;
    autoTagRules: string;
  } | null>(null);
  let filterPreviewTriggerEl = $state<HTMLButtonElement | null>(null);
  let filterPreviewRequest = 0;
  const filterPreviewStale = $derived(
    filterPreviewResult !== null &&
      filterPreviewSnapshot !== null &&
      (blockRules !== filterPreviewSnapshot.blockRules ||
        keepRules !== filterPreviewSnapshot.keepRules ||
        markReadRules !== filterPreviewSnapshot.markReadRules ||
        autoSaveRules !== filterPreviewSnapshot.autoSaveRules ||
        autoTagRules !== filterPreviewSnapshot.autoTagRules),
  );
  let urlCandidates = $state<DiscoveredCandidateOption[]>([]);
  let selectedCandidateUrl = $state('');
  let submittedDiscoveryUrl = $state('');
  let candidateFallbackAuth = $state<{
    origin: string | null;
    username: string;
    password: string;
  } | null>(null);
  let feedUrlInputEl = $state<HTMLInputElement | null>(null);
  let candidateFieldsetEl = $state<HTMLFieldSetElement | null>(null);
  let changeCandidateUrlBtnEl = $state<HTMLButtonElement | null>(null);
  let lastSyncedFeedId = untrack(() => pageData.feedId ?? '');
  let lastSettingsQuerySearch = untrack(() => pageStore.url?.search ?? '');
  let unmounted = false;
  let sessionExpired = $state(false);
  const signInHref = $derived(
    buildLoginHref(
      pageStore.url
        ? `${pageStore.url.pathname}${pageStore.url.search}${pageStore.url.hash}`
        : `/feeds/${pageData.feedId}`,
    ),
  );

  onMount(() => {
    return subscribeSessionAuth((expired) => {
      sessionExpired = expired;
    });
  });

  onDestroy(() => {
    unmounted = true;
  });

  const isSelectingCandidate = $derived(urlCandidates.length > 0);
  const titleDirty = $derived(title.trim() !== baseline.title.trim());
  const feedUrlDirty = $derived(
    isSelectingCandidate || feedUrl.trim() !== baseline.feedUrl.trim(),
  );
  const categoryDirty = $derived(
    normalizeCategory(category) !== normalizeCategory(baseline.category),
  );
  const openModeDirty = $derived(
    (openMode || '') !== (baseline.openMode || ''),
  );
  const defaultSortDirty = $derived(
    (defaultSort || '') !== (baseline.defaultSort || ''),
  );
  const dedupStrategyDirty = $derived(dedupStrategy !== baseline.dedupStrategy);
  const pollIntervalDirty = $derived(
    String(pollInterval ?? '').trim() !== baseline.pollInterval.trim(),
  );
  const autoMarkReadDaysDirty = $derived(
    String(autoMarkReadDays ?? '').trim() !== baseline.autoMarkReadDays.trim(),
  );
  const maxUnreadItemsDirty = $derived(
    String(maxUnreadItems ?? '').trim() !== baseline.maxUnreadItems.trim(),
  );
  const audioPlaybackRateDirty = $derived(
    (audioPlaybackRate || '') !== (baseline.audioPlaybackRate || ''),
  );
  const audioSkipIntroSecsDirty = $derived(
    String(audioSkipIntroSecs ?? '').trim() !==
      baseline.audioSkipIntroSecs.trim(),
  );
  const audioSkipOutroSecsDirty = $derived(
    String(audioSkipOutroSecs ?? '').trim() !==
      baseline.audioSkipOutroSecs.trim(),
  );
  const enabledDirty = $derived(enabled !== baseline.enabled);
  const hideGloballyDirty = $derived(hideGlobally !== baseline.hideGlobally);
  const ignoreEntryUpdatesDirty = $derived(
    ignoreEntryUpdates !== baseline.ignoreEntryUpdates,
  );
  const useProxyDirty = $derived(useProxy !== baseline.useProxy);
  const fetchFullTextDirty = $derived(fetchFullText !== baseline.fetchFullText);
  const cssSelectorDirty = $derived(
    cssSelector.trim() !== baseline.cssSelector.trim(),
  );
  const removeSelectorDirty = $derived(
    removeSelector.trim() !== baseline.removeSelector.trim(),
  );
  const urlRewriteRulesDirty = $derived(
    urlRewriteRules.trim() !== baseline.urlRewriteRules.trim(),
  );
  const urlRewriteRulesValidation = $derived(
    validateUrlRewriteRule(urlRewriteRules),
  );
  const urlRewriteRulesInlineError = $derived(
    urlRewriteRulesValidation.valid ? '' : urlRewriteRulesValidation.error,
  );
  const blockRulesDirty = $derived(
    blockRules.trim() !== baseline.blockRules.trim(),
  );
  const keepRulesDirty = $derived(
    keepRules.trim() !== baseline.keepRules.trim(),
  );
  const markReadRulesDirty = $derived(
    markReadRules.trim() !== baseline.markReadRules.trim(),
  );
  const autoSaveRulesDirty = $derived(
    autoSaveRules.trim() !== baseline.autoSaveRules.trim(),
  );
  const autoTagRulesDirty = $derived(
    autoTagRules.trim() !== baseline.autoTagRules.trim(),
  );
  const filterRulesDirty = $derived(
    blockRulesDirty ||
      keepRulesDirty ||
      markReadRulesDirty ||
      autoSaveRulesDirty ||
      autoTagRulesDirty,
  );
  const authUsernameDirty = $derived(
    authUsername.trim() !== baseline.authUsername.trim(),
  );
  const authPasswordDirty = $derived(
    authPassword.length > 0 || clearAuthPassword,
  );
  const cookieHeaderDirty = $derived(
    cookieHeader.trim().length > 0 || clearCookieHeader,
  );
  const customHeadersDirty = $derived(
    customHeaders.trim().length > 0 || clearCustomHeaders,
  );
  const userAgentDirty = $derived(
    userAgent.trim() !== baseline.userAgent.trim(),
  );
  const scrapeItemSelectorDirty = $derived(
    scrapeItemSelector.trim() !== baseline.scrapeItemSelector.trim(),
  );
  const scrapeTitleSelectorDirty = $derived(
    scrapeTitleSelector.trim() !== baseline.scrapeTitleSelector.trim(),
  );
  const scrapeLinkSelectorDirty = $derived(
    scrapeLinkSelector.trim() !== baseline.scrapeLinkSelector.trim(),
  );
  const scrapeSummarySelectorDirty = $derived(
    scrapeSummarySelector.trim() !== baseline.scrapeSummarySelector.trim(),
  );
  const scrapeDateSelectorDirty = $derived(
    scrapeDateSelector.trim() !== baseline.scrapeDateSelector.trim(),
  );
  const dirtyFieldCount = $derived(
    [
      titleDirty,
      feedUrlDirty,
      categoryDirty,
      openModeDirty,
      defaultSortDirty,
      dedupStrategyDirty,
      pollIntervalDirty,
      autoMarkReadDaysDirty,
      maxUnreadItemsDirty,
      audioPlaybackRateDirty,
      audioSkipIntroSecsDirty,
      audioSkipOutroSecsDirty,
      enabledDirty,
      hideGloballyDirty,
      ignoreEntryUpdatesDirty,
      useProxyDirty,
      fetchFullTextDirty,
      cssSelectorDirty,
      removeSelectorDirty,
      urlRewriteRulesDirty,
      blockRulesDirty,
      keepRulesDirty,
      markReadRulesDirty,
      autoSaveRulesDirty,
      autoTagRulesDirty,
      authUsernameDirty,
      authPasswordDirty,
      cookieHeaderDirty,
      customHeadersDirty,
      userAgentDirty,
      scrapeItemSelectorDirty,
      scrapeTitleSelectorDirty,
      scrapeLinkSelectorDirty,
      scrapeSummarySelectorDirty,
      scrapeDateSelectorDirty,
    ].filter(Boolean).length,
  );
  const previewSampleArticles = $derived(
    Array.isArray(pageData.previewArticles) &&
      pageData.previewArticles.length > 0
      ? pageData.previewArticles
      : articles,
  );
  const hasPreviewSamples = $derived(previewSampleArticles.length > 0);
  const previewTriggerDisabled = $derived(previewLoading || !hasPreviewSamples);
  const selectedCandidate = $derived(
    urlCandidates.find(
      (candidate) =>
        candidate.url === selectedCandidateUrl && !candidate.alreadySubscribed,
    ) ?? null,
  );
  const allCandidatesSubscribed = $derived(
    isSelectingCandidate &&
      urlCandidates.every((candidate) => Boolean(candidate.alreadySubscribed)),
  );
  const saveInactive = $derived(
    saving || (isSelectingCandidate ? !selectedCandidate : !feedUrl.trim()),
  );

  function formatBadgeLabel(format: string | undefined): string {
    if (format === 'atom') return 'Atom';
    if (format === 'json') return 'JSON';
    if (format === 'reddit') return 'Reddit';
    if (format === 'web_scrape') return 'Web scrape';
    return 'RSS';
  }

  async function resetCandidateSelection() {
    if (saving) return;
    urlCandidates = [];
    selectedCandidateUrl = '';
    submittedDiscoveryUrl = '';
    candidateFallbackAuth = null;
    saveError = '';
    saveErrorField = null;
    await tick();
    feedUrlInputEl?.focus();
  }

  let syncing = $state(false);
  let backfilling = $state(false);
  let activeBackfillRunId = 0;
  let backfillButtonEl = $state<HTMLButtonElement | null>(null);
  let retryingCrawls = $state(false);
  let retryCrawlsButtonEl = $state<HTMLButtonElement | null>(null);
  let syncStatusAnnouncement = $state('');
  let activeSyncRunId = 0;
  let refreshButtonEl = $state<HTMLButtonElement | null>(null);
  let settingsButtonEl = $state<HTMLButtonElement | null>(null);
  let settingsPanelEl = $state<HTMLDivElement | null>(null);
  let bannerAction = $state<'authorize' | 'pause' | 'discover' | null>(null);
  let bannerError = $state('');
  let pendingCredentialRedirectConfirm = $state(false);
  let authorizeRedirectBtnEl = $state<HTMLButtonElement | null>(null);
  let pauseRedirectBtnEl = $state<HTMLButtonElement | null>(null);

  const showRedirectBanner = $derived(
    Boolean(feed.enabled) &&
      (feed.poll_suspended_reason === 'auth_redirect' ||
        feed.poll_suspended_reason === 'duplicate_redirect'),
  );
  const showSuspensionBanner = $derived(
    Boolean(feed.enabled) &&
      !showRedirectBanner &&
      (feed.poll_suspended_reason === 'gone_410' ||
        feed.poll_suspended_reason === 'error_limit' ||
        feed.poll_suspended_reason === 'credentials_unreadable' ||
        Boolean(feed.auth_password_unreadable) ||
        Boolean(feed.cookie_header_unreadable) ||
        Boolean(feed.custom_headers_unreadable)),
  );
  const redirectBannerTargetUrl = $derived(
    pageData.redirectTargetUrl ||
      extractPendingRedirectTargetUrl(feed.source_metadata, feed.last_error),
  );
  const redirectFromHost = $derived(formatUrlOriginHost(feed.url));
  const redirectToHost = $derived(formatUrlOriginHost(redirectBannerTargetUrl));
  const redirectFromDisplay = $derived(
    redirectFromHost || sanitizeDisplayHttpUrl(feed.url) || 'original origin',
  );
  const redirectToDisplay = $derived(
    redirectToHost || redirectBannerTargetUrl || 'new publisher origin',
  );
  const redirectCredentialLabel = $derived.by(() => {
    const parts: string[] = [];
    if (feed.auth_username || feed.has_auth_password) {
      parts.push('Basic Auth');
    }
    if (feed.has_cookie_header) {
      parts.push('cookie');
    }
    if (feed.has_custom_headers) {
      parts.push('custom header');
    }
    if (parts.length === 0) return 'saved credentials';
    if (parts.length === 1) return `saved ${parts[0]} credentials`;
    if (parts.length === 2) {
      return `saved ${parts[0]} and ${parts[1]} credentials`;
    }
    return `saved ${parts[0]}, ${parts[1]}, and ${parts[2]} credentials`;
  });
  const blockedCrawlCount = $derived(
    Math.max(0, Number(pageData.feedHealth?.crawlFailureCount || 0)),
  );
  const bannerBusy = $derived(bannerAction !== null);
  const validatedSiteUrl = $derived(
    sanitizeExternalHttpUrl(feed.site_url ?? pageData.feed?.site_url),
  );
  const validatedBlogrollUrl = $derived(
    sanitizeExternalHttpUrl(feed.blogroll_url ?? pageData.feed?.blogroll_url),
  );
  const validatedNextPageUrl = $derived(
    sanitizeExternalHttpUrl(feed.next_page_url),
  );
  let importingBlogroll = $state(false);
  let followingBlogroll = $state(false);
  let blogrollFollowNotice = $state('');
  let blogrollFollowError = $state('');
  let blogrollFollowOverride = $state<boolean | null>(null);
  let blogrollOpmlPreview = $state<OpmlImportPreviewState | null>(null);
  let blogrollOpmlPreviewBusy = $state(false);
  let viewBlogrollButtonEl = $state<HTMLButtonElement | null>(null);
  const isBlogrollFollowed = $derived(
    blogrollFollowOverride ?? Boolean(pageData.blogrollSubscription),
  );

  async function handleFollowBlogroll() {
    if (!validatedBlogrollUrl || followingBlogroll) return;
    followingBlogroll = true;
    blogrollFollowNotice = '';
    blogrollFollowError = '';
    try {
      const res = await fetchWithCsrf('/api/opml/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: validatedBlogrollUrl, syncNow: true }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        created?: boolean;
        error?: string;
        sync?: {
          status?: string;
          added?: number;
          skippedOverflow?: number;
          error?: string;
        };
      };
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        blogrollFollowError =
          'Session expired — sign in to follow this blogroll.';
        addToast(blogrollFollowError, 'error');
        return;
      }
      if (!res.ok) {
        blogrollFollowError =
          payload.error || 'Could not follow this blogroll.';
        addToast(blogrollFollowError, 'error');
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      blogrollFollowOverride = true;
      const sync = payload.sync;
      if (sync?.status === 'error') {
        blogrollFollowError =
          sync.error || 'Followed blogroll, but initial sync failed.';
        addToast(blogrollFollowError, 'warning');
      } else {
        const added = Number(sync?.added ?? 0);
        const overflow = Number(sync?.skippedOverflow ?? 0);
        const base =
          added > 0
            ? `Following blogroll · added ${added} new ${added === 1 ? 'feed' : 'feeds'}`
            : payload.created === false
              ? 'Already following blogroll · up to date'
              : 'Following blogroll · all listed feeds already subscribed';
        blogrollFollowNotice =
          overflow > 0 ? `${base} (${overflow} deferred to next sync)` : base;
        addToast(blogrollFollowNotice, 'success');
      }
      await refreshAll();
    } catch {
      blogrollFollowError = 'Could not follow this blogroll.';
      addToast(blogrollFollowError, 'error');
    } finally {
      followingBlogroll = false;
    }
  }

  const blogrollOpmlImport = createOpmlImportController({
    getUserScope: () => String(pageStore.data?.userId || 'admin'),
    isBusy: () => importingBlogroll || blogrollOpmlPreviewBusy,
    setBusy: (busy) => {
      importingBlogroll = busy;
    },
    setResult: () => {},
    setError: () => {},
    setErrorsOpen: () => {},
    getErrorsDetailsEl: () => null,
    getRemoteUrl: () => validatedBlogrollUrl ?? '',
    setRemoteUrl: () => {},
    getFileTriggerEl: () => viewBlogrollButtonEl,
    getRemoteInputEl: () => viewBlogrollButtonEl,
    getRemoteSubmitEl: () => viewBlogrollButtonEl,
    setPreview: (state) => {
      blogrollOpmlPreview = state;
    },
    setPreviewBusy: (busy) => {
      blogrollOpmlPreviewBusy = busy;
    },
    fallbackFocus: [() => viewBlogrollButtonEl, () => settingsButtonEl],
    refresh: async () => {
      await refreshAll();
    },
  });
  const siteDisplayLabel = $derived(
    formatUrlOriginHost(validatedSiteUrl) || validatedSiteUrl || '',
  );
  const plainFeedDescription = $derived(
    String(feed.description ?? pageData.feed?.description ?? '').trim(),
  );
  const diagnosticLastCheckAt = $derived(
    pageData.feedHealth?.lastFetchAt ??
      feed.last_fetch_at ??
      pageData.feed?.last_fetch_at ??
      pageData.feedHealth?.lastSuccessAt ??
      null,
  );
  const diagnosticIntervalMins = $derived(
    pageData.feedHealth?.effectivePollIntervalMins ??
      (Number(
        feed.poll_interval_mins ?? pageData.feed?.poll_interval_mins ?? 0,
      ) > 0
        ? Number(feed.poll_interval_mins ?? pageData.feed?.poll_interval_mins)
        : null),
  );
  const diagnosticQuietMultiplier = $derived(
    Math.max(1, Number(pageData.feedHealth?.quietBackoffMultiplier ?? 1)),
  );
  const diagnosticNextDueAt = $derived(pageData.feedHealth?.nextDueAt ?? null);
  const hasPollDiagnostics = $derived(
    Boolean(
      pageData.feedHealth?.effectivePollIntervalMins !== undefined ||
      pageData.feedHealth?.lastFetchAt !== undefined ||
      pageData.feedHealth?.nextDueAt !== undefined ||
      diagnosticLastCheckAt !== null,
    ),
  );
  const recentFetchLogs = $derived(
    Array.isArray(pageData.fetchLogs) ? pageData.fetchLogs.slice(0, 15) : null,
  );

  function formatDiagnosticPastTime(timestamp: number | null): string {
    if (!timestamp) return 'Never';
    const refNow = pageData.snapshotAt ?? Date.now();
    const diffMins = Math.max(0, Math.floor((refNow - timestamp) / 60_000));
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffMins < 1440) return `${Math.floor(diffMins / 60)}h ago`;
    return `${Math.floor(diffMins / 1440)}d ago`;
  }

  function formatDiagnosticNextDue(
    nextDueAt: number | null,
    isEnabled: boolean,
    isSuspended: boolean,
  ): string {
    if (!isEnabled) return 'Paused';
    if (isSuspended) return 'Suspended';
    if (nextDueAt == null) return 'Scheduled';
    const refNow = pageData.snapshotAt ?? Date.now();
    const deltaMins = Math.ceil((nextDueAt - refNow) / 60_000);
    if (deltaMins <= 0) return 'Due now';
    if (deltaMins < 60) return `in ${deltaMins}m`;
    if (deltaMins < 1440) return `in ${Math.round(deltaMins / 60)}h`;
    return `in ${Math.round(deltaMins / 1440)}d`;
  }

  function formatFetchLogStatus(status: string): string {
    switch (status) {
      case 'success':
        return 'Success';
      case 'error':
        return 'Error';
      case 'canceled':
        return 'Canceled';
      case 'fetching':
        return 'Syncing';
      case 'pending':
        return 'Pending';
      default:
        return status || 'Unknown';
    }
  }

  function fetchLogStatusStyle(status: string): string {
    if (status === 'success') {
      return 'background: color-mix(in oklch, var(--color-success-500) 14%, transparent); color: var(--color-success-300);';
    }
    if (status === 'error') {
      return 'background: color-mix(in oklch, var(--color-error-500) 14%, transparent); color: var(--color-error-300);';
    }
    if (status === 'fetching' || status === 'pending') {
      return 'background: color-mix(in oklch, var(--color-primary-500) 14%, transparent); color: var(--color-primary-300);';
    }
    return 'background: color-mix(in oklch, var(--color-surface-300) 14%, transparent); color: var(--color-surface-300);';
  }

  function formatFetchLogTimestamp(log: FeedFetchLogItem): string {
    const ts = log.completedAt ?? log.startedAt ?? log.createdAt;
    if (!ts) return 'Unknown time';
    try {
      return new Date(ts).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return new Date(ts).toISOString();
    }
  }

  async function handleRetryCrawls() {
    if (retryingCrawls) return;
    const focusGuard = createFocusGuard(retryCrawlsButtonEl);
    retryingCrawls = true;
    try {
      const queued = await retryFailedCrawls({ feedId: pageData.feedId });
      if (queued !== false) {
        try {
          await refreshAll();
        } catch {
          // Preserve retry toast if background reload fails.
        }
      }
    } finally {
      retryingCrawls = false;
      if (focusGuard.shouldRestore()) {
        await tick();
        focusGuard.restore([() => retryCrawlsButtonEl, () => refreshButtonEl]);
      }
    }
  }

  async function handleBackfill() {
    if (backfilling || !feed.enabled || !validatedNextPageUrl) return;
    const targetFeedId = pageData.feedId;
    const runId = ++activeBackfillRunId;
    const focusGuard = createFocusGuard(backfillButtonEl);
    backfilling = true;
    try {
      const result = await backfillFeedOlderPosts(targetFeedId, {
        onCursorUpdate: (nextPageUrl) => {
          if (runId !== activeBackfillRunId || pageData.feedId !== targetFeedId)
            return;
          feed = {
            ...feed,
            next_page_url: nextPageUrl,
          };
        },
      });
      if (runId !== activeBackfillRunId || pageData.feedId !== targetFeedId)
        return;
      if (result !== false) {
        feed = {
          ...feed,
          next_page_url: result.nextPageUrl,
        };
        if (result.articlesNew > 0) {
          try {
            await refreshAll();
          } catch {
            // Preserve backfill toast if background reload fails.
          }
        }
      }
    } finally {
      if (runId === activeBackfillRunId) {
        backfilling = false;
      }
      if (
        runId === activeBackfillRunId &&
        pageData.feedId === targetFeedId &&
        focusGuard.shouldRestore()
      ) {
        await tick();
        focusGuard.restore([() => backfillButtonEl, () => refreshButtonEl]);
      }
    }
  }

  const SELECT_ACTIVATION_KEYS: ReadonlyArray<string> = [
    ' ',
    'Spacebar',
    'Enter',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'PageUp',
    'PageDown',
  ];

  function inferSaveErrorField(
    explicitField: unknown,
    message: string,
  ): SaveSettingsField | null {
    if (
      explicitField === 'url' ||
      explicitField === 'default_sort' ||
      explicitField === 'poll_interval_mins' ||
      explicitField === 'auto_mark_read_days' ||
      explicitField === 'max_unread_items' ||
      explicitField === 'audio_playback_rate' ||
      explicitField === 'audio_skip_intro_secs' ||
      explicitField === 'audio_skip_outro_secs' ||
      explicitField === 'css_selector' ||
      explicitField === 'auth_username' ||
      explicitField === 'auth_password' ||
      explicitField === 'cookie_header' ||
      explicitField === 'custom_headers' ||
      explicitField === 'user_agent' ||
      explicitField === 'remove_selector' ||
      explicitField === 'url_rewrite_rules' ||
      explicitField === 'block_rules' ||
      explicitField === 'keep_rules' ||
      explicitField === 'mark_read_rules' ||
      explicitField === 'auto_save_rules' ||
      explicitField === 'auto_tag_rules' ||
      explicitField === 'item_selector' ||
      explicitField === 'title_selector' ||
      explicitField === 'link_selector' ||
      explicitField === 'summary_selector' ||
      explicitField === 'date_selector'
    ) {
      return explicitField;
    }
    const lower = message.toLowerCase();
    if (
      lower.includes('auto_tag_rules') ||
      lower.includes('auto-tag rule') ||
      lower.includes('auto tag rule')
    ) {
      return 'auto_tag_rules';
    }
    if (
      lower.includes('auto_save_rules') ||
      lower.includes('auto-save rule') ||
      lower.includes('auto save rule')
    ) {
      return 'auto_save_rules';
    }
    if (
      lower.includes('mark_read_rules') ||
      lower.includes('mark-read rule') ||
      lower.includes('mark read rule')
    ) {
      return 'mark_read_rules';
    }
    if (lower.includes('keep_rules') || lower.includes('keep rule')) {
      return 'keep_rules';
    }
    if (lower.includes('block_rules') || lower.includes('block rule')) {
      return 'block_rules';
    }
    if (lower.includes('url_rewrite_rules') || lower.includes('url rewrite')) {
      return 'url_rewrite_rules';
    }
    if (lower.includes('remove')) {
      return 'remove_selector';
    }
    if (lower.includes('css') || lower.includes('selector')) {
      return 'css_selector';
    }
    if (
      lower.includes('auto_mark_read_days') ||
      lower.includes('auto-mark-read') ||
      lower.includes('auto mark read')
    ) {
      return 'auto_mark_read_days';
    }
    if (
      lower.includes('max_unread_items') ||
      lower.includes('max unread') ||
      lower.includes('unread cap')
    ) {
      return 'max_unread_items';
    }
    if (
      lower.includes('audio_playback_rate') ||
      lower.includes('playback speed') ||
      lower.includes('playback rate')
    ) {
      return 'audio_playback_rate';
    }
    if (
      lower.includes('audio_skip_intro_secs') ||
      lower.includes('intro skip')
    ) {
      return 'audio_skip_intro_secs';
    }
    if (
      lower.includes('audio_skip_outro_secs') ||
      lower.includes('outro skip')
    ) {
      return 'audio_skip_outro_secs';
    }
    if (lower.includes('poll') || lower.includes('interval')) {
      return 'poll_interval_mins';
    }
    if (lower.includes('username')) {
      return 'auth_username';
    }
    if (lower.includes('password')) {
      return 'auth_password';
    }
    if (lower.includes('cookie')) {
      return 'cookie_header';
    }
    if (
      lower.includes('custom header') ||
      lower.includes('custom_headers') ||
      lower.includes('authorization header')
    ) {
      return 'custom_headers';
    }
    if (lower.includes('user-agent') || lower.includes('user_agent')) {
      return 'user_agent';
    }
    if (
      lower.includes('url') ||
      lower.includes('redirect') ||
      lower.includes('already subscribed') ||
      lower.includes('source type')
    ) {
      return 'url';
    }
    return null;
  }

  function cancelActiveClientSync(targetFeedId = pageData.feedId) {
    activeSyncRunId += 1;
    cancelFeedSync(targetFeedId);
    syncing = false;
  }

  const shellFeedState = getContext<ShellFeedStateContext | undefined>(
    SHELL_FEED_STATE_CONTEXT_KEY,
  );
  const savedBookmarkCount = $derived(
    Math.max(0, Math.floor(Number(feed.saved_count || 0))),
  );
  const feedArticleCount = $derived(
    Math.max(0, Math.floor(Number(feed.article_count ?? articles.length ?? 0))),
  );
  const mergeTargetOptions = $derived.by(() => {
    if (Array.isArray(pageData.mergeTargetFeeds)) {
      return pageData.mergeTargetFeeds.filter(
        (item) => item.id !== pageData.feedId,
      );
    }
    const shellFeeds = shellFeedState?.getFeeds() ?? [];
    return shellFeeds
      .filter((item) => item.id !== pageData.feedId)
      .map((item) => ({
        id: item.id,
        title: item.title?.trim() || item.url || item.id,
        url: item.url || '',
        category: item.category ?? null,
      }))
      .sort((left, right) => left.title.localeCompare(right.title));
  });
  const selectedMergeTarget = $derived(
    mergeTargetOptions.find((item) => item.id === selectedMergeTargetId) ??
      null,
  );
  const mergeCountSummary = $derived.by(() => {
    const articleLabel = feedArticleCount === 1 ? 'article' : 'articles';
    const savedLabel =
      savedBookmarkCount === 1 ? 'saved bookmark' : 'saved bookmarks';
    if (savedBookmarkCount > 0) {
      return `${feedArticleCount} ${articleLabel} (${savedBookmarkCount} ${savedLabel}) will be transferred and deduplicated.`;
    }
    return `${feedArticleCount} ${articleLabel} (0 saved bookmarks) will be transferred and deduplicated.`;
  });
  const availableCategories = $derived.by(() => {
    const shellCats = shellFeedState?.getFeedCategories();
    const raw: unknown[] = Array.isArray(pageData.feedCategories)
      ? pageData.feedCategories
      : Array.isArray(shellCats) && shellCats.length > 0
        ? (shellCats as unknown[])
        : Array.isArray(pageStore.data?.feedCategories)
          ? (pageStore.data.feedCategories as unknown[])
          : [];
    return Array.from(
      new Set(
        raw
          .map((value: unknown) => normalizeCategory(String(value)))
          .filter((value: string) => value.length > 0),
      ),
    ).sort((left: string, right: string) => left.localeCompare(right));
  });
  const offlineScope = $derived(
    String(
      pageData.userId ||
        shellFeedState?.getUserId() ||
        pageStore.data?.userId ||
        'admin',
    ),
  );

  const globalDefaultArticleSort = $derived<ArticleSort>(
    pageStore.data?.globalSettings?.defaultArticleSort === 'newest' ||
      pageStore.data?.globalSettings?.defaultArticleSort === 'oldest'
      ? pageStore.data.globalSettings.defaultArticleSort
      : 'ranked',
  );
  const globalDefaultArticleSortLabel = $derived(
    ARTICLE_SORT_OPTIONS.find(
      (option) => option.value === globalDefaultArticleSort,
    )?.label ?? 'Ranked',
  );
  const defaultArticleSort = $derived<ArticleSort>(
    isArticleSort(feed.default_sort)
      ? feed.default_sort
      : globalDefaultArticleSort,
  );
  const serverDefaultFeedFilter = $derived<'all' | 'unread'>(
    pageStore.data?.globalSettings?.defaultFeedFilter === 'unread'
      ? 'unread'
      : 'all',
  );
  let savedDefaultFeedFilterOverride = $state<'all' | 'unread' | null>(null);

  $effect(() => {
    void serverDefaultFeedFilter;
    savedDefaultFeedFilterOverride = null;
  });

  $effect(() => {
    if (typeof window === 'undefined') return;
    const handleStreamDefaultsSaved = (event: Event) => {
      const detail = (
        event as CustomEvent<{ feedFilter?: unknown } | undefined>
      ).detail;
      if (detail?.feedFilter === 'all' || detail?.feedFilter === 'unread') {
        savedDefaultFeedFilterOverride = detail.feedFilter;
      }
    };
    window.addEventListener(
      'feed-me-maybe:stream-defaults-saved',
      handleStreamDefaultsSaved,
    );
    return () => {
      window.removeEventListener(
        'feed-me-maybe:stream-defaults-saved',
        handleStreamDefaultsSaved,
      );
    };
  });

  const effectiveDefaultFeedFilter = $derived<'all' | 'unread'>(
    savedDefaultFeedFilterOverride ?? serverDefaultFeedFilter,
  );
  const isFallbackData = $derived(
    hasSyntheticOfflineFallback(pageData, pageStore.data),
  );
  const hasExplicitSortQuery = $derived.by(() => {
    try {
      const raw = pageStore.url?.searchParams?.get('sort');
      return (
        raw === 'ranked' ||
        raw === 'newest' ||
        raw === 'latest' ||
        raw === 'oldest'
      );
    } catch {
      return false;
    }
  });
  const currentSort = $derived<ArticleSort>(
    isFallbackData && !hasExplicitSortQuery && isArticleSort(feed.default_sort)
      ? feed.default_sort
      : pageData.sort || defaultArticleSort,
  );
  const currentUnreadOnly = $derived(Boolean(pageData.unreadOnly));
  const totalHiddenArticles = $derived(
    typeof pageData.totalArticles === 'number' &&
      Number.isFinite(pageData.totalArticles)
      ? Math.max(0, Math.floor(pageData.totalArticles))
      : articles.length,
  );
  const recoveryHiddenHref = $derived(
    `/recovery?feedId=${encodeURIComponent(pageData.feedId)}&reason=preference_model`,
  );
  const loadMoreSearchParams = $derived.by(() => {
    const params: Record<string, string> = {};
    if (pageData.snapshotAt) params.snapshotAt = String(pageData.snapshotAt);
    if (pageData.snapshotRevision !== undefined) {
      params.snapshotRevision = String(pageData.snapshotRevision);
    }
    if (pageData.showHiddenContent) params.showHidden = '1';
    if (currentUnreadOnly) params.unread = '1';
    if (currentSort !== 'ranked') params.sort = currentSort;
    return params;
  });

  function setUnreadFilter(nextUnreadOnly: boolean) {
    const baseHref =
      typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : pageStore.url.href;
    const next = new URL(baseHref);
    const defaultIsUnread = effectiveDefaultFeedFilter === 'unread';
    if (nextUnreadOnly) {
      if (defaultIsUnread) {
        next.searchParams.delete('unread');
      } else {
        next.searchParams.set('unread', '1');
      }
    } else if (defaultIsUnread) {
      next.searchParams.set('unread', '0');
    } else {
      next.searchParams.delete('unread');
    }
    next.searchParams.delete('page');
    void goto(`${next.pathname}${next.search}`, {
      replace: true,
      reset: false,
    });
  }

  function toggleHiddenContent() {
    const next = new URL(window.location.href);
    if (pageData.showHiddenContent) {
      next.searchParams.delete('showHidden');
    } else {
      next.searchParams.set('showHidden', '1');
    }
    next.searchParams.delete('page');
    void goto(`${next.pathname}${next.search}`, {
      replace: true,
      reset: false,
    });
  }

  function parseRedditMeta(meta: string | null | undefined) {
    if (!meta) return null;
    try {
      return JSON.parse(meta) as {
        redditKind?: string;
        subreddit?: string;
        username?: string;
        query?: string;
        originalUrl?: string;
      };
    } catch {
      return null;
    }
  }

  // Count refreshes can replace page data while reusing the loaded articles.
  const loadedArticles = $derived(pageData.articles);
  const shouldHydrateOfflineFeed = $derived(
    isFallbackData ||
      (typeof navigator !== 'undefined' && navigator.onLine === false),
  );
  const currentArticlesViewKey = $derived(
    `${pageData.feedId}:${currentUnreadOnly}:${currentSort}:${Boolean(pageData.showHiddenContent)}`,
  );
  let lastLoadedArticles: FeedArticle[] | null = null;
  let lastLoadedViewKey = '';

  $effect(() => {
    const viewChanged = currentArticlesViewKey !== lastLoadedViewKey;
    if (loadedArticles === lastLoadedArticles && !viewChanged) return;
    lastLoadedArticles = loadedArticles;
    lastLoadedViewKey = currentArticlesViewKey;
    if (
      !viewChanged &&
      isFallbackData &&
      loadedArticles.length === 0 &&
      untrack(() => articles.length > 0)
    ) {
      return;
    }
    articles = loadedArticles;
  });

  $effect(() => {
    if (!shouldHydrateOfflineFeed) return;
    if (loadedArticles.length > 0) return;
    const targetFeedId = pageData.feedId;
    const showHidden = Boolean(pageData.showHiddenContent);
    const unreadOnly = currentUnreadOnly;
    const sort = currentSort;
    const scope = offlineScope;
    const shellFeed = shellFeedState
      ?.getFeeds()
      .find((item) => item.id === targetFeedId);
    let cancelled = false;

    void getCachedArticles(scope, {
      visibleOnly: true,
      ...(showHidden ? { showHidden: true } : {}),
      feedId: targetFeedId,
      unreadOnly,
      sort,
      limit: 150,
    })
      .then((cached) => {
        const raw = cached;
        const filtered = cached;
        if (cancelled || loadedArticles.length > 0) return;
        articles = filtered.map((item) => ({
          ...item,
          read: item.read ?? undefined,
          saved: item.saved ?? undefined,
          hidden: item.hidden ?? undefined,
        }));
        const metaSource = filtered[0] ?? raw[0];
        if (metaSource) {
          const nextTitle = feed.title || metaSource.feed_title || null;
          const nextUrl = feed.url || metaSource.feed_url || '';
          const nextCategory =
            feed.category ?? metaSource.feed_category ?? null;
          const nextEnabled =
            !shellFeed &&
            (metaSource.feed_enabled === false || metaSource.feed_enabled === 0)
              ? metaSource.feed_enabled
              : feed.enabled;
          const nextDefaultSort = isArticleSort(feed.default_sort)
            ? feed.default_sort
            : isArticleSort(metaSource.feed_default_sort)
              ? metaSource.feed_default_sort
              : feed.default_sort;
          if (
            nextTitle !== feed.title ||
            nextUrl !== feed.url ||
            nextCategory !== feed.category ||
            nextEnabled !== feed.enabled ||
            nextDefaultSort !== feed.default_sort
          ) {
            feed = {
              ...feed,
              title: nextTitle,
              url: nextUrl,
              category: nextCategory,
              enabled: nextEnabled,
              default_sort: nextDefaultSort,
            };
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const rawIncomingFeed = pageData.feed;
    const incomingFeedId = pageData.feedId;
    const offlineFallbackFeed =
      !rawIncomingFeed.title && shouldHydrateOfflineFeed
        ? shellFeedState?.getFeeds().find((item) => item.id === incomingFeedId)
        : undefined;
    const incomingFeed: FeedData = offlineFallbackFeed
      ? {
          ...rawIncomingFeed,
          title: offlineFallbackFeed.title ?? rawIncomingFeed.title,
          url: offlineFallbackFeed.url ?? rawIncomingFeed.url,
          category: offlineFallbackFeed.category ?? rawIncomingFeed.category,
          enabled: offlineFallbackFeed.enabled ?? rawIncomingFeed.enabled,
          default_sort:
            offlineFallbackFeed.default_sort ?? rawIncomingFeed.default_sort,
          poll_suspended_reason:
            offlineFallbackFeed.poll_suspended_reason ??
            rawIncomingFeed.poll_suspended_reason,
          last_http_status:
            offlineFallbackFeed.last_http_status ??
            rawIncomingFeed.last_http_status,
          redirected_from_url:
            offlineFallbackFeed.redirected_from_url ??
            rawIncomingFeed.redirected_from_url,
          error_count:
            offlineFallbackFeed.error_count ?? rawIncomingFeed.error_count,
          last_fetch_status:
            offlineFallbackFeed.last_fetch_status ??
            rawIncomingFeed.last_fetch_status,
          last_error:
            offlineFallbackFeed.last_error ?? rawIncomingFeed.last_error,
          saved_count:
            offlineFallbackFeed.saved_count ?? rawIncomingFeed.saved_count,
        }
      : rawIncomingFeed;
    const previousFeedId = lastSyncedFeedId;
    const feedSwitched = incomingFeedId !== previousFeedId;
    lastSyncedFeedId = incomingFeedId;
    if (feedSwitched) {
      if (previousFeedId) {
        cancelActiveClientSync(previousFeedId);
        syncStatusAnnouncement = '';
      }
      activeBackfillRunId += 1;
      backfilling = false;
      urlCandidates = [];
      selectedCandidateUrl = '';
      submittedDiscoveryUrl = '';
      candidateFallbackAuth = null;
      bannerError = '';
      confirmingBannerMerge = false;
      selectedMergeTargetId = '';
      pendingCredentialRedirectConfirm = false;
      blogrollFollowOverride = null;
      blogrollFollowNotice = '';
      blogrollFollowError = '';
    }
    if (
      incomingFeed.poll_suspended_reason !== 'auth_redirect' &&
      incomingFeed.poll_suspended_reason !== 'duplicate_redirect'
    ) {
      bannerError = '';
      confirmingBannerMerge = false;
      pendingCredentialRedirectConfirm = false;
    }
    feed = incomingFeed;
    const nextBaseline = createSettingsBaseline(incomingFeed);
    if (feedSwitched) {
      baseline = nextBaseline;
      title = nextBaseline.title;
      feedUrl = nextBaseline.feedUrl;
      category = nextBaseline.category;
      enabled = nextBaseline.enabled;
      hideGlobally = nextBaseline.hideGlobally;
      ignoreEntryUpdates = nextBaseline.ignoreEntryUpdates;
      openMode = nextBaseline.openMode;
      defaultSort = nextBaseline.defaultSort;
      dedupStrategy = nextBaseline.dedupStrategy;
      pollInterval = nextBaseline.pollInterval;
      autoMarkReadDays = nextBaseline.autoMarkReadDays;
      maxUnreadItems = nextBaseline.maxUnreadItems;
      audioPlaybackRate = nextBaseline.audioPlaybackRate;
      audioSkipIntroSecs = nextBaseline.audioSkipIntroSecs;
      audioSkipOutroSecs = nextBaseline.audioSkipOutroSecs;
      useProxy = nextBaseline.useProxy;
      fetchFullText = nextBaseline.fetchFullText;
      cssSelector = nextBaseline.cssSelector;
      removeSelector = nextBaseline.removeSelector;
      urlRewriteRules = nextBaseline.urlRewriteRules;
      blockRules = nextBaseline.blockRules;
      keepRules = nextBaseline.keepRules;
      markReadRules = nextBaseline.markReadRules;
      autoSaveRules = nextBaseline.autoSaveRules;
      autoTagRules = nextBaseline.autoTagRules;
      authUsername = nextBaseline.authUsername;
      userAgent = nextBaseline.userAgent;
      authPassword = '';
      clearAuthPassword = false;
      cookieHeader = '';
      clearCookieHeader = false;
      customHeaders = '';
      clearCustomHeaders = false;
      showPreviewDrawer = false;
      previewResult = null;
      previewError = '';
      filterPreviewOpen = false;
      filterPreviewResult = null;
      filterPreviewError = '';
      filterPreviewSnapshot = null;
      filterPreviewLoading = false;
      filterPreviewRequest += 1;
      feedFilterRuleStats = pageData.feedFilterRuleStats ?? null;
      filterApplyLoading = false;
      filterApplyError = '';
      filterApplyResult = null;
      filterUndoLoading = false;
      filterUndoError = '';
      filterUndoResult = null;
      showSettings = pageStore.url?.searchParams?.get('settings') === '1';
    } else {
      untrack(() => {
        if (!titleDirty) title = nextBaseline.title;
        if (!feedUrlDirty && urlCandidates.length <= 1) {
          feedUrl = nextBaseline.feedUrl;
        }
        if (!categoryDirty) category = nextBaseline.category;
        if (!enabledDirty) enabled = nextBaseline.enabled;
        if (!hideGloballyDirty) hideGlobally = nextBaseline.hideGlobally;
        if (!ignoreEntryUpdatesDirty) {
          ignoreEntryUpdates = nextBaseline.ignoreEntryUpdates;
        }
        if (!openModeDirty) openMode = nextBaseline.openMode;
        if (!defaultSortDirty) defaultSort = nextBaseline.defaultSort;
        if (!dedupStrategyDirty) dedupStrategy = nextBaseline.dedupStrategy;
        if (!pollIntervalDirty) pollInterval = nextBaseline.pollInterval;
        if (!autoMarkReadDaysDirty) {
          autoMarkReadDays = nextBaseline.autoMarkReadDays;
        }
        if (!maxUnreadItemsDirty) {
          maxUnreadItems = nextBaseline.maxUnreadItems;
        }
        if (!audioPlaybackRateDirty) {
          audioPlaybackRate = nextBaseline.audioPlaybackRate;
        }
        if (!audioSkipIntroSecsDirty) {
          audioSkipIntroSecs = nextBaseline.audioSkipIntroSecs;
        }
        if (!audioSkipOutroSecsDirty) {
          audioSkipOutroSecs = nextBaseline.audioSkipOutroSecs;
        }
        if (!useProxyDirty) useProxy = nextBaseline.useProxy;
        if (!fetchFullTextDirty) fetchFullText = nextBaseline.fetchFullText;
        if (!cssSelectorDirty) cssSelector = nextBaseline.cssSelector;
        if (!removeSelectorDirty) removeSelector = nextBaseline.removeSelector;
        if (!urlRewriteRulesDirty) {
          urlRewriteRules = nextBaseline.urlRewriteRules;
        }
        if (!blockRulesDirty) blockRules = nextBaseline.blockRules;
        if (!keepRulesDirty) keepRules = nextBaseline.keepRules;
        if (!markReadRulesDirty) markReadRules = nextBaseline.markReadRules;
        if (!autoSaveRulesDirty) autoSaveRules = nextBaseline.autoSaveRules;
        if (!autoTagRulesDirty) autoTagRules = nextBaseline.autoTagRules;
        if (!authUsernameDirty) authUsername = nextBaseline.authUsername;
        if (!userAgentDirty) userAgent = nextBaseline.userAgent;
        if (
          clearAuthPassword &&
          !incomingFeed.has_auth_password &&
          !incomingFeed.auth_password_unreadable
        ) {
          clearAuthPassword = false;
        }
        if (
          clearCookieHeader &&
          !incomingFeed.has_cookie_header &&
          !incomingFeed.cookie_header_unreadable
        ) {
          clearCookieHeader = false;
        }
        if (
          clearCustomHeaders &&
          !incomingFeed.has_custom_headers &&
          !incomingFeed.custom_headers_unreadable
        ) {
          clearCustomHeaders = false;
        }
        baseline = nextBaseline;
      });
    }
  });

  $effect(() => {
    const currentSearch = pageStore.url?.search ?? '';
    if (currentSearch === lastSettingsQuerySearch) return;
    lastSettingsQuerySearch = currentSearch;
    if (pageStore.url?.searchParams?.get('settings') === '1') {
      showSettings = true;
    }
  });

  $effect(() => {
    if (
      previewSampleArticles.length > 0 &&
      (!selectedPreviewArticleId ||
        !previewSampleArticles.some(
          (item) => item.id === selectedPreviewArticleId,
        ))
    ) {
      selectedPreviewArticleId = previewSampleArticles[0].id;
    } else if (previewSampleArticles.length === 0 && selectedPreviewArticleId) {
      selectedPreviewArticleId = '';
    }
  });

  async function handleSync(triggerEl?: HTMLElement | null) {
    if (syncing) return false;
    if (!feed.enabled) {
      syncStatusAnnouncement = 'Feed is paused. Enable it to sync.';
      addToast('Feed is paused. Enable it in Settings to refresh.', 'info');
      return 'skipped' as const;
    }
    const runId = ++activeSyncRunId;
    const focusGuard = createFocusGuard(triggerEl ?? refreshButtonEl);
    let shouldRestoreRefreshFocus = focusGuard.hadFocus;
    syncing = true;
    syncStatusAnnouncement = 'Syncing feed.';
    try {
      const result = await syncFeed(pageData.feedId);
      if (runId !== activeSyncRunId) {
        return 'canceled' as const;
      }
      shouldRestoreRefreshFocus = focusGuard.shouldRestore();
      syncStatusAnnouncement = getFeedSyncAnnouncement(result);
      if (result === 'completed') {
        try {
          if (pageData.page > 1) {
            const targetHref = buildFeedFirstPageHref(pageData.feedId, {
              unreadOnly: pageData.unreadOnly,
              sort: pageData.sort,
              showHiddenContent: pageData.showHiddenContent,
              defaultSort: defaultArticleSort,
              defaultFeedFilter: effectiveDefaultFeedFilter,
              currentSearch:
                pageStore.url?.search ||
                (typeof window !== 'undefined' ? window.location.search : ''),
            });
            await goto(targetHref, {
              replace: false,
              ...(shouldRestoreRefreshFocus ? { reset: false } : {}),
            });
          } else {
            await refreshAll();
          }
        } catch {
          // Isolate post-sync navigation/refresh failures from sync outcome.
        }
      }
      return result;
    } finally {
      if (runId === activeSyncRunId) {
        syncing = false;
        if (shouldRestoreRefreshFocus) {
          await tick();
          focusGuard.restore([() => triggerEl, () => refreshButtonEl]);
        }
      }
    }
  }

  function applySavedFeedState(savedFeed: FeedData) {
    urlCandidates = [];
    selectedCandidateUrl = '';
    submittedDiscoveryUrl = '';
    candidateFallbackAuth = null;
    feed = savedFeed;
    const normalizedSavedFeed: FeedData = {
      ...savedFeed,
      category: normalizeCategory(savedFeed.category),
    };
    const nextBaseline = createSettingsBaseline(normalizedSavedFeed);
    baseline = nextBaseline;
    title = nextBaseline.title;
    feedUrl = nextBaseline.feedUrl;
    category = nextBaseline.category;
    enabled = nextBaseline.enabled;
    hideGlobally = nextBaseline.hideGlobally;
    ignoreEntryUpdates = nextBaseline.ignoreEntryUpdates;
    openMode = nextBaseline.openMode;
    defaultSort = nextBaseline.defaultSort;
    dedupStrategy = nextBaseline.dedupStrategy;
    pollInterval = nextBaseline.pollInterval;
    autoMarkReadDays = nextBaseline.autoMarkReadDays;
    maxUnreadItems = nextBaseline.maxUnreadItems;
    audioPlaybackRate = nextBaseline.audioPlaybackRate;
    audioSkipIntroSecs = nextBaseline.audioSkipIntroSecs;
    audioSkipOutroSecs = nextBaseline.audioSkipOutroSecs;
    useProxy = nextBaseline.useProxy;
    fetchFullText = nextBaseline.fetchFullText;
    cssSelector = nextBaseline.cssSelector;
    authUsername = nextBaseline.authUsername;
    userAgent = nextBaseline.userAgent;
    authPassword = '';
    clearAuthPassword = false;
    cookieHeader = '';
    clearCookieHeader = false;
    customHeaders = '';
    clearCustomHeaders = false;
    removeSelector = nextBaseline.removeSelector;
    urlRewriteRules = nextBaseline.urlRewriteRules;
    blockRules = nextBaseline.blockRules;
    keepRules = nextBaseline.keepRules;
    markReadRules = nextBaseline.markReadRules;
    autoSaveRules = nextBaseline.autoSaveRules;
    autoTagRules = nextBaseline.autoTagRules;
    scrapeItemSelector = nextBaseline.scrapeItemSelector;
    scrapeTitleSelector = nextBaseline.scrapeTitleSelector;
    scrapeLinkSelector = nextBaseline.scrapeLinkSelector;
    scrapeSummarySelector = nextBaseline.scrapeSummarySelector;
    scrapeDateSelector = nextBaseline.scrapeDateSelector;
    scrapePreviewError = '';
    scrapePreviewCandidate = null;
    if (
      savedFeed.poll_suspended_reason !== 'auth_redirect' &&
      savedFeed.poll_suspended_reason !== 'duplicate_redirect'
    ) {
      bannerError = '';
      pendingCredentialRedirectConfirm = false;
    }
  }

  async function openSettingsUrlFromBanner(prefillUrl?: string | null) {
    if (bannerBusy || saving) return;
    bannerError = '';
    saveError = '';
    saveErrorField = null;
    showSettings = true;
    if (prefillUrl && prefillUrl.trim().length > 0) {
      urlCandidates = [];
      selectedCandidateUrl = '';
      submittedDiscoveryUrl = '';
      feedUrl = prefillUrl.trim();
    }
    await tick();
    feedUrlInputEl?.focus();
  }

  async function discoverReplacementFeed(triggerEl?: HTMLButtonElement | null) {
    if (bannerBusy || saving || syncing) return;
    const focusGuard = createFocusGuard(triggerEl ?? null);
    bannerAction = 'discover';
    bannerError = '';
    try {
      const res = await fetchWithCsrf(
        `/api/feeds/${pageData.feedId}/discover-replacement`,
        {
          method: 'POST',
          timeoutMs: null,
        },
      );
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        discoveryUrl?: string;
        candidates?: DiscoveredCandidateOption[];
      } | null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        throw new Error('Session expired — sign in to manage feeds.');
      }
      if (!res.ok) {
        throw new Error(
          data?.error ||
            'No replacement feed was found on the publisher site. You can update the feed URL manually in Settings.',
        );
      }
      clearSessionExpired();
      sessionExpired = false;

      const discoveredCandidates = Array.isArray(data?.candidates)
        ? data.candidates
        : [];
      if (discoveredCandidates.length === 0) {
        throw new Error(
          'No replacement feed was found on the publisher site. You can update the feed URL manually in Settings.',
        );
      }

      if (unmounted) return;
      saveError = '';
      saveErrorField = null;
      bannerAction = null;

      if (
        discoveredCandidates.length === 1 &&
        !discoveredCandidates[0].alreadySubscribed
      ) {
        urlCandidates = [];
        selectedCandidateUrl = '';
        submittedDiscoveryUrl = '';
        candidateFallbackAuth = null;
        feedUrl = discoveredCandidates[0].url;
        if (!showSettings) {
          showSettings = true;
        }
        if (showPreviewDrawer) {
          closePreviewDrawer({ restoreFocus: false });
        }
        await tick();
        feedUrlInputEl?.focus();
        return;
      }

      const firstUnsubscribed = discoveredCandidates.find(
        (candidate) => !candidate.alreadySubscribed,
      );
      urlCandidates = discoveredCandidates;
      submittedDiscoveryUrl = data?.discoveryUrl ?? '';
      candidateFallbackAuth = null;
      selectedCandidateUrl = firstUnsubscribed?.url ?? '';
      if (!showSettings) {
        showSettings = true;
      }
      if (showPreviewDrawer) {
        closePreviewDrawer({ restoreFocus: false });
      }
      await tick();
      if (firstUnsubscribed) {
        const focusTarget =
          candidateFieldsetEl?.querySelector<HTMLInputElement>(
            'input[type="radio"]:checked',
          ) ??
          candidateFieldsetEl?.querySelector<HTMLInputElement>(
            'input[type="radio"]:not(:disabled)',
          );
        focusTarget?.focus();
      } else {
        changeCandidateUrlBtnEl?.focus();
      }
    } catch (error) {
      if (!unmounted) {
        bannerError =
          error instanceof Error
            ? error.message
            : 'No replacement feed was found on the publisher site.';
        bannerAction = null;
        if (focusGuard.shouldRestore()) {
          await tick();
          focusGuard.restore([
            () => triggerEl ?? null,
            () => settingsButtonEl,
            () => refreshButtonEl,
          ]);
        }
      }
    }
  }

  async function authorizeRedirectFromBanner() {
    if (bannerBusy || saving) return;
    const focusGuard = createFocusGuard(authorizeRedirectBtnEl);
    const wasEnabled = Boolean(feed.enabled);
    const previousUrl = String(feed.url ?? '');
    bannerAction = 'authorize';
    bannerError = '';
    let mutationId: number | undefined;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm_redirect: true }),
        timeoutMs: null,
      });
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        feed?: FeedData;
        queuedCrawls?: number;
      } | null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        throw new Error('Session expired — sign in to manage feeds.');
      }
      if (!res.ok || !data?.feed) {
        throw new Error(data?.error || 'Failed to authorize redirect');
      }
      clearSessionExpired();
      sessionExpired = false;
      if (!unmounted) {
        applySavedFeedState(data.feed);
      }
      const savedTitle = String(data.feed.title || '');
      const savedCategory = normalizeCategory(data.feed.category);
      const savedEnabled = Boolean(data.feed.enabled);
      const savedOpenMode = data.feed.open_mode ?? null;
      if (Boolean(data.feed.url) && data.feed.url !== previousUrl) {
        cancelActiveClientSync();
        syncStatusAnnouncement = '';
      }
      if (typeof data.queuedCrawls === 'number' && data.queuedCrawls > 0) {
        addToast(
          `Redirect authorized · queued full-text extraction for ${data.queuedCrawls} unread ${data.queuedCrawls === 1 ? 'article' : 'articles'}`,
          'success',
        );
      } else {
        addToast('Redirect authorized', 'success');
      }
      mutationId = emitFeedStateMutation({
        type: 'update_feed',
        feedId: pageData.feedId,
        title: savedTitle,
        category: savedCategory,
        enabled: savedEnabled,
      });
      await syncOfflineFeedAction(
        offlineScope,
        [pageData.feedId],
        {
          type: 'update',
          enabled: savedEnabled,
          title: savedTitle,
          category: savedCategory,
          openMode: savedOpenMode,
        },
        { resumed: !wasEnabled && savedEnabled },
      ).catch(() => undefined);
    } catch (error) {
      if (!unmounted) {
        bannerError =
          error instanceof Error
            ? error.message
            : 'Failed to authorize redirect';
        bannerAction = null;
        if (focusGuard.shouldRestore()) {
          await tick();
          focusGuard.restore([
            () => authorizeRedirectBtnEl,
            () => refreshButtonEl,
          ]);
        }
      }
      return;
    }

    bannerAction = null;
    let refreshSucceeded = false;
    try {
      await refreshAll();
      refreshSucceeded = true;
    } catch {
      addToast(
        'Redirect authorized, but failed to refresh the view.',
        'warning',
      );
    } finally {
      if (mutationId !== undefined) {
        completeFeedStateMutation(mutationId, { refreshSucceeded });
      }
    }
    if (!unmounted && focusGuard.shouldRestore()) {
      try {
        await tick();
        focusGuard.restore([
          () => authorizeRedirectBtnEl,
          () => refreshButtonEl,
          () => settingsButtonEl,
        ]);
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }

  async function openUpdateCredentialsFromBanner() {
    if (bannerBusy || saving) return;
    bannerError = '';
    saveError = '';
    saveErrorField = null;
    showSettings = true;
    pendingCredentialRedirectConfirm =
      feed.poll_suspended_reason === 'auth_redirect';
    await tick();
    const targetInput =
      typeof document !== 'undefined'
        ? feed.has_custom_headers &&
          !feed.has_auth_password &&
          !feed.auth_username &&
          !feed.has_cookie_header
          ? document.querySelector<HTMLTextAreaElement>(
              '#feed-settings-custom-headers',
            )
          : feed.has_cookie_header &&
              !feed.has_auth_password &&
              !feed.auth_username
            ? document.querySelector<HTMLInputElement>(
                '#feed-settings-cookie-header',
              )
            : document.querySelector<HTMLInputElement>(
                '#feed-settings-auth-password',
              )
        : null;
    (targetInput ?? feedUrlInputEl)?.focus();
  }

  async function pauseFeedFromBanner() {
    if (bannerBusy || saving) return;
    const focusGuard = createFocusGuard(pauseRedirectBtnEl);
    bannerAction = 'pause';
    bannerError = '';
    let mutationId: number | undefined;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        feed?: FeedData;
      } | null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        throw new Error('Session expired — sign in to manage feeds.');
      }
      if (!res.ok || !data?.feed) {
        throw new Error(data?.error || 'Failed to pause feed');
      }
      clearSessionExpired();
      sessionExpired = false;
      cancelActiveClientSync();
      syncStatusAnnouncement = 'Feed is paused. Enable it to sync.';
      if (!unmounted) {
        applySavedFeedState(data.feed);
      }
      const savedTitle = String(data.feed.title || '');
      const savedCategory = normalizeCategory(data.feed.category);
      const savedOpenMode = data.feed.open_mode ?? null;
      addToast('Feed paused', 'info');
      mutationId = emitFeedStateMutation({
        type: 'update_feed',
        feedId: pageData.feedId,
        title: savedTitle,
        category: savedCategory,
        enabled: false,
      });
      await syncOfflineFeedAction(
        offlineScope,
        [pageData.feedId],
        {
          type: 'update',
          enabled: false,
          title: savedTitle,
          category: savedCategory,
          openMode: savedOpenMode,
        },
        { resumed: false },
      ).catch(() => undefined);
    } catch (error) {
      if (!unmounted) {
        bannerError =
          error instanceof Error ? error.message : 'Failed to pause feed';
        bannerAction = null;
        if (focusGuard.shouldRestore()) {
          await tick();
          focusGuard.restore([() => pauseRedirectBtnEl, () => refreshButtonEl]);
        }
      }
      return;
    }

    bannerAction = null;
    let refreshSucceeded = false;
    try {
      await refreshAll();
      refreshSucceeded = true;
    } catch {
      addToast('Feed paused, but failed to refresh the view.', 'warning');
    } finally {
      if (mutationId !== undefined) {
        completeFeedStateMutation(mutationId, { refreshSucceeded });
      }
    }
    if (!unmounted && focusGuard.shouldRestore()) {
      try {
        await tick();
        focusGuard.restore([() => settingsButtonEl, () => refreshButtonEl]);
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }

  function clearConnectionTestResult() {
    if (connectionTestResult !== null) {
      connectionTestResult = null;
    }
  }

  function formatConnectionTestFormatLabel(format: string): string {
    if (format === 'atom') return 'Atom feed';
    if (format === 'json') return 'JSON feed';
    if (format === 'reddit') return 'Reddit feed';
    if (format === 'hfeed') return 'h-feed';
    return 'RSS feed';
  }

  function formatConnectionTestTransportNote(
    result: Extract<ConnectionTestResult, { ok: true }>,
  ): string {
    if (result.proxyBypassedForAuth) {
      return 'Direct request, proxy bypassed for Basic Auth';
    }
    if (result.usedProxy) {
      return 'Via proxy';
    }
    return 'Direct request';
  }

  async function testConnection() {
    if (testingConnection || saving) return;
    const targetUrl = feedUrl.trim();
    if (!targetUrl) {
      connectionTestResult = {
        ok: false,
        error: 'Enter a public HTTP or HTTPS feed URL',
        httpStatus: null,
        usedProxy: false,
        proxyBypassedForAuth: false,
      };
      return;
    }
    testingConnection = true;
    connectionTestResult = null;
    try {
      const payload: Record<string, unknown> = {
        url: targetUrl,
        use_proxy: useProxy,
        auth_username: authUsername.trim(),
        user_agent: userAgent.trim(),
      };
      if (authPassword.length > 0) {
        payload.auth_password = authPassword;
      } else if (clearAuthPassword) {
        payload.auth_password = null;
      }
      if (cookieHeader.trim().length > 0) {
        payload.cookie_header = cookieHeader.trim();
      } else if (clearCookieHeader) {
        payload.cookie_header = null;
      }
      if (customHeaders.trim().length > 0) {
        payload.custom_headers = customHeaders.trim();
      } else if (clearCustomHeaders) {
        payload.custom_headers = null;
      }
      if (
        pendingCredentialRedirectConfirm &&
        feed.poll_suspended_reason === 'auth_redirect' &&
        enabled
      ) {
        payload.confirm_redirect = true;
      }

      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: null,
      });
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        connectionTestResult = {
          ok: false,
          error: 'Session expired — sign in to test feeds.',
          httpStatus: 401,
          usedProxy: false,
          proxyBypassedForAuth: false,
        };
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        httpStatus?: number | null;
        format?: string;
        itemCount?: number;
        title?: string;
        usedProxy?: boolean;
        proxyBypassedForAuth?: boolean;
      } | null;
      if (unmounted) return;
      clearSessionExpired();
      sessionExpired = false;
      if (res.ok && data?.ok) {
        connectionTestResult = {
          ok: true,
          httpStatus:
            typeof data.httpStatus === 'number' ? data.httpStatus : 200,
          format: typeof data.format === 'string' ? data.format : 'rss',
          itemCount: typeof data.itemCount === 'number' ? data.itemCount : 0,
          title: typeof data.title === 'string' ? data.title : '',
          usedProxy: Boolean(data.usedProxy),
          proxyBypassedForAuth: Boolean(data.proxyBypassedForAuth),
        };
      } else {
        connectionTestResult = {
          ok: false,
          error: data?.error || 'Connection test failed',
          httpStatus:
            typeof data?.httpStatus === 'number' ? data.httpStatus : null,
          usedProxy: Boolean(data?.usedProxy),
          proxyBypassedForAuth: Boolean(data?.proxyBypassedForAuth),
        };
      }
    } catch {
      if (!unmounted) {
        connectionTestResult = {
          ok: false,
          error: 'Connection test failed. Check your network and try again.',
          httpStatus: null,
          usedProxy: false,
          proxyBypassedForAuth: false,
        };
      }
    } finally {
      if (!unmounted) {
        testingConnection = false;
      }
    }
  }

  async function previewWebScrapeSelectors() {
    if (scrapePreviewLoading || saving) return;
    const targetUrl = feedUrl.trim() || String(feed.url ?? '').trim();
    if (!targetUrl) {
      scrapePreviewError = 'Enter a public HTTP or HTTPS feed URL';
      return;
    }
    scrapePreviewLoading = true;
    scrapePreviewError = '';
    scrapePreviewCandidate = null;
    try {
      const requestBody: Record<string, unknown> = {
        url: targetUrl,
        source_type: 'web_scrape',
        item_selector: scrapeItemSelector.trim(),
        title_selector: scrapeTitleSelector.trim(),
        link_selector: scrapeLinkSelector.trim(),
        ...(scrapeSummarySelector.trim()
          ? { summary_selector: scrapeSummarySelector.trim() }
          : {}),
        ...(scrapeDateSelector.trim()
          ? { date_selector: scrapeDateSelector.trim() }
          : {}),
        ...(useProxy ? { use_proxy: true } : {}),
        ...(authUsername.trim() ? { auth_username: authUsername.trim() } : {}),
        ...(authPassword.length > 0 ? { auth_password: authPassword } : {}),
        ...(cookieHeader.trim() ? { cookie_header: cookieHeader.trim() } : {}),
        ...(customHeaders.trim()
          ? { custom_headers: customHeaders.trim() }
          : {}),
        ...(userAgent.trim() ? { user_agent: userAgent.trim() } : {}),
      };
      const res = await fetchWithCsrf('/api/feeds/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        scrapePreviewError = 'Session expired — sign in to preview selectors.';
        return;
      }
      const data = (await res.json().catch(() => null)) as
        | (Partial<FeedPreviewResponse> & { error?: string; field?: string })
        | null;
      if (!res.ok) {
        scrapePreviewError = data?.error || 'Failed to preview selectors';
        if (data?.field) {
          saveErrorField = inferSaveErrorField(data.field, scrapePreviewError);
        }
        return;
      }
      const candidate =
        Array.isArray(data?.candidates) && data.candidates.length > 0
          ? data.candidates[0]
          : null;
      if (!candidate) {
        scrapePreviewError = 'No items extracted with these selectors.';
        return;
      }
      scrapePreviewCandidate = candidate;
    } catch {
      scrapePreviewError =
        'Failed to preview selectors. Check your connection and try again.';
    } finally {
      if (!unmounted) {
        scrapePreviewLoading = false;
      }
    }
  }

  async function saveSettings() {
    if (saving) return;
    const submittingCandidate = isSelectingCandidate;
    const targetUrl = submittingCandidate
      ? selectedCandidateUrl.trim()
      : feedUrl.trim();
    if (!targetUrl) {
      saveError = submittingCandidate
        ? 'Select an available feed stream to continue.'
        : 'Enter a public HTTP or HTTPS feed URL';
      saveErrorField = submittingCandidate ? null : 'url';
      return;
    }
    if (submittingCandidate && !selectedCandidate) {
      saveError = 'Select an available feed stream to continue.';
      saveErrorField = null;
      return;
    }

    const previousActive =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    const focusGuard = createFocusGuard(settingsPanelEl ?? saveButtonEl);
    const restoreSettingsFocus = () =>
      focusGuard.restore([
        () =>
          previousActive &&
          previousActive !== settingsPanelEl &&
          settingsPanelEl?.contains(previousActive)
            ? previousActive
            : null,
        () => saveButtonEl,
      ]);

    saving = true;
    saveSuccess = false;
    saveError = '';
    saveErrorField = null;
    const wasEnabled = Boolean(feed.enabled);
    const previousUrl = String(feed.url ?? '');
    let mutationId: number;
    try {
      const existingTitle = String(feed.title ?? '').trim();
      const existingUrl = String(feed.url ?? '').trim();
      const existingCategory = normalizeCategory(feed.category);
      const existingEnabled = Boolean(feed.enabled);
      const existingHideGlobally = Boolean(feed.hide_globally);
      const existingIgnoreEntryUpdates = Boolean(feed.ignore_entry_updates);
      const existingOpenMode = feed.open_mode ?? null;
      const existingDefaultSort = isArticleSort(feed.default_sort)
        ? feed.default_sort
        : null;
      const existingDedupStrategy = normalizeDedupStrategy(feed.dedup_strategy);
      const existingPollInterval =
        feed.poll_interval_mins == null
          ? null
          : Number(feed.poll_interval_mins);
      const existingAutoMarkReadDays =
        feed.auto_mark_read_days == null
          ? null
          : Number(feed.auto_mark_read_days);
      const existingMaxUnreadItems =
        feed.max_unread_items == null || Number(feed.max_unread_items) <= 0
          ? null
          : Number(feed.max_unread_items);
      const existingAudioPlaybackRate =
        feed.audio_playback_rate == null
          ? null
          : Number(feed.audio_playback_rate);
      const existingAudioSkipIntroSecs =
        feed.audio_skip_intro_secs == null
          ? null
          : Number(feed.audio_skip_intro_secs);
      const existingAudioSkipOutroSecs =
        feed.audio_skip_outro_secs == null
          ? null
          : Number(feed.audio_skip_outro_secs);
      const existingUseProxy = Boolean(feed.use_proxy);
      const existingFetchFullText = Boolean(feed.fetch_full_text);
      const existingCssSelector = String(feed.css_selector ?? '').trim();
      const existingRemoveSelector = String(feed.remove_selector ?? '').trim();
      const existingUrlRewriteRules = String(
        feed.url_rewrite_rules ?? '',
      ).trim();
      const existingBlockRules = String(feed.block_rules ?? '').trim();
      const existingKeepRules = String(feed.keep_rules ?? '').trim();
      const existingMarkReadRules = String(feed.mark_read_rules ?? '').trim();
      const existingAutoSaveRules = String(feed.auto_save_rules ?? '').trim();
      const existingAutoTagRules = String(feed.auto_tag_rules ?? '').trim();
      const existingAuthUsername = String(feed.auth_username ?? '').trim();
      const existingUserAgent = String(feed.user_agent ?? '').trim();

      let nextPollInterval: number | null = null;
      if (!isWebhookFeed) {
        const trimmedInterval = String(pollInterval ?? '').trim();
        if (trimmedInterval !== '') {
          const parsedInterval = Number(trimmedInterval);
          if (
            !Number.isInteger(parsedInterval) ||
            parsedInterval < 1 ||
            parsedInterval > 1440
          ) {
            saveErrorField = 'poll_interval_mins';
            throw new Error(
              'Poll interval must be a whole number from 1 to 1440 minutes.',
            );
          }
          nextPollInterval = parsedInterval;
        }
      }

      let nextAutoMarkReadDays: number | null = null;
      const trimmedAutoMarkReadDays = String(autoMarkReadDays ?? '').trim();
      if (trimmedAutoMarkReadDays !== '') {
        const parsedDays = /^\d+$/.test(trimmedAutoMarkReadDays)
          ? Number(trimmedAutoMarkReadDays)
          : NaN;
        if (
          !Number.isInteger(parsedDays) ||
          parsedDays < 0 ||
          parsedDays > 365
        ) {
          saveErrorField = 'auto_mark_read_days';
          throw new Error(
            'Auto-mark-read days must be a whole number from 0 to 365 (0 for Never).',
          );
        }
        nextAutoMarkReadDays = parsedDays;
      }

      let nextMaxUnreadItems: number | null = null;
      const trimmedMaxUnreadItems = String(maxUnreadItems ?? '').trim();
      if (trimmedMaxUnreadItems !== '') {
        const parsedMaxUnread = /^\d+$/.test(trimmedMaxUnreadItems)
          ? Number(trimmedMaxUnreadItems)
          : NaN;
        if (
          !Number.isInteger(parsedMaxUnread) ||
          parsedMaxUnread < 0 ||
          parsedMaxUnread > 1000
        ) {
          saveErrorField = 'max_unread_items';
          throw new Error(
            'Max unread items must be a whole number from 0 to 1000 (0 for Unlimited).',
          );
        }
        nextMaxUnreadItems = parsedMaxUnread === 0 ? null : parsedMaxUnread;
      }

      let nextAudioPlaybackRate: number | null = null;
      const trimmedAudioPlaybackRate = String(audioPlaybackRate ?? '').trim();
      if (trimmedAudioPlaybackRate !== '') {
        const parsedRate = Number(trimmedAudioPlaybackRate);
        if (!isEnclosurePlaybackRate(parsedRate)) {
          saveErrorField = 'audio_playback_rate';
          throw new Error(
            `Playback speed must be one of ${ENCLOSURE_PLAYBACK_RATES.map((r) => `${r}x`).join(', ')}.`,
          );
        }
        nextAudioPlaybackRate = parsedRate;
      }

      let nextAudioSkipIntroSecs: number | null = null;
      const trimmedAudioSkipIntroSecs = String(audioSkipIntroSecs ?? '').trim();
      if (trimmedAudioSkipIntroSecs !== '') {
        const parsedIntro = /^\d+$/.test(trimmedAudioSkipIntroSecs)
          ? Number(trimmedAudioSkipIntroSecs)
          : NaN;
        if (
          !Number.isInteger(parsedIntro) ||
          parsedIntro < AUDIO_SKIP_MIN_SECS ||
          parsedIntro > AUDIO_SKIP_MAX_SECS
        ) {
          saveErrorField = 'audio_skip_intro_secs';
          throw new Error(
            `Intro skip must be a whole number from ${AUDIO_SKIP_MIN_SECS} to ${AUDIO_SKIP_MAX_SECS} seconds.`,
          );
        }
        nextAudioSkipIntroSecs = parsedIntro;
      }

      let nextAudioSkipOutroSecs: number | null = null;
      const trimmedAudioSkipOutroSecs = String(audioSkipOutroSecs ?? '').trim();
      if (trimmedAudioSkipOutroSecs !== '') {
        const parsedOutro = /^\d+$/.test(trimmedAudioSkipOutroSecs)
          ? Number(trimmedAudioSkipOutroSecs)
          : NaN;
        if (
          !Number.isInteger(parsedOutro) ||
          parsedOutro < AUDIO_SKIP_MIN_SECS ||
          parsedOutro > AUDIO_SKIP_MAX_SECS
        ) {
          saveErrorField = 'audio_skip_outro_secs';
          throw new Error(
            `Outro skip must be a whole number from ${AUDIO_SKIP_MIN_SECS} to ${AUDIO_SKIP_MAX_SECS} seconds.`,
          );
        }
        nextAudioSkipOutroSecs = parsedOutro;
      }

      const payload: Record<string, unknown> = {};
      if (
        !isWebhookFeed &&
        (submittingCandidate || targetUrl !== existingUrl)
      ) {
        payload.url = targetUrl;
      }
      if (title.trim() !== existingTitle) {
        payload.title = title;
      }
      if (normalizeCategory(category) !== existingCategory) {
        payload.category = category;
      }
      if (enabled !== existingEnabled) {
        payload.enabled = enabled;
      }
      if (hideGlobally !== existingHideGlobally) {
        payload.hide_globally = hideGlobally;
      }
      if (ignoreEntryUpdates !== existingIgnoreEntryUpdates) {
        payload.ignore_entry_updates = ignoreEntryUpdates;
      }
      if ((openMode || null) !== existingOpenMode) {
        payload.open_mode = openMode || null;
      }
      if ((defaultSort || null) !== existingDefaultSort) {
        payload.default_sort = defaultSort || null;
      }
      if (dedupStrategy !== existingDedupStrategy) {
        payload.dedup_strategy = dedupStrategy;
      }
      if (!isWebhookFeed && nextPollInterval !== existingPollInterval) {
        payload.poll_interval_mins = nextPollInterval;
      }
      if (nextAutoMarkReadDays !== existingAutoMarkReadDays) {
        payload.auto_mark_read_days = nextAutoMarkReadDays;
      }
      if (nextMaxUnreadItems !== existingMaxUnreadItems) {
        payload.max_unread_items = nextMaxUnreadItems;
      }
      if (nextAudioPlaybackRate !== existingAudioPlaybackRate) {
        payload.audio_playback_rate = nextAudioPlaybackRate;
      }
      if (nextAudioSkipIntroSecs !== existingAudioSkipIntroSecs) {
        payload.audio_skip_intro_secs = nextAudioSkipIntroSecs;
      }
      if (nextAudioSkipOutroSecs !== existingAudioSkipOutroSecs) {
        payload.audio_skip_outro_secs = nextAudioSkipOutroSecs;
      }
      if (!isWebhookFeed && useProxy !== existingUseProxy) {
        payload.use_proxy = useProxy;
      }
      if (!isWebhookFeed && fetchFullText !== existingFetchFullText) {
        payload.fetch_full_text = fetchFullText;
      }
      if (!isWebhookFeed && cssSelector.trim() !== existingCssSelector) {
        payload.css_selector = cssSelector.trim();
      }
      if (!isWebhookFeed && removeSelector.trim() !== existingRemoveSelector) {
        payload.remove_selector = removeSelector.trim();
      }
      if (
        !isWebhookFeed &&
        urlRewriteRules.trim() !== existingUrlRewriteRules
      ) {
        const rewriteValidation = validateUrlRewriteRule(urlRewriteRules);
        if (!rewriteValidation.valid) {
          saveErrorField = 'url_rewrite_rules';
          throw new Error(rewriteValidation.error);
        }
        payload.url_rewrite_rules = rewriteValidation.normalized;
      }
      if (blockRules.trim() !== existingBlockRules) {
        payload.block_rules = blockRules.trim();
      }
      if (keepRules.trim() !== existingKeepRules) {
        payload.keep_rules = keepRules.trim();
      }
      if (markReadRules.trim() !== existingMarkReadRules) {
        payload.mark_read_rules = markReadRules.trim();
      }
      if (autoSaveRules.trim() !== existingAutoSaveRules) {
        payload.auto_save_rules = autoSaveRules.trim();
      }
      if (autoTagRules.trim() !== existingAutoTagRules) {
        payload.auto_tag_rules = autoTagRules.trim();
      }
      if (authUsername.trim() !== existingAuthUsername) {
        payload.auth_username = authUsername.trim();
      } else if (submittingCandidate && candidateFallbackAuth) {
        payload.auth_username = candidateFallbackAuth.username;
      }
      if (authPassword.length > 0) {
        payload.auth_password = authPassword;
      } else if (clearAuthPassword) {
        payload.auth_password = null;
      } else if (submittingCandidate && candidateFallbackAuth?.password) {
        payload.auth_password = candidateFallbackAuth.password;
      }
      if (cookieHeader.trim().length > 0) {
        payload.cookie_header = cookieHeader.trim();
      } else if (clearCookieHeader) {
        payload.cookie_header = null;
      }
      if (customHeaders.trim().length > 0) {
        payload.custom_headers = customHeaders.trim();
      } else if (clearCustomHeaders) {
        payload.custom_headers = null;
      }
      if (userAgent.trim() !== existingUserAgent) {
        payload.user_agent = userAgent.trim();
      }
      if (feed.source_type === 'web_scrape') {
        if (scrapeItemSelectorDirty) {
          payload.item_selector = scrapeItemSelector.trim();
        }
        if (scrapeTitleSelectorDirty) {
          payload.title_selector = scrapeTitleSelector.trim();
        }
        if (scrapeLinkSelectorDirty) {
          payload.link_selector = scrapeLinkSelector.trim();
        }
        if (scrapeSummarySelectorDirty) {
          payload.summary_selector = scrapeSummarySelector.trim();
        }
        if (scrapeDateSelectorDirty) {
          payload.date_selector = scrapeDateSelector.trim();
        }
      }
      if (submittingCandidate) {
        payload.discover = false;
        const effectiveOriginUrl =
          candidateFallbackAuth?.origin || submittedDiscoveryUrl;
        if (effectiveOriginUrl) {
          payload.origin_url = effectiveOriginUrl;
        }
        if (
          title.trim() === existingTitle &&
          !feed.custom_title &&
          selectedCandidate?.title
        ) {
          payload.candidateTitle = selectedCandidate.title;
        }
      }
      if (
        pendingCredentialRedirectConfirm &&
        feed.poll_suspended_reason === 'auth_redirect' &&
        enabled &&
        payload.url === undefined
      ) {
        payload.confirm_redirect = true;
      }

      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: null,
      });
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        throw new Error('Session expired — sign in to manage feeds.');
      }
      if (!res.ok) {
        const result = (await res.json().catch(() => null)) as {
          error?: string;
          field?: string;
        } | null;
        const message = result?.error || 'Failed to save settings';
        saveErrorField = inferSaveErrorField(result?.field, message);
        throw new Error(message);
      }
      clearSessionExpired();
      sessionExpired = false;

      const data = await res.json();
      if (Array.isArray(data?.candidates) && data.candidates.length > 1) {
        if (unmounted) return;
        const extractedUrl = extractClientUrlCredentials(targetUrl);
        const discoveredCandidates =
          data.candidates as DiscoveredCandidateOption[];
        const firstUnsubscribed = discoveredCandidates.find(
          (candidate) => !candidate.alreadySubscribed,
        );
        urlCandidates = discoveredCandidates;
        submittedDiscoveryUrl = extractedUrl.cleanUrl;
        candidateFallbackAuth =
          extractedUrl.username || extractedUrl.password
            ? {
                origin: extractedUrl.origin,
                username: extractedUrl.username,
                password: extractedUrl.password,
              }
            : null;
        selectedCandidateUrl = firstUnsubscribed?.url ?? '';
        saving = false;
        if (!showSettings) {
          showSettings = true;
        }
        if (showPreviewDrawer) {
          closePreviewDrawer({ restoreFocus: false });
        }
        await tick();
        if (firstUnsubscribed) {
          const focusTarget =
            candidateFieldsetEl?.querySelector<HTMLInputElement>(
              'input[type="radio"]:checked',
            ) ??
            candidateFieldsetEl?.querySelector<HTMLInputElement>(
              'input[type="radio"]:not(:disabled)',
            );
          focusTarget?.focus();
        } else {
          changeCandidateUrlBtnEl?.focus();
        }
        return;
      }

      if (!data?.feed || typeof data.feed !== 'object') {
        throw new Error('Failed to save settings');
      }

      const savedTitle = String(data.feed.title || '');
      const savedCategory = normalizeCategory(data.feed.category);
      const savedEnabled = !!data.feed.enabled;
      const savedHideGlobally = !!data.feed.hide_globally;
      const savedOpenMode = data.feed.open_mode ?? null;
      const savedDefaultSort = isArticleSort(data.feed.default_sort)
        ? data.feed.default_sort
        : null;

      if (!unmounted) {
        saveSuccess = true;
        connectionTestResult = null;
        applySavedFeedState(data.feed);
        if (data.filterRuleStats) {
          feedFilterRuleStats =
            data.filterRuleStats as FilterRuleStatsByCategory;
        }
        saving = false;
      }
      if (typeof data.queuedCrawls === 'number' && data.queuedCrawls > 0) {
        addToast(
          `Queued full-text extraction for ${data.queuedCrawls} unread ${data.queuedCrawls === 1 ? 'article' : 'articles'}`,
          'info',
        );
      }
      const urlChanged =
        Boolean(data.feed.url) && data.feed.url !== previousUrl;
      if ((wasEnabled && !savedEnabled) || urlChanged) {
        cancelActiveClientSync();
        if (!savedEnabled) {
          syncStatusAnnouncement = 'Feed is paused. Enable it to sync.';
        } else {
          syncStatusAnnouncement = '';
        }
      }
      mutationId = emitFeedStateMutation({
        type: 'update_feed',
        feedId: pageData.feedId,
        title: savedTitle,
        category: savedCategory,
        enabled: savedEnabled,
      });
      await syncOfflineFeedAction(
        offlineScope,
        [pageData.feedId],
        {
          type: 'update',
          enabled: savedEnabled,
          hideGlobally: savedHideGlobally,
          title: savedTitle,
          category: savedCategory,
          openMode: savedOpenMode,
          defaultSort: savedDefaultSort,
          audioPlaybackRate: data.feed.audio_playback_rate,
          audioSkipIntroSecs: data.feed.audio_skip_intro_secs,
          audioSkipOutroSecs: data.feed.audio_skip_outro_secs,
        },
        {
          resumed: !wasEnabled && savedEnabled,
          ...(existingHideGlobally && !savedHideGlobally
            ? { unhiddenGlobally: true }
            : {}),
        },
      ).catch(() => undefined);
    } catch (error) {
      if (unmounted) return;
      saveError =
        error instanceof Error ? error.message : 'Failed to save settings';
      saving = false;
      if (!showPreviewDrawer && focusGuard.shouldRestore()) {
        await tick();
        restoreSettingsFocus();
      }
      return;
    }

    let refreshSucceeded = false;
    try {
      await refreshAll();
      refreshSucceeded = true;
    } catch {
      addToast('Settings saved, but failed to refresh the view.', 'warning');
    } finally {
      completeFeedStateMutation(mutationId, { refreshSucceeded });
    }
    if (!unmounted && !showPreviewDrawer && focusGuard.shouldRestore()) {
      try {
        await tick();
        restoreSettingsFocus();
      } catch {
        // Ignore focus restoration errors.
      }
    }
    setTimeout(() => {
      if (!unmounted) {
        saveSuccess = false;
      }
    }, 2000);
  }

  async function saveFeedDefaultSort(nextSort: ArticleSort) {
    if (saving) {
      return {
        ok: false,
        message: 'Wait for settings save to finish.',
      };
    }
    const targetFeedId = pageData.feedId;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${targetFeedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default_sort: nextSort }),
      });
      const result = (await res.json().catch(() => null)) as {
        feed?: FeedData;
        error?: string;
      } | null;
      if (res.status === 401) {
        sessionExpired = true;
        return {
          ok: false,
          status: 401,
          message: 'Session expired — sign in to save feed default sort.',
        };
      }
      if (!res.ok || !result?.feed) {
        return {
          ok: false,
          status: res.status,
          message: result?.error || 'Could not save feed default sort.',
        };
      }
      clearSessionExpired();
      sessionExpired = false;
      const savedSort = isArticleSort(result.feed.default_sort)
        ? result.feed.default_sort
        : nextSort;
      await syncOfflineFeedAction(offlineScope, [targetFeedId], {
        type: 'update',
        defaultSort: savedSort,
      }).catch(() => undefined);
      if (unmounted || pageData.feedId !== targetFeedId) {
        return {
          ok: true,
          stale: true,
          defaultSort: savedSort,
        };
      }
      feed = {
        ...feed,
        default_sort: savedSort,
      };
      baseline = {
        ...baseline,
        defaultSort: savedSort,
      };
      defaultSort = savedSort;
      return {
        ok: true,
        defaultSort: savedSort,
      };
    } catch {
      return {
        ok: false,
        message: 'Could not save feed default sort.',
      };
    }
  }

  async function updateFeedSnooze(
    durationMs: number | null,
    label?: string,
    triggerEl?: HTMLElement | null,
  ) {
    if (snoozeBusy || saving) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      addToast(
        durationMs === null
          ? 'Cannot unsnooze feed while offline. Reconnect and try again.'
          : 'Cannot snooze feed while offline. Reconnect and try again.',
        'error',
      );
      return;
    }

    const focusGuard = createFocusGuard(triggerEl ?? null);
    const isUnsnooze = durationMs === null;
    const nextSnoozedUntil = isUnsnooze ? null : Date.now() + durationMs;
    snoozeBusy = true;
    saveError = '';
    saveErrorField = null;
    try {
      const response = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snoozed_until: nextSnoozedUntil }),
      });

      if (response.status === 401) {
        markSessionExpired();
        throw new Error('Your session expired. Sign in again to continue.');
      }

      const data = (await response.json().catch(() => null)) as {
        error?: string;
        feed?: FeedData;
      } | null;

      if (!response.ok) {
        throw new Error(
          data?.error ||
            (isUnsnooze ? 'Failed to unsnooze feed' : 'Failed to snooze feed'),
        );
      }

      clearSessionExpired();
      const persistedSnoozedUntil =
        data?.feed && 'snoozed_until' in data.feed
          ? (data.feed.snoozed_until ?? null)
          : nextSnoozedUntil;
      const persistedEnabled = Boolean(
        data?.feed && 'enabled' in data.feed ? data.feed.enabled : feed.enabled,
      );
      if (!unmounted) {
        feed = {
          ...feed,
          ...(data?.feed ?? {}),
          snoozed_until: persistedSnoozedUntil,
        };
      }
      await syncOfflineFeedAction(
        offlineScope,
        [pageData.feedId],
        {
          type: 'update',
          enabled: persistedEnabled,
          snoozedUntil: persistedSnoozedUntil,
        },
        { unsnoozed: isUnsnooze },
      ).catch(() => undefined);
      addToast(
        isUnsnooze
          ? 'Feed unsnoozed'
          : `Snoozed feed for ${label ?? 'selected duration'}`,
        'success',
      );
    } catch (error) {
      if (!unmounted) {
        addToast(
          error instanceof Error
            ? error.message
            : isUnsnooze
              ? 'Failed to unsnooze feed'
              : 'Failed to snooze feed',
          'error',
        );
      }
      return;
    } finally {
      if (!unmounted) {
        snoozeBusy = false;
      }
    }

    if (!unmounted && focusGuard.shouldRestore()) {
      try {
        await tick();
        const firstSnoozePresetButton = () =>
          snoozeActionsEl?.querySelector<HTMLButtonElement>('button') ?? null;
        const feedHeading = () =>
          typeof document !== 'undefined'
            ? (document.querySelector<HTMLElement>('h1') ?? null)
            : null;
        focusGuard.restore(
          isUnsnooze
            ? [firstSnoozePresetButton, feedHeading]
            : [() => triggerEl ?? null, firstSnoozePresetButton, feedHeading],
        );
      } catch {
        // Ignore focus restoration errors.
      }
    }

    try {
      await refreshAll();
    } catch {
      // Preserve snooze toast if background reload fails.
    }
  }

  async function reloadUnreadArticles() {
    if (reloadingArticles || saving) return;
    const focusGuard = createFocusGuard(() => reloadButtonEl);
    reloadingArticles = true;
    saveError = '';
    try {
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fetch_full_text: fetchFullText,
          css_selector: cssSelector.trim(),
          remove_selector: removeSelector.trim(),
          ...(urlRewriteRules.trim() !== '' ||
          baseline.urlRewriteRules.trim() !== ''
            ? { url_rewrite_rules: urlRewriteRules.trim() }
            : {}),
          reload_articles: true,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        feed?: FeedData;
        queuedCrawls?: number;
      } | null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        throw new Error('Session expired — sign in to manage feeds.');
      }
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to reload unread articles');
      }
      clearSessionExpired();
      sessionExpired = false;
      if (data?.feed) {
        const nextFetchFullText = Boolean(data.feed.fetch_full_text);
        const nextCssSelector = String(data.feed.css_selector ?? '');
        const nextRemoveSelector = String(data.feed.remove_selector ?? '');
        const nextUrlRewriteRules = String(data.feed.url_rewrite_rules ?? '');
        feed = data.feed;
        fetchFullText = nextFetchFullText;
        cssSelector = nextCssSelector;
        removeSelector = nextRemoveSelector;
        urlRewriteRules = nextUrlRewriteRules;
        baseline = {
          ...baseline,
          fetchFullText: nextFetchFullText,
          cssSelector: nextCssSelector,
          removeSelector: nextRemoveSelector,
          urlRewriteRules: nextUrlRewriteRules,
        };
      }
      const queued = Number(data?.queuedCrawls || 0);
      addToast(
        queued > 0
          ? `Queued re-extraction for ${queued} unread ${queued === 1 ? 'article' : 'articles'}`
          : 'No unread unsaved articles to reload',
        queued > 0 ? 'success' : 'info',
      );
      try {
        await refreshAll();
      } catch {
        // Preserve successful reload state if UI refresh fails
      }
    } catch (error) {
      saveError =
        error instanceof Error
          ? error.message
          : 'Failed to reload unread articles';
    } finally {
      reloadingArticles = false;
      try {
        await tick();
        focusGuard.restore(() => reloadButtonEl);
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }

  async function saveSelectorRules() {
    if (saving || savingSelectorRules || previewLoading) return;
    savingSelectorRules = true;
    previewError = '';
    if (
      saveErrorField === 'css_selector' ||
      saveErrorField === 'remove_selector' ||
      saveErrorField === 'url_rewrite_rules'
    ) {
      saveError = '';
      saveErrorField = null;
    }
    try {
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          css_selector: cssSelector.trim(),
          remove_selector: removeSelector.trim(),
          ...(urlRewriteRules.trim() !== '' ||
          baseline.urlRewriteRules.trim() !== ''
            ? { url_rewrite_rules: urlRewriteRules.trim() }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        field?: string;
        feed?: FeedData;
        queuedCrawls?: number;
      } | null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        saveErrorField = null;
        saveError = 'Session expired — sign in to save selector rules.';
        return;
      }
      if (!res.ok || !data?.feed) {
        const message = data?.error || 'Failed to save selector rules';
        saveErrorField = inferSaveErrorField(data?.field, message);
        saveError = message;
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      if (saveErrorField === null) {
        saveError = '';
      }
      const nextCssSelector = String(data.feed.css_selector ?? '');
      const nextRemoveSelector = String(data.feed.remove_selector ?? '');
      const nextUrlRewriteRules = String(data.feed.url_rewrite_rules ?? '');
      if (!unmounted) {
        feed = data.feed;
        cssSelector = nextCssSelector;
        removeSelector = nextRemoveSelector;
        urlRewriteRules = nextUrlRewriteRules;
        baseline = {
          ...baseline,
          cssSelector: nextCssSelector,
          removeSelector: nextRemoveSelector,
          urlRewriteRules: nextUrlRewriteRules,
        };
      }
      const queued = Number(data.queuedCrawls || 0);
      if (queued > 0) {
        addToast(
          `Queued full-text extraction for ${queued} unread ${queued === 1 ? 'article' : 'articles'}`,
          'info',
        );
      } else {
        addToast('Selector rules saved', 'success');
      }
      try {
        await refreshAll();
      } catch {
        addToast(
          'Selector rules saved, but failed to refresh the view.',
          'warning',
        );
      }
      if (!unmounted) {
        closePreviewDrawer();
      }
    } catch (error) {
      if (!unmounted) {
        previewError =
          error instanceof Error
            ? error.message
            : 'Failed to save selector rules';
      }
    } finally {
      if (!unmounted) {
        savingSelectorRules = false;
      }
    }
  }

  async function runSelectorPreview() {
    if (previewLoading) return;
    const previousActive =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    const focusGuard = createFocusGuard(
      previousActive && previewDrawerEl?.contains(previousActive)
        ? previousActive
        : null,
    );
    previewLoading = true;
    previewError = '';
    try {
      const draftFeedUrl = isSelectingCandidate
        ? selectedCandidateUrl.trim()
        : feedUrl.trim();
      const res = await fetchWithCsrf(
        `/api/feeds/${pageData.feedId}/preview-selector`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(selectedPreviewArticleId
              ? { article_id: selectedPreviewArticleId }
              : {}),
            css_selector: cssSelector.trim(),
            remove_selector: removeSelector.trim(),
            ...(urlRewriteRules.trim() !== '' ||
            baseline.urlRewriteRules.trim() !== ''
              ? { url_rewrite_rules: urlRewriteRules.trim() }
              : {}),
            use_proxy: useProxy,
            ...(draftFeedUrl ? { feed_url: draftFeedUrl } : {}),
            auth_username: authUsername.trim(),
            user_agent: userAgent.trim(),
            ...(authPassword.length > 0 ? { auth_password: authPassword } : {}),
            ...(clearAuthPassword ? { clear_auth_password: true } : {}),
            ...(cookieHeader.trim().length > 0
              ? { cookie_header: cookieHeader.trim() }
              : {}),
            ...(clearCookieHeader ? { clear_cookie_header: true } : {}),
            ...(customHeaders.trim().length > 0
              ? { custom_headers: customHeaders.trim() }
              : {}),
            ...(clearCustomHeaders ? { clear_custom_headers: true } : {}),
          }),
        },
      );
      const data = (await res.json().catch(() => null)) as
        (SelectorPreviewResponse & { error?: string }) | null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        previewResult = null;
        throw new Error('Session expired — sign in to preview selectors.');
      }
      if (!res.ok || !data?.content) {
        previewResult = null;
        throw new Error(
          data?.error || 'Could not preview selectors for this article.',
        );
      }
      clearSessionExpired();
      sessionExpired = false;
      previewResult = data;
    } catch (error) {
      previewError =
        error instanceof Error
          ? error.message
          : 'Could not preview selectors for this article.';
    } finally {
      previewLoading = false;
      if (!unmounted && showPreviewDrawer && focusGuard.shouldRestore()) {
        await tick();
        if (
          !unmounted &&
          showPreviewDrawer &&
          (!previewDrawerEl ||
            typeof document === 'undefined' ||
            !previewDrawerEl.contains(document.activeElement))
        ) {
          focusGuard.restore([
            () =>
              previousActive &&
              previousActive !== previewDrawerEl &&
              previewDrawerEl?.contains(previousActive)
                ? previousActive
                : null,
            () => previewTestButtonEl,
            () => previewModeToggleEl,
            () => previewDrawerEl,
          ]);
        }
      }
    }
  }

  function openPreviewDrawer() {
    if (!hasPreviewSamples) return;
    previewPreviouslyFocused =
      (typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null) ?? previewTriggerEl;
    previewRestoreFocusOnClose = true;
    showPreviewDrawer = true;
    void runSelectorPreview();
  }

  function closePreviewDrawer(options: { restoreFocus?: boolean } = {}) {
    if (!showPreviewDrawer) return;
    previewRestoreFocusOnClose = options.restoreFocus ?? true;
    showPreviewDrawer = false;
  }

  async function runFilterRulesPreview(triggerEl?: HTMLElement | null) {
    if (filterPreviewLoading || saving) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => filterPreviewTriggerEl),
    );
    const snapshot = {
      blockRules,
      keepRules,
      markReadRules,
      autoSaveRules,
      autoTagRules,
    };
    const request = ++filterPreviewRequest;
    filterPreviewOpen = true;
    filterPreviewLoading = true;
    filterPreviewError = '';
    filterApplyError = '';
    filterUndoError = '';
    try {
      const res = await fetchWithCsrf(
        `/api/feeds/${pageData.feedId}/preview-rules`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            block_rules: snapshot.blockRules,
            keep_rules: snapshot.keepRules,
            mark_read_rules: snapshot.markReadRules,
            auto_save_rules: snapshot.autoSaveRules,
            auto_tag_rules: snapshot.autoTagRules,
          }),
        },
      );
      const data = (await res.json().catch(() => null)) as
        (FilterRulePreviewResponse & { error?: string; field?: string }) | null;
      // The reader moved to another feed while this was in flight.
      if (request !== filterPreviewRequest) return;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        filterPreviewResult = null;
        filterPreviewError =
          'Session expired — sign in to preview filter rules.';
        return;
      }
      if (!res.ok || !data || typeof data.evaluatedCount !== 'number') {
        filterPreviewResult = null;
        const message = data?.error || 'Could not preview filter rules.';
        filterPreviewError = message;
        if (data?.field) {
          saveError = message;
          saveErrorField = inferSaveErrorField(data.field, message);
        }
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      if (
        saveErrorField === 'block_rules' ||
        saveErrorField === 'keep_rules' ||
        saveErrorField === 'mark_read_rules' ||
        saveErrorField === 'auto_save_rules' ||
        saveErrorField === 'auto_tag_rules'
      ) {
        saveError = '';
        saveErrorField = null;
      }
      filterPreviewResult = data;
      filterPreviewSnapshot = snapshot;
    } catch {
      if (request !== filterPreviewRequest) return;
      filterPreviewResult = null;
      filterPreviewError = 'Could not preview filter rules.';
    } finally {
      if (request === filterPreviewRequest) {
        filterPreviewLoading = false;
        await tick();
        if (!unmounted) {
          focusGuard.retain();
        }
      }
    }
  }

  async function applyFeedFilterRulesRetroactively() {
    if (
      filterApplyLoading ||
      filterUndoLoading ||
      saving ||
      filterRulesDirty ||
      filterPreviewStale
    ) {
      return;
    }
    const request = filterPreviewRequest;
    const scope = offlineScope;
    let shouldRefresh = false;
    filterApplyLoading = true;
    filterApplyError = '';
    filterUndoError = '';
    filterUndoResult = null;
    try {
      const res = await fetchWithCsrf(
        `/api/feeds/${pageData.feedId}/apply-rules`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      const data = (await res.json().catch(() => null)) as
        (FilterRuleRetroactiveApplyResponse & { error?: string }) | null;
      if (request !== filterPreviewRequest || unmounted) return;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        filterApplyError = 'Session expired — sign in to apply filter rules.';
        return;
      }
      if (!res.ok || !data || typeof data.runId !== 'string') {
        filterApplyError = data?.error || 'Could not apply filter rules.';
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      filterApplyResult = data;
      if (data.stats) {
        feedFilterRuleStats = data.stats;
      }
      shouldRefresh = data.affectedCount > 0;
    } catch {
      if (request !== filterPreviewRequest || unmounted) return;
      filterApplyError = 'Could not apply filter rules.';
    } finally {
      if (request === filterPreviewRequest) {
        filterApplyLoading = false;
      }
    }
    if (shouldRefresh && request === filterPreviewRequest && !unmounted) {
      try {
        await refreshCachedSnapshot(scope, { force: true });
      } catch {
        // Isolate offline snapshot refresh errors.
      }
      if (request === filterPreviewRequest && !unmounted) {
        try {
          await refreshAll();
        } catch {
          // Isolate post-apply refresh errors.
        }
      }
    }
  }

  async function undoFeedFilterRulesApply(runId: string) {
    if (filterUndoLoading || filterApplyLoading || !runId) return;
    const request = filterPreviewRequest;
    const scope = offlineScope;
    let shouldRefresh = false;
    filterUndoLoading = true;
    filterUndoError = '';
    try {
      const res = await fetchWithCsrf(
        `/api/feeds/${pageData.feedId}/apply-rules`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId }),
        },
      );
      const data = (await res.json().catch(() => null)) as
        (FilterRuleRetroactiveUndoResponse & { error?: string }) | null;
      if (request !== filterPreviewRequest || unmounted) return;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        filterUndoError = 'Session expired — sign in to undo filter rules.';
        return;
      }
      if (!res.ok || !data || typeof data.revertedCount !== 'number') {
        filterUndoError = data?.error || 'Could not undo retroactive apply.';
        return;
      }
      clearSessionExpired();
      sessionExpired = false;
      filterUndoResult = data;
      if (data.stats) {
        feedFilterRuleStats = data.stats;
      }
      shouldRefresh = data.revertedCount > 0;
    } catch {
      if (request !== filterPreviewRequest || unmounted) return;
      filterUndoError = 'Could not undo retroactive apply.';
    } finally {
      if (request === filterPreviewRequest) {
        filterUndoLoading = false;
      }
    }
    if (shouldRefresh && request === filterPreviewRequest && !unmounted) {
      try {
        await refreshCachedSnapshot(scope, { force: true });
      } catch {
        // Isolate offline snapshot refresh errors.
      }
      if (request === filterPreviewRequest && !unmounted) {
        try {
          await refreshAll();
        } catch {
          // Isolate post-undo refresh errors.
        }
      }
    }
  }

  $effect(() => {
    if (!showPreviewDrawer) return;
    const opener = previewPreviouslyFocused;
    previewPreviouslyFocused = null;
    return attachFocusTrap({
      container: () => previewDrawerEl,
      initialFocus: 'first',
      initialFocusTiming: 'tick',
      restoreFocus: () => previewRestoreFocusOnClose,
      previouslyFocused: opener,
      fallbackFocus: () => previewTriggerEl,
      onEscape: () => closePreviewDrawer(),
    });
  });

  function requestDeleteFeed() {
    if (deleting || clearing || merging) return;
    confirmingAction = 'delete';
  }

  function requestClearFeedItems() {
    if (deleting || clearing || merging) return;
    confirmingAction = 'clear';
  }

  function requestMergeFeed() {
    if (deleting || clearing || merging || mergeTargetOptions.length === 0) {
      return;
    }
    const preferredTarget =
      pageData.collidingFeed &&
      mergeTargetOptions.some((item) => item.id === pageData.collidingFeed?.id)
        ? pageData.collidingFeed.id
        : mergeTargetOptions.some((item) => item.id === selectedMergeTargetId)
          ? selectedMergeTargetId
          : (mergeTargetOptions[0]?.id ?? '');
    selectedMergeTargetId = preferredTarget;
    confirmingBannerMerge = false;
    confirmingAction = 'merge';
  }

  function requestBannerMerge() {
    if (bannerBusy || saving || merging || deleting || clearing) return;
    if (!pageData.collidingFeed) return;
    bannerError = '';
    confirmingAction = null;
    confirmingBannerMerge = true;
  }

  async function cancelBannerMerge() {
    if (merging) return;
    confirmingBannerMerge = false;
    try {
      await tick();
      bannerMergeButtonEl?.focus();
    } catch {
      // Ignore focus restoration errors.
    }
  }

  async function cancelConfirmDialog() {
    if (deleting || clearing || merging) return;
    const previous = confirmingAction;
    confirmingAction = null;
    if (!previous) return;
    try {
      await tick();
      if (previous === 'delete') {
        deleteButtonEl?.focus();
      } else if (previous === 'merge') {
        mergeButtonEl?.focus();
      } else {
        clearButtonEl?.focus();
      }
    } catch {
      // Ignore focus restoration errors.
    }
  }

  async function performFeedMerge(
    targetFeedId: string,
    source: 'banner' | 'settings',
    triggerEl?: HTMLButtonElement | null,
  ) {
    if (merging || deleting || clearing) return;
    const trimmedTargetId = targetFeedId.trim();
    if (!trimmedTargetId) {
      addToast('Select a target feed to merge into.', 'error');
      return;
    }
    const fallbackEl =
      source === 'banner' ? bannerMergeButtonEl : mergeButtonEl;
    const dialogEl =
      source === 'banner' ? bannerConfirmDialogEl : confirmDialogEl;
    const focusGuard = createFocusGuard(dialogEl ?? triggerEl ?? fallbackEl);
    confirmingAction = null;
    confirmingBannerMerge = false;
    bannerError = '';
    merging = true;
    let merged = false;
    let mergeFailed = false;
    let mergeMutationId: number | undefined;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetFeedId: trimmedTargetId }),
      });
      const result =
        typeof res.json === 'function'
          ? ((await res.json().catch(() => null)) as {
              error?: string;
              movedArticles?: unknown;
              mergedArticles?: unknown;
              deletedArticleIds?: unknown;
            } | null)
          : null;
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        mergeFailed = true;
        const msg = 'Session expired — sign in to manage feeds.';
        if (source === 'banner') bannerError = msg;
        addToast(msg, 'error');
      } else if (res.ok) {
        clearSessionExpired();
        sessionExpired = false;
        const deletedArticleIds = Array.isArray(result?.deletedArticleIds)
          ? result.deletedArticleIds.filter(
              (id): id is string => typeof id === 'string',
            )
          : undefined;
        const movedCount = Math.max(0, Number(result?.movedArticles || 0));
        const mergedCount = Math.max(0, Number(result?.mergedArticles || 0));
        cancelActiveClientSync();
        mergeMutationId = emitFeedStateMutation({
          type: 'delete_feeds',
          feedIds: [pageData.feedId],
        });
        const targetFeedFromOptions = pageData.mergeTargetFeeds?.find(
          (item) => item.id === trimmedTargetId,
        );
        const targetFeedFromBanner =
          pageData.collidingFeed?.id === trimmedTargetId
            ? pageData.collidingFeed
            : null;
        const targetFeedTitle =
          targetFeedFromOptions?.title ?? targetFeedFromBanner?.title;
        const targetFeedCategory = targetFeedFromOptions
          ? targetFeedFromOptions.category
          : undefined;
        await syncOfflineFeedAction(offlineScope, [pageData.feedId], {
          type: 'merge',
          targetFeedId: trimmedTargetId,
          ...(targetFeedTitle !== undefined ? { targetFeedTitle } : {}),
          ...(targetFeedCategory !== undefined ? { targetFeedCategory } : {}),
          ...(deletedArticleIds ? { deletedArticleIds } : {}),
        }).catch(() => undefined);
        const parts: string[] = [];
        if (movedCount > 0) {
          parts.push(
            `${movedCount} ${movedCount === 1 ? 'article' : 'articles'} moved`,
          );
        }
        if (mergedCount > 0) {
          parts.push(
            `${mergedCount} ${mergedCount === 1 ? 'duplicate' : 'duplicates'} merged`,
          );
        }
        addToast(
          parts.length > 0
            ? `Feed merged (${parts.join(', ')})`
            : 'Feed merged',
          'success',
        );
        merged = true;
      } else {
        const errorMsg = result?.error || 'Failed to merge feed';
        if (source === 'banner') bannerError = errorMsg;
        throw new Error(errorMsg);
      }
    } catch (err) {
      mergeFailed = true;
      const errorMsg =
        err instanceof Error && err.message
          ? err.message
          : 'Failed to merge feed';
      if (source === 'banner' && !bannerError) bannerError = errorMsg;
      addToast(errorMsg, 'error');
    } finally {
      merging = false;
      if (!merged && focusGuard.shouldRestore()) {
        await tick();
        focusGuard.retain(() =>
          source === 'banner' ? bannerMergeButtonEl : mergeButtonEl,
        );
      }
    }

    if (merged) {
      let refreshSucceeded = false;
      try {
        await goto(`/feeds/${trimmedTargetId}`);
        await refreshAll();
        refreshSucceeded = true;
      } catch {
        // Isolate post-merge navigation/refresh errors.
      } finally {
        if (mergeMutationId !== undefined) {
          completeFeedStateMutation(mergeMutationId, { refreshSucceeded });
        }
      }
    } else if (mergeFailed) {
      try {
        await tick();
        focusGuard.restore([
          () => (source === 'banner' ? bannerMergeButtonEl : mergeButtonEl),
        ]);
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }

  async function confirmDeleteFeed(triggerEl?: HTMLButtonElement | null) {
    if (deleting || clearing) return;
    const focusGuard = createFocusGuard(
      confirmDialogEl ?? triggerEl ?? deleteButtonEl,
    );
    confirmingAction = null;
    deleting = true;
    let deleted = false;
    let deleteFailed = false;
    let deleteMutationId: number | undefined;
    try {
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        deleteFailed = true;
        addToast('Session expired — sign in to manage feeds.', 'error');
      } else if (res.ok) {
        clearSessionExpired();
        sessionExpired = false;
        const result =
          typeof res.json === 'function'
            ? ((await res.json().catch(() => null)) as {
                deletedArticleIds?: unknown;
              } | null)
            : null;
        const deletedArticleIds = Array.isArray(result?.deletedArticleIds)
          ? result.deletedArticleIds.filter(
              (id): id is string => typeof id === 'string',
            )
          : undefined;
        cancelActiveClientSync();
        deleteMutationId = emitFeedStateMutation({
          type: 'delete_feeds',
          feedIds: [pageData.feedId],
        });
        await syncOfflineFeedAction(offlineScope, [pageData.feedId], {
          type: 'delete',
          ...(deletedArticleIds ? { articleIds: deletedArticleIds } : {}),
        }).catch(() => undefined);
        addToast('Feed deleted', 'success');
        deleted = true;
      } else {
        throw new Error();
      }
    } catch {
      deleteFailed = true;
      addToast('Failed to delete feed', 'error');
    } finally {
      deleting = false;
      if (!deleted && focusGuard.shouldRestore()) {
        await tick();
        focusGuard.retain(() => deleteButtonEl);
      }
    }

    if (deleted) {
      let refreshSucceeded = false;
      try {
        await goto('/');
        await refreshAll();
        refreshSucceeded = true;
      } catch {
        // Isolate post-delete navigation/refresh errors.
      } finally {
        if (deleteMutationId !== undefined) {
          completeFeedStateMutation(deleteMutationId, { refreshSucceeded });
        }
      }
    } else if (deleteFailed) {
      try {
        await tick();
        focusGuard.restore([() => deleteButtonEl]);
      } catch {
        // Ignore focus restoration errors.
      }
    }
  }

  async function confirmClearFeedItems(triggerEl?: HTMLButtonElement | null) {
    if (clearing || deleting) return;
    const focusGuard = createFocusGuard(
      confirmDialogEl ?? triggerEl ?? clearButtonEl,
    );
    confirmingAction = null;
    clearing = true;
    let clearedOk = false;
    try {
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        await replayOfflineMutations(offlineScope, {
          fetchImpl: fetchWithCsrf,
        }).catch(() => undefined);
      }
      const res = await fetchWithCsrf(`/api/feeds/${pageData.feedId}/clear`, {
        method: 'POST',
      });
      if (res.status === 401) {
        markSessionExpired();
        sessionExpired = true;
        addToast('Session expired — sign in to manage feeds.', 'error');
      } else if (res.ok) {
        clearSessionExpired();
        sessionExpired = false;
        const result = (await res.json().catch(() => ({}))) as {
          cleared?: unknown;
          preservedSaved?: unknown;
        };
        await syncOfflineFeedAction(offlineScope, [pageData.feedId], {
          type: 'clear',
        }).catch(() => undefined);
        const toast = formatClearFeedResultToast(result);
        addToast(toast.message, toast.type);
        clearedOk = true;
      } else {
        throw new Error();
      }
    } catch {
      addToast('Failed to clear feed items', 'error');
    } finally {
      clearing = false;
      if (focusGuard.shouldRestore()) {
        await tick();
        focusGuard.retain(() => clearButtonEl);
      }
    }

    if (clearedOk) {
      try {
        await refreshAll();
      } catch {
        // Isolate post-clear refresh errors.
      }
    }
    try {
      await tick();
      focusGuard.restore([() => clearButtonEl]);
    } catch {
      // Ignore focus restoration errors.
    }
  }
</script>

<svelte:head>
  <title>{feed.title || 'Feed'} · Feed Me Maybe</title>
</svelte:head>

{#snippet dirtyBadge(isDirty: boolean)}
  {#if isDirty}
    <span
      data-dirty-badge
      class="ml-1.5 inline-flex items-center rounded-none px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-300"
      style="background: color-mix(in oklch, var(--color-warning-500) 16%, transparent);"
    >
      Modified
    </span>
  {/if}
{/snippet}

<PullToRefresh
  onSync={handleSync}
  {syncing}
  disabled={!feed.enabled}
  statusMessage={syncStatusAnnouncement}
>
  <StreamHeader
    title={feed.title || 'Untitled Feed'}
    showQuickJump={Boolean(pageData.showHiddenContent)}
  >
    {#snippet subtitle()}
      {#if plainFeedDescription || validatedSiteUrl || hasPollDiagnostics}
        <div class="mt-1.5 space-y-1.5">
          {#if plainFeedDescription}
            <p
              class="max-w-3xl text-sm leading-relaxed text-[var(--fmm-ink-secondary)]"
            >
              {plainFeedDescription}
            </p>
          {/if}
          {#if validatedSiteUrl || hasPollDiagnostics}
            <div
              class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--fmm-ink-muted)]"
            >
              {#if validatedSiteUrl}
                <a
                  href={validatedSiteUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1 font-medium text-[var(--fmm-accent-fg)] underline decoration-primary-400/40 underline-offset-2 hover:text-primary-200"
                >
                  <span>{siteDisplayLabel}</span>
                  <span aria-hidden="true">↗</span>
                </a>
              {/if}
              {#if isWebhookFeed}
                {#if diagnosticLastCheckAt}
                  <span>
                    Last push: {formatDiagnosticPastTime(diagnosticLastCheckAt)}
                  </span>
                {/if}
                <span>Push-only webhook</span>
              {:else if hasPollDiagnostics}
                <span>
                  Last check: {formatDiagnosticPastTime(diagnosticLastCheckAt)}
                </span>
                {#if diagnosticIntervalMins !== null}
                  <span>
                    {diagnosticQuietMultiplier > 1
                      ? `Poll: every ${diagnosticIntervalMins}m (${diagnosticQuietMultiplier}x quiet backoff)`
                      : `Poll: every ${diagnosticIntervalMins}m`}
                  </span>
                {/if}
                <span>
                  Next check: {formatDiagnosticNextDue(
                    diagnosticNextDueAt,
                    Boolean(feed.enabled ?? pageData.feed?.enabled ?? true),
                    Boolean(
                      (
                        feed.poll_suspended_reason ??
                        pageData.feed?.poll_suspended_reason
                      )?.trim(),
                    ),
                  )}
                </span>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    {/snippet}
    {#snippet badges()}
      {#if feed.source_type === 'reddit'}
        {const meta = $derived(parseRedditMeta(feed.source_metadata))}
        {#if meta}
          <div
            class="mt-1 flex flex-wrap items-center gap-2 text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            <span
              class="inline-flex items-center gap-1 px-1.5 py-0.5 font-medium"
              style="background: color-mix(in oklch, var(--color-primary-500) 10%, transparent); color: var(--color-primary-300); border-radius: 0;"
            >
              Reddit
            </span>
            {#if meta.subreddit}
              <span>{meta.subreddit}</span>
            {/if}
            {#if meta.username}
              <span>u/{meta.username}</span>
            {/if}
            {#if meta.query}
              <span>Search: {meta.query}</span>
            {/if}
            {#if meta.redditKind}
              <span class="capitalize">
                {meta.redditKind.replace('_', ' ')}
              </span>
            {/if}
          </div>
        {/if}
      {/if}

      {#if !feed.enabled || isSnoozed || feed.poll_suspended_reason || pageData.feedHealth?.status === 'dormant' || feed.redirected_from_url || feed.use_proxy || feed.fetch_full_text || feed.auth_username || feed.has_auth_password || feed.auth_password_unreadable || feed.has_cookie_header || feed.cookie_header_unreadable || feed.has_custom_headers || feed.custom_headers_unreadable || feed.user_agent || pageData.showHiddenContent}
        <div class="mt-3 flex flex-wrap items-center gap-2">
          {#if isSnoozed && snoozedUntil !== null}
            <span
              data-snooze-badge
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Snoozed until {formatSnoozedUntil(snoozedUntil)}
            </span>
          {/if}
          {#if !feed.enabled}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 12%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Disabled
            </span>
          {:else if feed.poll_suspended_reason === 'gone_410'}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-error-500) 14%, transparent); color: var(--fmm-error-fg); border-radius: 0;"
            >
              Retired (410)
            </span>
          {:else if feed.poll_suspended_reason === 'auth_redirect'}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Reauth needed
            </span>
          {:else if feed.poll_suspended_reason === 'credentials_unreadable'}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Credentials unreadable
            </span>
          {:else if feed.poll_suspended_reason}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Auto-paused
            </span>
          {:else if pageData.feedHealth?.status === 'dormant'}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Dormant
            </span>
          {/if}
          {#if feed.redirected_from_url}
            <span
              class="inline-flex max-w-full items-center gap-1 truncate px-2 py-0.5 text-[10px] font-medium"
              style="background: color-mix(in oklch, var(--color-surface-400) 14%, transparent); color: var(--fmm-ink-secondary); border-radius: 0;"
              title="Migrated from {feed.redirected_from_url}"
            >
              Migrated from {feed.redirected_from_url}
            </span>
          {/if}
          {#if feed.use_proxy}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-primary-500) 12%, transparent); color: var(--color-primary-300); border-radius: 0;"
            >
              Proxy
            </span>
          {/if}
          {#if feed.fetch_full_text}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-success-500) 14%, transparent); color: var(--fmm-success-fg); border-radius: 0;"
            >
              Full Text
            </span>
          {/if}
          {#if feed.auth_password_unreadable}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Password unreadable
            </span>
          {:else if feed.auth_username || feed.has_auth_password}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-primary-500) 14%, transparent); color: var(--color-primary-300); border-radius: 0;"
            >
              Basic Auth
            </span>
          {/if}
          {#if feed.cookie_header_unreadable}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Cookie unreadable
            </span>
          {:else if feed.has_cookie_header}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-secondary-500) 14%, transparent); color: var(--color-secondary-300); border-radius: 0;"
            >
              Cookie
            </span>
          {/if}
          {#if feed.custom_headers_unreadable}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-warning-500) 14%, transparent); color: var(--fmm-warning-fg); border-radius: 0;"
            >
              Headers unreadable
            </span>
          {:else if feed.has_custom_headers}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-secondary-500) 14%, transparent); color: var(--color-secondary-300); border-radius: 0;"
              title={feed.custom_header_names &&
              feed.custom_header_names.length > 0
                ? feed.custom_header_names.join(', ')
                : 'Custom HTTP headers configured'}
            >
              {feed.custom_header_names && feed.custom_header_names.length > 0
                ? `Custom Headers (${feed.custom_header_names.length})`
                : 'Custom Headers'}
            </span>
          {/if}
          {#if feed.user_agent}
            <span
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-surface-200) 14%, transparent); color: var(--fmm-ink-secondary); border-radius: 0;"
            >
              User-Agent
            </span>
          {/if}
          {#if pageData.showHiddenContent}
            <span
              data-hidden-count-badge
              class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
              style="background: color-mix(in oklch, var(--color-secondary-500) 12%, transparent); color: var(--color-secondary-300); border-radius: 0;"
            >
              Hidden · {totalHiddenArticles}
            </span>
          {/if}
        </div>
      {/if}
      {#if !showRedirectBanner && !showSuspensionBanner && (feed.error_count > 0 || feed.last_fetch_status === 'error')}
        {const displayErrorCount = $derived(
          Math.max(1, Number(feed.error_count || 0)),
        )}
        <div
          class="mt-3 flex flex-wrap items-start justify-between gap-2 text-sm text-[var(--fmm-error-fg)]"
        >
          <p class="min-w-0 flex-1 break-words">
            {displayErrorCount} failed {displayErrorCount === 1
              ? 'attempt'
              : 'attempts'}
            {#if feed.last_error}<span class="block">
                {feed.last_error}
              </span>{/if}
          </p>
          {#if feed.source_type !== 'web_scrape'}
            <button
              type="button"
              class="shrink-0 rounded-none border border-[var(--fmm-error-border)] bg-error-950/40 px-3 py-1.5 text-xs font-medium text-[var(--fmm-error-fg)] transition-colors hover:bg-error-900/50 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={bannerBusy || saving || syncing}
              aria-busy={bannerAction === 'discover' || undefined}
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(event, bannerBusy || saving || syncing)
                ) {
                  return;
                }
                void discoverReplacementFeed(event.currentTarget);
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  bannerBusy || saving || syncing,
                )}
            >
              {bannerAction === 'discover'
                ? 'Searching…'
                : 'Find replacement feed'}
            </button>
          {/if}
        </div>
        {#if bannerError}
          <p class="mt-2 text-xs text-[var(--fmm-error-fg)]" role="alert">
            {bannerError}
          </p>
        {/if}
      {/if}

      {#if !showRedirectBanner && (Number(pageData.feedHealth?.crawlFailureCount || 0) > 0 || Number(pageData.feedHealth?.crawlPendingCount || 0) > 0)}
        <p class="mt-3 break-words text-xs text-[var(--fmm-warning-fg)]">
          {#if Number(pageData.feedHealth?.crawlFailureCount || 0) > 0}
            {pageData.feedHealth?.crawlFailureCount} failed full-text {pageData
              .feedHealth?.crawlFailureCount === 1
              ? 'crawl'
              : 'crawls'}
          {/if}
          {#if Number(pageData.feedHealth?.crawlFailureCount || 0) > 0 && Number(pageData.feedHealth?.crawlPendingCount || 0) > 0}
            <span aria-hidden="true"> · </span>
          {/if}
          {#if Number(pageData.feedHealth?.crawlPendingCount || 0) > 0}
            {pageData.feedHealth?.crawlPendingCount} full-text {pageData
              .feedHealth?.crawlPendingCount === 1
              ? 'crawl'
              : 'crawls'} pending
          {/if}
          {#if pageData.feedHealth?.lastCrawlError}
            <span class="block text-[var(--fmm-ink-muted)]">
              {pageData.feedHealth.lastCrawlError}
            </span>
          {/if}
        </p>
      {/if}
    {/snippet}

    {#snippet actions()}
      {#if !showRedirectBanner && Number(pageData.feedHealth?.crawlFailureCount || 0) > 0}
        <SpinnerButton
          bind:buttonEl={retryCrawlsButtonEl}
          baseClass="btn preset-tonal inline-flex h-10 items-center justify-center gap-2 px-3 text-xs"
          busy={retryingCrawls}
          label="Retry failed crawls"
          busyLabel="Retrying crawls…"
          onclick={handleRetryCrawls}
        />
      {/if}
      {#if !isWebhookFeed}
        {#if Boolean(feed.enabled) && Boolean(validatedNextPageUrl)}
          <SpinnerButton
            bind:buttonEl={backfillButtonEl}
            baseClass="btn preset-tonal inline-flex h-10 items-center justify-center gap-2 px-3 text-xs"
            busy={backfilling}
            disabled={syncing}
            label="Fetch older posts"
            busyLabel="Fetching older posts…"
            onclick={() => void handleBackfill()}
          />
        {/if}
        <SpinnerButton
          bind:buttonEl={refreshButtonEl}
          baseClass="btn preset-filled-surface-200-800 inline-flex h-10 items-center justify-center gap-2 px-3 {Boolean(
            feed.enabled,
          ) && Boolean(feed.poll_suspended_reason)
            ? 'opacity-70'
            : ''}"
          busy={syncing}
          disabled={!feed.enabled}
          label="Refresh feed"
          busyLabel="Refreshing…"
          onclick={() => void handleSync()}
          title={!feed.enabled
            ? 'Feed is paused. Enable it in Settings to refresh.'
            : feed.poll_suspended_reason
              ? 'Automatic polling is suspended. Review the recovery banner or refresh manually.'
              : undefined}
        />
      {/if}
      <ToggleButton
        class="btn flex h-10 w-10 items-center justify-center p-0 lg:w-auto lg:gap-2 lg:px-3.5"
        pressedClass="border border-primary-400/45 bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]"
        unpressedClass="preset-filled-surface-200-800"
        onclick={toggleHiddenContent}
        pressed={Boolean(pageData.showHiddenContent)}
        label="Show hidden"
        accessibleLabel="Show hidden articles"
        labelClass="hidden lg:inline"
        title={pageData.showHiddenContent
          ? 'Hide hidden articles'
          : 'Show hidden articles'}
      >
        {#snippet icon()}
          {#if pageData.showHiddenContent}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <path
                d="M3.98 8.223A10.94 10.94 0 0 1 12 5c5.5 0 9.5 3.5 11 7a10.94 10.94 0 0 1-4.203 5.277"
              />
              <path
                d="M6.228 6.228A11 11 0 0 0 2 12c1.5 3.5 5.5 7 10 7 1.223 0 2.37-.184 3.428-.514"
              />
              <path d="M14.12 14.12A3 3 0 0 1 9.88 9.88" />
              <path d="m1 1 22 22" />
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
              aria-hidden="true"
            >
              <path
                d="M2.062 12.348a1 1 0 0 1 0-.696 11 11 0 0 1 19.876 0 1 1 0 0 1 0 .696 11 11 0 0 1-19.876 0"
              />
              <path d="M10 10a3 3 0 1 0 4 4" />
            </svg>
          {/if}
        {/snippet}
      </ToggleButton>
      <button
        bind:this={settingsButtonEl}
        type="button"
        class="btn preset-filled-surface-200-800 flex h-10 w-10 items-center justify-center p-0 lg:w-auto lg:gap-2 lg:px-3.5"
        onclick={() => {
          showSettings = !showSettings;
          if (!showSettings) {
            confirmingAction = null;
            pendingCredentialRedirectConfirm = false;
          }
        }}
        aria-label="Settings"
        aria-expanded={showSettings}
        title="Settings"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
        >
          <path
            d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.1a2 2 0 0 1-1-1.72v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
          /><circle cx="12" cy="12" r="3" />
        </svg>
        <span class="hidden lg:inline">Settings</span>
      </button>
    {/snippet}
  </StreamHeader>

  {#if sessionExpired}
    <div
      data-feed-signin-notice
      role="alert"
      class="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-4 py-3 text-sm text-[var(--fmm-warning-fg)]"
    >
      <span>Session expired — sign in to manage this feed.</span>
      <a href={signInHref} class="btn btn-sm preset-filled-primary-500">
        Sign in
      </a>
    </div>
  {/if}

  {#if recentFetchLogs !== null}
    <details
      data-sync-history
      class="glass-card mb-6 px-4 py-3 text-xs text-[var(--fmm-ink-secondary)]"
    >
      <summary
        class="flex cursor-pointer items-center justify-between gap-3 font-medium text-[var(--fmm-ink)] select-none"
      >
        <span class="flex flex-wrap items-center gap-2">
          <span>Sync history</span>
          <span class="text-[var(--fmm-ink-muted)]">
            ({recentFetchLogs.length}
            {recentFetchLogs.length === 1 ? 'recent poll' : 'recent polls'})
          </span>
        </span>
        <span class="text-[11px] text-[var(--fmm-ink-muted)]">Toggle logs</span>
      </summary>
      {#if recentFetchLogs.length === 0}
        <p class="mt-3 text-[var(--fmm-ink-muted)]">
          No sync attempts recorded yet.
        </p>
      {:else}
        <ul class="mt-3 divide-y divide-[var(--fmm-rule)]">
          {#each recentFetchLogs as log (log.id)}
            {const logTimestamp = $derived(
              log.completedAt ?? log.startedAt ?? log.createdAt,
            )}
            <li class="py-2.5 first:pt-1 last:pb-0.5">
              <div
                class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
              >
                <div class="flex flex-wrap items-center gap-2">
                  <span
                    class="inline-flex items-center px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                    style="{fetchLogStatusStyle(log.status)} border-radius: 0;"
                  >
                    {formatFetchLogStatus(log.status)}
                  </span>
                  <time
                    datetime={new Date(logTimestamp).toISOString()}
                    class="text-[var(--fmm-ink-secondary)]"
                  >
                    {formatFetchLogTimestamp(log)}
                  </time>
                  <span class="text-[var(--fmm-ink-muted)]">
                    ({formatDiagnosticPastTime(logTimestamp)})
                  </span>
                </div>
                <span class="text-[var(--fmm-ink-muted)]">
                  {log.articlesFound} found · {log.articlesNew} new
                </span>
              </div>
              {#if log.errorMessage}
                <p class="mt-1 break-words text-[var(--fmm-error-fg)]">
                  {log.errorMessage}
                </p>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </details>
  {/if}

  {#if showRedirectBanner}
    <section
      aria-labelledby="feed-redirect-banner-heading"
      class="mb-6 rounded-none border border-amber-500/30 bg-amber-950/25 px-5 py-4 shadow-sm"
    >
      <div
        class={pageData.collidingFeed &&
        feed.poll_suspended_reason === 'duplicate_redirect'
          ? 'flex flex-col gap-4'
          : 'flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between'}
      >
        <div class="max-w-3xl space-y-1.5">
          <div class="flex items-center gap-2">
            <svg
              class="h-4 w-4 shrink-0 text-amber-400"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <h2
              id="feed-redirect-banner-heading"
              class="text-sm font-semibold text-amber-200"
            >
              {feed.poll_suspended_reason === 'auth_redirect'
                ? 'Cross-origin redirect requires confirmation'
                : 'Redirect target matches an existing subscription'}
            </h2>
          </div>

          {#if feed.poll_suspended_reason === 'auth_redirect'}
            <p class="text-xs leading-relaxed text-amber-100/85">
              Publisher permanently moved from
              <span class="font-mono text-amber-200">
                {redirectFromDisplay}
              </span>
              to
              <span class="font-mono text-amber-200">{redirectToDisplay}</span>.
              Confirm before forwarding {redirectCredentialLabel} to the new origin,
              or edit category and feed settings safely without migrating.
            </p>
            <p class="text-[11px] text-amber-300/70">
              {#if blockedCrawlCount > 0}
                Saved origin history and {blockedCrawlCount} blocked full-text {blockedCrawlCount ===
                1
                  ? 'crawl'
                  : 'crawls'} will recover automatically once confirmed.
              {:else}
                Saved origin history will be preserved for OPML deduplication
                once confirmed.
              {/if}
            </p>
          {:else}
            <p class="text-xs leading-relaxed text-amber-100/85">
              Publisher permanently moved from
              <span class="font-mono text-amber-200">
                {redirectFromDisplay}
              </span>
              to
              <span class="font-mono text-amber-200">
                {redirectBannerTargetUrl || redirectToDisplay}
              </span>, which already exists in your{#if pageData.collidingFeed}
                subscriptions (<a
                  class="font-semibold text-amber-200 underline underline-offset-2 hover:text-amber-100"
                  href="/feeds/{pageData.collidingFeed.id}"
                >
                  {pageData.collidingFeed.title}
                </a>).{:else}
                subscriptions.{/if} Remove the duplicate feed before authorizing migration,
              or edit metadata and settings safely without migrating.
            </p>
          {/if}

          {#if bannerError}
            <p class="pt-1 text-xs text-[var(--fmm-error-fg)]" role="alert">
              {bannerError}
            </p>
          {/if}
        </div>

        <div
          class={pageData.collidingFeed &&
          feed.poll_suspended_reason === 'duplicate_redirect'
            ? 'flex flex-wrap items-center gap-2'
            : 'flex shrink-0 flex-wrap items-center gap-2'}
        >
          {#if pageData.collidingFeed && feed.poll_suspended_reason === 'duplicate_redirect'}
            <button
              bind:this={bannerMergeButtonEl}
              type="button"
              class="rounded-none bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 shadow-sm transition-colors hover:bg-amber-400 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={bannerBusy || saving || merging}
              aria-busy={merging || undefined}
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(event, bannerBusy || saving || merging)
                )
                  return;
                requestBannerMerge();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  bannerBusy || saving || merging,
                )}
            >
              {merging ? 'Merging…' : 'Merge into existing feed'}
            </button>
            <a
              class="rounded-none border border-amber-500/30 bg-amber-950/60 px-3.5 py-2 text-xs font-medium text-amber-200 no-underline transition-colors hover:bg-amber-900/60"
              href="/feeds/{pageData.collidingFeed.id}"
            >
              Open duplicate feed
            </a>
          {/if}
          <button
            bind:this={authorizeRedirectBtnEl}
            type="button"
            class={pageData.collidingFeed &&
            feed.poll_suspended_reason === 'duplicate_redirect'
              ? 'rounded-none border border-amber-500/30 bg-amber-950/60 px-3.5 py-2 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-900/60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60'
              : 'rounded-none bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 shadow-sm transition-colors hover:bg-amber-400 aria-disabled:cursor-not-allowed aria-disabled:opacity-60'}
            aria-disabled={bannerBusy || saving || merging}
            aria-busy={bannerAction === 'authorize' || undefined}
            onclick={(event) => {
              if (
                guardAriaDisabledClick(event, bannerBusy || saving || merging)
              )
                return;
              void authorizeRedirectFromBanner();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, bannerBusy || saving || merging)}
          >
            {bannerAction === 'authorize'
              ? 'Authorizing…'
              : 'Authorize redirect'}
          </button>
          <button
            type="button"
            class="rounded-none border border-amber-500/30 bg-amber-950/60 px-3.5 py-2 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-900/60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            aria-disabled={bannerBusy || saving || merging}
            onclick={(event) => {
              if (
                guardAriaDisabledClick(event, bannerBusy || saving || merging)
              )
                return;
              void openUpdateCredentialsFromBanner();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, bannerBusy || saving || merging)}
          >
            Update credentials
          </button>
          <button
            bind:this={pauseRedirectBtnEl}
            type="button"
            class="rounded-none px-3 py-2 text-xs font-medium text-amber-300/80 transition-colors hover:bg-amber-950/40 hover:text-amber-200 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            aria-disabled={bannerBusy || saving || merging}
            aria-busy={bannerAction === 'pause' || undefined}
            onclick={(event) => {
              if (
                guardAriaDisabledClick(event, bannerBusy || saving || merging)
              )
                return;
              void pauseFeedFromBanner();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, bannerBusy || saving || merging)}
          >
            {bannerAction === 'pause' ? 'Pausing…' : 'Pause feed'}
          </button>
        </div>
      </div>

      {#if confirmingBannerMerge && pageData.collidingFeed}
        <FeedConfirmDialog
          bind:element={bannerConfirmDialogEl}
          idPrefix="confirm-banner-feed-merge"
          tone="warning"
          class="mt-4 mb-0"
          heading="Confirm feed merge"
          description={`Merge this feed into "${pageData.collidingFeed.title}"? All articles, bookmarks, highlights, tags, notes, and reading state will be preserved, and this redundant feed will be removed.`}
          warning={mergeCountSummary}
          confirmLabel="Confirm merge"
          busyLabel="Merging..."
          busy={merging}
          onConfirm={(triggerEl) =>
            performFeedMerge(pageData.collidingFeed!.id, 'banner', triggerEl)}
          onCancel={cancelBannerMerge}
        />
      {/if}
    </section>
  {/if}

  {#if showSuspensionBanner}
    {const isGone410 = $derived(feed.poll_suspended_reason === 'gone_410')}
    {const isCredentialsUnreadable = $derived(
      feed.poll_suspended_reason === 'credentials_unreadable' ||
        Boolean(feed.auth_password_unreadable) ||
        Boolean(feed.cookie_header_unreadable) ||
        Boolean(feed.custom_headers_unreadable),
    )}
    <section
      aria-labelledby="feed-suspension-banner-heading"
      class="mb-6 rounded-none border px-5 py-4 shadow-sm {isGone410
        ? 'border-rose-500/30 bg-rose-950/25'
        : 'border-amber-500/30 bg-amber-950/25'}"
    >
      <div
        class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between"
      >
        <div class="max-w-3xl space-y-1.5">
          <div class="flex items-center gap-2">
            <svg
              class="h-4 w-4 shrink-0 {isGone410
                ? 'text-rose-400'
                : 'text-amber-400'}"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <h2
              id="feed-suspension-banner-heading"
              class="text-sm font-semibold {isGone410
                ? 'text-rose-200'
                : 'text-amber-200'}"
            >
              {#if isGone410}
                Publisher retired this feed URL (HTTP 410 Gone)
              {:else if isCredentialsUnreadable}
                Stored credentials cannot be decrypted
              {:else}
                Polling auto-paused after repeated errors
              {/if}
            </h2>
          </div>

          {#if isGone410}
            <p class="text-xs leading-relaxed text-rose-100/85">
              Automatic polling stopped because the publisher returned HTTP 410
              Gone{#if redirectBannerTargetUrl}
                and pointed to
                <span class="font-mono text-rose-200">
                  {redirectBannerTargetUrl}
                </span>{/if}. Update the feed URL in Settings to resume
              fetching, or pause this feed to keep archived stories read-only.
            </p>
          {:else if isCredentialsUnreadable}
            <p class="text-xs leading-relaxed text-amber-100/85">
              Outbound feed polls and publisher extractions are paused because
              saved secrets could not be decrypted with the current
              <code>APP_SECRET</code>. Replace or clear the affected credentials
              in Settings, or restore the matching <code>APP_SECRET</code>.
            </p>
          {:else}
            {const attempts = $derived(
              Math.max(1, Number(feed.error_count || 0)),
            )}
            <p class="text-xs leading-relaxed text-amber-100/85">
              Automatic background polling paused after {attempts} failed {attempts ===
              1
                ? 'attempt'
                : 'attempts'}{feed.last_error ? ` (${feed.last_error})` : ''}.
              Retry now if the publisher has recovered, or review the feed URL
              and request settings.
            </p>
          {/if}

          {#if bannerError}
            <p class="pt-1 text-xs text-[var(--fmm-error-fg)]" role="alert">
              {bannerError}
            </p>
          {/if}
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-2">
          {#if isGone410}
            {#if feed.source_type !== 'web_scrape'}
              <button
                type="button"
                class="rounded-none bg-rose-500 px-3.5 py-2 text-xs font-semibold text-slate-950 shadow-sm transition-colors hover:bg-rose-400 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                aria-disabled={bannerBusy || saving || syncing}
                aria-busy={bannerAction === 'discover' || undefined}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(
                      event,
                      bannerBusy || saving || syncing,
                    )
                  ) {
                    return;
                  }
                  void discoverReplacementFeed(event.currentTarget);
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(
                    event,
                    bannerBusy || saving || syncing,
                  )}
              >
                {bannerAction === 'discover'
                  ? 'Searching…'
                  : 'Find replacement feed'}
              </button>
            {/if}
            <button
              type="button"
              class="rounded-none border border-rose-500/30 bg-rose-950/60 px-3.5 py-2 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-900/60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={bannerBusy || saving}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, bannerBusy || saving)) return;
                void openSettingsUrlFromBanner(redirectBannerTargetUrl);
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, bannerBusy || saving)}
            >
              {redirectBannerTargetUrl
                ? 'Use redirected URL'
                : 'Update feed URL'}
            </button>
          {:else if isCredentialsUnreadable}
            <button
              type="button"
              class="rounded-none bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 shadow-sm transition-colors hover:bg-amber-400 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={bannerBusy || saving}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, bannerBusy || saving)) return;
                void openUpdateCredentialsFromBanner();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, bannerBusy || saving)}
            >
              Replace credentials
            </button>
          {:else}
            <button
              type="button"
              class="rounded-none bg-amber-500 px-3.5 py-2 text-xs font-semibold text-slate-950 shadow-sm transition-colors hover:bg-amber-400 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={bannerBusy || saving || syncing}
              aria-busy={syncing || undefined}
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(event, bannerBusy || saving || syncing)
                ) {
                  return;
                }
                void handleSync(event.currentTarget);
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  bannerBusy || saving || syncing,
                )}
            >
              {syncing ? 'Retrying…' : 'Retry now'}
            </button>
            {#if feed.source_type !== 'web_scrape'}
              <button
                type="button"
                class="rounded-none border border-amber-500/30 bg-amber-950/60 px-3.5 py-2 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-900/60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                aria-disabled={bannerBusy || saving || syncing}
                aria-busy={bannerAction === 'discover' || undefined}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(
                      event,
                      bannerBusy || saving || syncing,
                    )
                  ) {
                    return;
                  }
                  void discoverReplacementFeed(event.currentTarget);
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(
                    event,
                    bannerBusy || saving || syncing,
                  )}
              >
                {bannerAction === 'discover'
                  ? 'Searching…'
                  : 'Find replacement feed'}
              </button>
            {/if}
            <button
              type="button"
              class="rounded-none border border-amber-500/30 bg-amber-950/60 px-3.5 py-2 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-900/60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={bannerBusy || saving}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, bannerBusy || saving)) return;
                void openSettingsUrlFromBanner();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, bannerBusy || saving)}
            >
              Review settings
            </button>
          {/if}
          <button
            bind:this={pauseRedirectBtnEl}
            type="button"
            class="rounded-none px-3 py-2 text-xs font-medium transition-colors aria-disabled:cursor-not-allowed aria-disabled:opacity-60 {isGone410
              ? 'text-rose-200/80 hover:bg-rose-950/40 hover:text-rose-100'
              : 'text-amber-300/80 hover:bg-amber-950/40 hover:text-amber-200'}"
            aria-disabled={bannerBusy || saving}
            aria-busy={bannerAction === 'pause' || undefined}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, bannerBusy || saving)) return;
              void pauseFeedFromBanner();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, bannerBusy || saving)}
          >
            {bannerAction === 'pause' ? 'Pausing…' : 'Pause feed'}
          </button>
        </div>
      </div>
    </section>
  {/if}

  {#if pageData.showHiddenContent}
    <div
      class="mb-6 overflow-hidden rounded-none border"
      style="border-color: color-mix(in oklch, var(--color-secondary-500) 18%, transparent); background: linear-gradient(135deg, color-mix(in oklch, var(--color-secondary-500) 14%, transparent), color-mix(in oklch, var(--color-primary-500) 8%, transparent));"
    >
      <div
        class="flex flex-col gap-4 p-4 md:flex-row md:items-center md:justify-between md:p-5"
      >
        <div class="flex min-w-0 items-start gap-3">
          <div
            class="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-none"
            style="background: color-mix(in oklch, var(--color-secondary-500) 16%, transparent); color: var(--color-secondary-300);"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            >
              <path
                d="m12 2 2.9 6.2L21 10l-6 3.8L16.7 20 12 16.7 7.3 20 8 13.8 2 10l6.1-1.8Z"
              />
            </svg>
          </div>
          <div class="min-w-0">
            <p class="text-sm font-semibold text-[var(--fmm-ink)]">
              Auto-hidden review · {totalHiddenArticles}
              {totalHiddenArticles === 1 ? 'article' : 'articles'}
            </p>
            <p
              class="mt-1 max-w-2xl text-sm"
              style="color: var(--fmm-ink-secondary);"
            >
              Showing {totalHiddenArticles} auto-hidden
              {totalHiddenArticles === 1 ? 'article' : 'articles'} from this feed.
              Use <strong>Keep &amp; boost</strong> to restore a story to your feeds
              with a strong positive signal, or archive noisy preferences below.
            </p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <a
            href={recoveryHiddenHref}
            class="btn preset-tonal inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold no-underline"
          >
            Review all in Recovery
            <span aria-hidden="true">→</span>
          </a>
          <span
            class="inline-flex items-center gap-1 px-2 py-1 font-medium"
            style="border-radius: 0; background: color-mix(in oklch, var(--color-primary-500) 12%, transparent); color: var(--fmm-accent-fg);"
          >
            Boost removes it from this view
          </span>
        </div>
      </div>
    </div>
  {/if}

  {#if showSettings}
    <div
      bind:this={settingsPanelEl}
      class="glass-card mb-12 p-6"
      aria-busy={saving || undefined}
      in:fly={{ y: -10, duration: 200 }}
    >
      {#if saveError && !showPreviewDrawer}
        <p
          id="feed-settings-error"
          class="mb-4 text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {saveError}
        </p>
      {/if}
      {#if dirtyFieldCount > 0}
        <p class="mb-4 text-xs font-medium text-amber-300">
          {dirtyFieldCount} unsaved {dirtyFieldCount === 1
            ? 'change'
            : 'changes'} — background refreshes preserve edited fields
        </p>
      {/if}
      <div class="grid grid-cols-1 gap-6 md:grid-cols-2">
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Title{@render dirtyBadge(titleDirty)}
          </span>
          <input
            class="input glass-input"
            type="text"
            bind:value={title}
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
          />
        </label>
        {#if isSelectingCandidate}
          <div class="space-y-3 md:col-span-2">
            <div
              class="flex items-start justify-between gap-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2.5 text-xs text-[var(--fmm-ink-secondary)]"
            >
              <div class="min-w-0">
                <p class="font-semibold text-[var(--fmm-ink)]">
                  {urlCandidates.length === 1
                    ? '1 feed found'
                    : `Multiple feeds found (${urlCandidates.length})`}
                </p>
                <p
                  class="mt-0.5 truncate text-[var(--fmm-ink-muted)]"
                  title={submittedDiscoveryUrl}
                >
                  Choose a stream from {submittedDiscoveryUrl}
                </p>
              </div>
              <button
                bind:this={changeCandidateUrlBtnEl}
                type="button"
                class="shrink-0 text-xs font-medium text-[var(--fmm-accent-fg)] underline underline-offset-2 hover:text-primary-200"
                aria-disabled={saving}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, saving)) return;
                  void resetCandidateSelection();
                }}
                onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
              >
                Change URL
              </button>
            </div>

            <fieldset
              bind:this={candidateFieldsetEl}
              class="space-y-2"
              aria-busy={saving || undefined}
              aria-disabled={saving ? 'true' : undefined}
            >
              <legend
                class="mb-1 block text-sm font-medium text-[var(--fmm-ink-secondary)]"
              >
                Select a feed stream
              </legend>
              {#each urlCandidates as candidate (candidate.url)}
                {const isSelected = $derived(
                  selectedCandidateUrl === candidate.url,
                )}
                {const isSubscribed = $derived(
                  Boolean(candidate.alreadySubscribed),
                )}
                <label
                  class="flex items-start gap-3 rounded-none border p-3 transition {isSubscribed
                    ? 'cursor-not-allowed border-[var(--fmm-rule)] bg-[var(--fmm-surface)] opacity-60'
                    : isSelected
                      ? 'cursor-pointer border-primary-400/60 bg-[var(--fmm-surface-active)]'
                      : 'cursor-pointer border-[var(--fmm-rule)] bg-[var(--fmm-surface)] hover:border-[var(--fmm-rule)]'}"
                >
                  <input
                    type="radio"
                    name="feed-settings-candidate"
                    value={candidate.url}
                    bind:group={selectedCandidateUrl}
                    onchange={() => {
                      if (saving) return;
                      saveError = '';
                    }}
                    class="mt-1 shrink-0 accent-primary-500"
                    disabled={isSubscribed}
                    aria-disabled={!isSubscribed && saving ? 'true' : undefined}
                    onclick={(event) => {
                      if (!isSubscribed) guardAriaDisabledClick(event, saving);
                    }}
                    onkeydown={(event) => {
                      if (!isSubscribed) {
                        guardAriaDisabledKeydown(event, saving, {
                          keys: SELECT_ACTIVATION_KEYS,
                        });
                      }
                    }}
                  />
                  <span class="min-w-0 flex-1">
                    <span class="flex flex-wrap items-center gap-2">
                      <span class="font-medium text-sm text-[var(--fmm-ink)]">
                        {candidate.title}
                      </span>
                      <span
                        class="rounded-none bg-[var(--fmm-surface-hover)] px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--fmm-ink-secondary)]"
                      >
                        {formatBadgeLabel(candidate.format ?? candidate.type)}
                      </span>
                      {#if candidate.streamLabel}
                        <span
                          class="rounded-none bg-[var(--fmm-surface-active)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-accent-fg)]"
                        >
                          {candidate.streamLabel}
                        </span>
                      {/if}
                      {#if isSubscribed}
                        <span
                          class="rounded-none bg-[var(--fmm-warning-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-warning-fg)]"
                        >
                          Subscribed
                        </span>
                      {/if}
                    </span>
                    {#if candidate.description}
                      <span
                        class="mt-1 block line-clamp-2 text-xs text-[var(--fmm-ink-secondary)]"
                      >
                        {candidate.description}
                      </span>
                    {/if}
                    <span
                      class="mt-1 block break-all text-xs text-[var(--fmm-ink-muted)]"
                    >
                      {candidate.url}
                    </span>
                    {#if candidate.redirectedFromUrl}
                      <span
                        class="mt-1 block truncate text-xs text-[var(--fmm-ink-muted)]"
                        title="Redirected from {candidate.redirectedFromUrl}"
                      >
                        Redirected from {candidate.redirectedFromUrl}
                      </span>
                    {/if}
                  </span>
                </label>
              {/each}
            </fieldset>

            {#if allCandidatesSubscribed}
              <p
                class="rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-3 py-2 text-xs text-[var(--fmm-warning-fg)]"
                role="status"
              >
                You're already subscribed to every other feed discovered at this
                URL. Choose a different URL to update this feed.
              </p>
            {/if}
          </div>
        {:else if isWebhookFeed}
          <div
            id="webhook-ingest-settings"
            class="rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] p-4 md:col-span-2"
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 class="text-sm font-semibold text-[var(--fmm-ink)]">
                  Webhook Push Ingest
                </h2>
                <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
                  Push JSON items via <code>
                    POST /api/ingest/webhook/&lt;token&gt;
                  </code>.
                  {#if feed.webhook_token_prefix}
                    Active token prefix:
                    <code class="font-mono text-[var(--fmm-ink)]">
                      {feed.webhook_token_prefix}…
                    </code>
                  {/if}
                </p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                {#if confirmingWebhookRotate}
                  <SpinnerButton
                    type="button"
                    baseClass="btn preset-filled-warning-500 min-h-8 px-3 text-xs"
                    busy={rotatingWebhookToken}
                    disabled={rotatingWebhookToken}
                    label="Confirm rotate"
                    busyLabel="Rotating…"
                    onclick={() => void rotateWebhookToken()}
                  />
                  <button
                    type="button"
                    class="btn preset-tonal min-h-8 px-3 text-xs"
                    disabled={rotatingWebhookToken}
                    onclick={() => {
                      confirmingWebhookRotate = false;
                      webhookRotateError = '';
                    }}
                  >
                    Cancel
                  </button>
                {:else}
                  <button
                    type="button"
                    id="rotate-webhook-token-btn"
                    class="btn preset-tonal min-h-8 px-3 text-xs"
                    disabled={saving || rotatingWebhookToken}
                    onclick={() => {
                      confirmingWebhookRotate = true;
                      webhookRotateError = '';
                    }}
                  >
                    Rotate ingest token
                  </button>
                {/if}
              </div>
            </div>
            {#if confirmingWebhookRotate}
              <p class="mt-2 text-xs text-[var(--fmm-warning-fg)]">
                Rotating immediately invalidates the previous webhook URL.
                Existing articles and filter rules remain intact.
              </p>
            {/if}
            {#if webhookRotateError}
              <p class="mt-2 text-xs text-[var(--fmm-error-fg)]" role="alert">
                {webhookRotateError}
              </p>
            {/if}
            {#if rotatedWebhookUrl}
              <div
                class="mt-3 space-y-2 border-t border-[var(--fmm-rule)] pt-3"
                role="status"
                aria-live="polite"
              >
                <p class="text-xs font-medium text-[var(--fmm-warning-fg)]">
                  New ingest URL (shown once — copy now):
                </p>
                <div class="flex flex-wrap items-center gap-2">
                  <label class="sr-only" for="rotated-webhook-ingest-url">
                    Rotated webhook ingest URL
                  </label>
                  <input
                    id="rotated-webhook-ingest-url"
                    type="text"
                    readonly
                    class="input glass-input min-w-0 flex-1 font-mono text-xs"
                    value={rotatedWebhookUrl}
                    onclick={(event) => event.currentTarget.select()}
                  />
                  <button
                    type="button"
                    class="btn preset-filled-primary-500 shrink-0 text-xs"
                    onclick={() => void copyRotatedWebhookUrl()}
                  >
                    {rotatedWebhookCopied ? 'Copied' : 'Copy URL'}
                  </button>
                </div>
              </div>
            {/if}
          </div>
        {:else}
          <div>
            <label class="label">
              <span class="mb-1 block text-sm font-medium">
                Feed URL{@render dirtyBadge(feedUrlDirty)}
              </span>
              <input
                bind:this={feedUrlInputEl}
                class="input glass-input"
                type="text"
                inputmode="url"
                autocapitalize="none"
                spellcheck="false"
                bind:value={feedUrl}
                oninput={() => {
                  saveError = '';
                  if (saveErrorField === 'url') {
                    saveErrorField = null;
                  }
                }}
                required
                readonly={saving}
                aria-disabled={saving ? 'true' : undefined}
                aria-invalid={saveErrorField === 'url' ? 'true' : undefined}
                aria-describedby={saveErrorField === 'url' &&
                saveError &&
                !showPreviewDrawer
                  ? 'feed-settings-error'
                  : undefined}
              />
            </label>
            <p class="mt-1 text-xs text-[var(--fmm-ink-muted)]">
              Supports websites, GitHub, YouTube, Mastodon (<code>
                @user@domain
              </code>), or <code>feed://</code> URLs.
            </p>
          </div>
        {/if}
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Category{@render dirtyBadge(categoryDirty)}
          </span>
          <input
            class="input glass-input"
            type="text"
            list="feed-detail-categories"
            autocomplete="off"
            bind:value={category}
            placeholder="e.g., Technology, News"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
          />
        </label>
        <datalist id="feed-detail-categories">
          {#each availableCategories as cat (cat)}
            <option value={cat}></option>
          {/each}
        </datalist>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Open Mode Override{@render dirtyBadge(openModeDirty)}
          </span>
          <select
            class="select glass-input"
            bind:value={openMode}
            aria-disabled={saving ? 'true' : undefined}
            onmousedown={(event) => guardAriaDisabledClick(event, saving)}
            onclick={(event) => guardAriaDisabledClick(event, saving)}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, saving, {
                keys: SELECT_ACTIVATION_KEYS,
              })}
          >
            <option value="">Use Global Default</option>
            {#each ARTICLE_OPEN_MODES as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Default Sort Override{@render dirtyBadge(defaultSortDirty)}
          </span>
          <select
            id="feed-default-sort"
            class="select glass-input"
            bind:value={defaultSort}
            onchange={() => {
              if (saveErrorField === 'default_sort') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'default_sort'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'default_sort' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-settings-error'
              : undefined}
            onmousedown={(event) => guardAriaDisabledClick(event, saving)}
            onclick={(event) => guardAriaDisabledClick(event, saving)}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, saving, {
                keys: SELECT_ACTIVATION_KEYS,
              })}
          >
            <option value="">
              Use Global Default ({globalDefaultArticleSortLabel})
            </option>
            {#each ARTICLE_SORT_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Deduplication Strategy{@render dirtyBadge(dedupStrategyDirty)}
          </span>
          <select
            class="select glass-input"
            bind:value={dedupStrategy}
            aria-disabled={saving ? 'true' : undefined}
            aria-describedby="feed-dedup-strategy-help"
            onmousedown={(event) => guardAriaDisabledClick(event, saving)}
            onclick={(event) => guardAriaDisabledClick(event, saving)}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, saving, {
                keys: SELECT_ACTIVATION_KEYS,
              })}
          >
            {#each DEDUP_STRATEGIES as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
          <span
            id="feed-dedup-strategy-help"
            class="mt-1 block text-xs opacity-70"
          >
            {selectedDedupStrategyInfo.description}
          </span>
        </label>
        {#if !isWebhookFeed}
          <label class="label">
            <span class="mb-1 block text-sm font-medium">
              Poll Interval (minutes){@render dirtyBadge(pollIntervalDirty)}
            </span>
            <input
              class="input glass-input"
              type="number"
              min="1"
              max="1440"
              bind:value={pollInterval}
              oninput={() => {
                if (saveErrorField === 'poll_interval_mins') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="Use global default"
              readonly={saving}
              aria-disabled={saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'poll_interval_mins'
                ? 'true'
                : undefined}
              aria-describedby={saveErrorField === 'poll_interval_mins' &&
              saveError &&
              !showPreviewDrawer
                ? 'feed-settings-error'
                : undefined}
            />
          </label>
        {/if}
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Auto-Mark Read Override (days){@render dirtyBadge(
              autoMarkReadDaysDirty,
            )}
          </span>
          <input
            id="feed-auto-mark-read-days"
            class="input glass-input"
            type="number"
            min="0"
            max="365"
            step="1"
            bind:value={autoMarkReadDays}
            oninput={() => {
              if (saveErrorField === 'auto_mark_read_days') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder={globalAutoMarkReadDays > 0
              ? `Use global default (${globalAutoMarkReadDays}d)`
              : 'Use global default (Off)'}
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'auto_mark_read_days'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'auto_mark_read_days' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-auto-mark-read-days-help feed-settings-error'
              : 'feed-auto-mark-read-days-help'}
          />
          <span
            id="feed-auto-mark-read-days-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            Leave blank for global default, or enter 0 for Never (1–365 days).
          </span>
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Max Unread Items{@render dirtyBadge(maxUnreadItemsDirty)}
          </span>
          <input
            id="feed-max-unread-items"
            class="input glass-input"
            type="number"
            min="0"
            max="1000"
            step="1"
            bind:value={maxUnreadItems}
            oninput={() => {
              if (saveErrorField === 'max_unread_items') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="Unlimited"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'max_unread_items'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'max_unread_items' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-max-unread-items-help feed-settings-error'
              : 'feed-max-unread-items-help'}
          />
          <span
            id="feed-max-unread-items-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            Leave blank or enter 0 for unlimited (1 to 1000 items). Older items
            over the limit are marked read when new items arrive or during daily
            cleanup. Saved, snoozed, and boosted items are kept.
          </span>
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Audio Playback Speed{@render dirtyBadge(audioPlaybackRateDirty)}
          </span>
          <select
            id="feed-audio-playback-rate"
            class="select glass-input"
            bind:value={audioPlaybackRate}
            onchange={() => {
              if (saveErrorField === 'audio_playback_rate') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'audio_playback_rate'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'audio_playback_rate' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-audio-playback-rate-help feed-settings-error'
              : 'feed-audio-playback-rate-help'}
            onmousedown={(event) => guardAriaDisabledClick(event, saving)}
            onclick={(event) => guardAriaDisabledClick(event, saving)}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, saving, {
                keys: SELECT_ACTIVATION_KEYS,
              })}
          >
            <option value="">Use global default</option>
            {#each ENCLOSURE_PLAYBACK_RATES as rate (rate)}
              <option value={String(rate)}>{rate}x</option>
            {/each}
          </select>
          <span
            id="feed-audio-playback-rate-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            Override playback speed for podcast episodes from this feed.
          </span>
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Audio Intro Skip (seconds){@render dirtyBadge(
              audioSkipIntroSecsDirty,
            )}
          </span>
          <input
            id="feed-audio-skip-intro-secs"
            class="input glass-input"
            type="number"
            min={AUDIO_SKIP_MIN_SECS}
            max={AUDIO_SKIP_MAX_SECS}
            step="1"
            bind:value={audioSkipIntroSecs}
            oninput={() => {
              if (saveErrorField === 'audio_skip_intro_secs') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="Use global default (0s)"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'audio_skip_intro_secs'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'audio_skip_intro_secs' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-audio-skip-intro-secs-help feed-settings-error'
              : 'feed-audio-skip-intro-secs-help'}
          />
          <span
            id="feed-audio-skip-intro-secs-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            Skip the opening seconds of fresh episodes (0–600s).
          </span>
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Audio Outro Skip (seconds){@render dirtyBadge(
              audioSkipOutroSecsDirty,
            )}
          </span>
          <input
            id="feed-audio-skip-outro-secs"
            class="input glass-input"
            type="number"
            min={AUDIO_SKIP_MIN_SECS}
            max={AUDIO_SKIP_MAX_SECS}
            step="1"
            bind:value={audioSkipOutroSecs}
            oninput={() => {
              if (saveErrorField === 'audio_skip_outro_secs') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="Use global default (0s)"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'audio_skip_outro_secs'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'audio_skip_outro_secs' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-audio-skip-outro-secs-help feed-settings-error'
              : 'feed-audio-skip-outro-secs-help'}
          />
          <span
            id="feed-audio-skip-outro-secs-help"
            class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
          >
            Finish episodes early before the closing outro (0–600s).
          </span>
        </label>
        <label class="flex items-center gap-3 pt-5">
          <input
            type="checkbox"
            bind:checked={enabled}
            class="checkbox"
            aria-disabled={saving ? 'true' : undefined}
            onclick={(event) => guardAriaDisabledClick(event, saving)}
            onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
          />
          <span class="text-sm">
            Feed enabled{@render dirtyBadge(enabledDirty)}
          </span>
        </label>
        <div class="flex flex-col gap-2 pt-5">
          <label class="flex items-center gap-3">
            <input
              type="checkbox"
              bind:checked={hideGlobally}
              class="checkbox"
              aria-disabled={saving ? 'true' : undefined}
              onclick={(event) => guardAriaDisabledClick(event, saving)}
              onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
            />
            <span class="text-sm">
              Hide from global stream{@render dirtyBadge(hideGloballyDirty)}
            </span>
          </label>
          <p class="text-xs" style="color: var(--fmm-ink-muted);">
            Keep polling in the background, but omit articles from unscoped
            global views, unread totals, and digests.
          </p>
        </div>
        <div class="flex flex-col gap-2 pt-5">
          <label class="flex items-center gap-3">
            <input
              type="checkbox"
              bind:checked={ignoreEntryUpdates}
              class="checkbox"
              aria-disabled={saving ? 'true' : undefined}
              onclick={(event) => guardAriaDisabledClick(event, saving)}
              onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
            />
            <span class="text-sm">
              Ignore entry updates{@render dirtyBadge(ignoreEntryUpdatesDirty)}
            </span>
          </label>
          <p class="text-xs" style="color: var(--fmm-ink-muted);">
            Keep already-ingested articles frozen on subsequent polls so
            upstream edits do not overwrite content, record revisions, or
            re-trigger AI processing. New articles and manual full-text fetches
            continue to work.
          </p>
        </div>
        <div class="flex flex-col gap-2 pt-5 md:col-span-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-sm font-medium">Snooze feed</span>
            {#if isSnoozed && snoozedUntil !== null}
              <span
                class="text-xs font-medium"
                style="color: var(--fmm-warning-fg);"
              >
                Snoozed until {formatSnoozedUntil(snoozedUntil)}
              </span>
            {/if}
          </div>
          <p class="text-xs" style="color: var(--fmm-ink-muted);">
            Temporarily hide this feed from unscoped global views, unread
            totals, and digests. It automatically resumes when the snooze
            expires.
          </p>
          <div
            bind:this={snoozeActionsEl}
            class="flex flex-wrap items-center gap-2 pt-1"
          >
            {#each FEED_SNOOZE_PRESETS as preset (preset.id)}
              <button
                type="button"
                class="btn preset-tonal min-h-7 px-3 py-1 text-xs"
                aria-label="Snooze feed for {preset.label}"
                aria-disabled={snoozeBusy || saving ? 'true' : undefined}
                aria-busy={snoozeBusy}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, snoozeBusy || saving)) {
                    return;
                  }
                  void updateFeedSnooze(
                    preset.durationMs,
                    preset.label,
                    event.currentTarget,
                  );
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, snoozeBusy || saving)}
              >
                {preset.label}
              </button>
            {/each}
            {#if isSnoozed}
              <button
                type="button"
                class="btn preset-tonal-warning border border-[var(--fmm-warning-border)] min-h-7 px-3 py-1 text-xs"
                aria-disabled={snoozeBusy || saving ? 'true' : undefined}
                aria-busy={snoozeBusy}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, snoozeBusy || saving)) {
                    return;
                  }
                  void updateFeedSnooze(null, undefined, event.currentTarget);
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, snoozeBusy || saving)}
              >
                Unsnooze now
              </button>
            {/if}
          </div>
        </div>
        {#if !isWebhookFeed}
          <div class="flex flex-col gap-2 pt-5">
            <label class="flex items-center gap-3">
              <input
                type="checkbox"
                bind:checked={useProxy}
                class="checkbox"
                disabled={!pageData.proxyAvailable}
                aria-disabled={pageData.proxyAvailable && saving
                  ? 'true'
                  : undefined}
                onclick={(event) => {
                  if (pageData.proxyAvailable) {
                    guardAriaDisabledClick(event, saving);
                  }
                }}
                onkeydown={(event) => {
                  if (pageData.proxyAvailable) {
                    guardAriaDisabledKeydown(event, saving);
                  }
                }}
              />
              <span class="text-sm">
                Fetch through proxy{@render dirtyBadge(useProxyDirty)}
              </span>
            </label>
            {#if !pageData.proxyAvailable}
              <p class="text-xs" style="color: var(--fmm-ink-muted);">
                Proxy fetching is not enabled on this server.
              </p>
            {:else if useProxy && hasConfiguredSensitiveHeaders}
              <p class="text-xs" style="color: var(--fmm-warning-fg);">
                Direct requests are used automatically while Basic Auth or
                Cookie headers are configured so credentials are not stripped by
                the proxy.
              </p>
            {/if}
          </div>
          <div class="flex flex-col gap-2 pt-5">
            <label class="flex items-center gap-3">
              <input
                type="checkbox"
                bind:checked={fetchFullText}
                class="checkbox"
                aria-disabled={saving ? 'true' : undefined}
                onclick={(event) => guardAriaDisabledClick(event, saving)}
                onkeydown={(event) => guardAriaDisabledKeydown(event, saving)}
              />
              <span class="text-sm">
                Fetch full text automatically{@render dirtyBadge(
                  fetchFullTextDirty,
                )}
              </span>
            </label>
            <p class="text-xs" style="color: var(--fmm-ink-muted);">
              Queue background publisher extraction for summary-only articles.
            </p>
          </div>
          <label class="label">
            <span class="mb-1 block text-sm font-medium">
              CSS Selector Rules (optional){@render dirtyBadge(
                cssSelectorDirty,
              )}
            </span>
            <input
              class="input glass-input font-mono text-sm"
              type="text"
              bind:value={cssSelector}
              oninput={() => {
                if (saveErrorField === 'css_selector') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="e.g., article .post-body, [itemprop=&quot;articleBody&quot;]"
              readonly={saving}
              aria-disabled={saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'css_selector'
                ? 'true'
                : undefined}
              aria-describedby={saveErrorField === 'css_selector' &&
              saveError &&
              !showPreviewDrawer
                ? 'feed-css-selector-help feed-settings-error'
                : 'feed-css-selector-help'}
            />
            <span
              id="feed-css-selector-help"
              class="mt-1 block text-xs"
              style="color: var(--fmm-ink-muted);"
            >
              Tried before Readability when extracting publisher pages. Leave
              blank to use automatic Readability extraction.
            </span>
          </label>

          {#if feed.source_type === 'web_scrape'}
            <div
              class="rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] p-4 md:col-span-2"
            >
              <div
                class="mb-4 flex flex-wrap items-start justify-between gap-2"
              >
                <div>
                  <h2 class="text-sm font-semibold text-[var(--fmm-ink)]">
                    Web Page Scrape Selectors
                  </h2>
                  <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
                    CSS selectors used to extract items from this HTML page on
                    each poll.
                  </p>
                </div>
                <SpinnerButton
                  type="button"
                  baseClass="btn preset-tonal min-h-9 px-3 text-xs"
                  busy={scrapePreviewLoading}
                  disabled={saving || scrapePreviewLoading}
                  label="Preview selectors"
                  busyLabel="Previewing..."
                  onclick={() => void previewWebScrapeSelectors()}
                />
              </div>

              <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
                <label class="label block md:col-span-2">
                  <span class="mb-1 block text-sm font-medium">
                    Item selector{@render dirtyBadge(scrapeItemSelectorDirty)}
                  </span>
                  <input
                    class="input glass-input font-mono text-sm"
                    type="text"
                    bind:value={scrapeItemSelector}
                    oninput={() => {
                      scrapePreviewError = '';
                      if (saveErrorField === 'item_selector') {
                        saveError = '';
                        saveErrorField = null;
                      }
                    }}
                    placeholder="e.g., article, .changelog-entry"
                    readonly={saving}
                    aria-disabled={saving ? 'true' : undefined}
                    aria-invalid={saveErrorField === 'item_selector'
                      ? 'true'
                      : undefined}
                  />
                </label>

                <label class="label block">
                  <span class="mb-1 block text-sm font-medium">
                    Title selector{@render dirtyBadge(scrapeTitleSelectorDirty)}
                  </span>
                  <input
                    class="input glass-input font-mono text-sm"
                    type="text"
                    bind:value={scrapeTitleSelector}
                    oninput={() => {
                      scrapePreviewError = '';
                      if (saveErrorField === 'title_selector') {
                        saveError = '';
                        saveErrorField = null;
                      }
                    }}
                    placeholder="e.g., h2, .entry-title"
                    readonly={saving}
                    aria-disabled={saving ? 'true' : undefined}
                    aria-invalid={saveErrorField === 'title_selector'
                      ? 'true'
                      : undefined}
                  />
                </label>

                <label class="label block">
                  <span class="mb-1 block text-sm font-medium">
                    Link selector{@render dirtyBadge(scrapeLinkSelectorDirty)}
                  </span>
                  <input
                    class="input glass-input font-mono text-sm"
                    type="text"
                    bind:value={scrapeLinkSelector}
                    oninput={() => {
                      scrapePreviewError = '';
                      if (saveErrorField === 'link_selector') {
                        saveError = '';
                        saveErrorField = null;
                      }
                    }}
                    placeholder="e.g., a, h2 a"
                    readonly={saving}
                    aria-disabled={saving ? 'true' : undefined}
                    aria-invalid={saveErrorField === 'link_selector'
                      ? 'true'
                      : undefined}
                  />
                </label>

                <label class="label block">
                  <span class="mb-1 block text-sm font-medium">
                    Summary selector (optional){@render dirtyBadge(
                      scrapeSummarySelectorDirty,
                    )}
                  </span>
                  <input
                    class="input glass-input font-mono text-sm"
                    type="text"
                    bind:value={scrapeSummarySelector}
                    oninput={() => {
                      scrapePreviewError = '';
                      if (saveErrorField === 'summary_selector') {
                        saveError = '';
                        saveErrorField = null;
                      }
                    }}
                    placeholder="e.g., p, .excerpt"
                    readonly={saving}
                    aria-disabled={saving ? 'true' : undefined}
                    aria-invalid={saveErrorField === 'summary_selector'
                      ? 'true'
                      : undefined}
                  />
                </label>

                <label class="label block">
                  <span class="mb-1 block text-sm font-medium">
                    Date selector (optional){@render dirtyBadge(
                      scrapeDateSelectorDirty,
                    )}
                  </span>
                  <input
                    class="input glass-input font-mono text-sm"
                    type="text"
                    bind:value={scrapeDateSelector}
                    oninput={() => {
                      scrapePreviewError = '';
                      if (saveErrorField === 'date_selector') {
                        saveError = '';
                        saveErrorField = null;
                      }
                    }}
                    placeholder="e.g., time, .date"
                    readonly={saving}
                    aria-disabled={saving ? 'true' : undefined}
                    aria-invalid={saveErrorField === 'date_selector'
                      ? 'true'
                      : undefined}
                  />
                </label>
              </div>

              {#if scrapePreviewError}
                <p
                  role="alert"
                  class="mt-3 rounded-none border border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] px-3 py-2 text-xs text-[var(--fmm-error-fg)]"
                >
                  {scrapePreviewError}
                </p>
              {/if}

              {#if scrapePreviewCandidate}
                <div
                  class="mt-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-3 text-xs"
                >
                  <p class="font-medium text-[var(--fmm-accent-fg)]">
                    Preview: {scrapePreviewCandidate.totalItems} item{scrapePreviewCandidate.totalItems ===
                    1
                      ? ''
                      : 's'} extracted{#if scrapePreviewCandidate.matchedCount !== undefined}
                      ({scrapePreviewCandidate.matchedCount} matched){/if}
                  </p>
                  {#if scrapePreviewCandidate.sampleItems.length > 0}
                    <ul class="mt-2 space-y-1">
                      {#each scrapePreviewCandidate.sampleItems as sampleItem, sampleIdx (`${sampleItem.url}-${sampleIdx}`)}
                        <li class="flex items-baseline justify-between gap-2">
                          <a
                            href={sampleItem.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            class="min-w-0 flex-1 truncate text-[var(--fmm-ink)] hover:text-primary-300 hover:underline"
                            title={sampleItem.title}
                          >
                            {sampleItem.title}
                          </a>
                          {#if sampleItem.publishedAt !== null}
                            <span
                              class="shrink-0 text-[11px] text-[var(--fmm-ink-muted)]"
                            >
                              {formatPreviewPostDate(sampleItem.publishedAt)}
                            </span>
                          {/if}
                        </li>
                      {/each}
                    </ul>
                  {/if}
                </div>
              {/if}
            </div>
          {/if}

          <div
            class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-4 md:col-span-2"
          >
            <div class="mb-4">
              <h2 class="text-sm font-semibold text-[var(--fmm-ink)]">
                Authentication &amp; Request Headers
              </h2>
              <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
                Passwords and cookies are encrypted at rest and omitted from
                OPML exports. Leave secret fields blank to keep saved values.
              </p>
            </div>

            <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
              <label class="label block">
                <span class="mb-1 block text-sm font-medium">
                  HTTP Basic Auth Username{@render dirtyBadge(
                    authUsernameDirty,
                  )}
                </span>
                <input
                  class="input glass-input"
                  type="text"
                  maxlength={256}
                  autocomplete="off"
                  bind:value={authUsername}
                  oninput={() => {
                    clearConnectionTestResult();
                    if (saveErrorField === 'auth_username') {
                      saveError = '';
                      saveErrorField = null;
                    }
                  }}
                  placeholder="Optional username"
                  readonly={saving}
                  aria-disabled={saving ? 'true' : undefined}
                  aria-invalid={saveErrorField === 'auth_username'
                    ? 'true'
                    : undefined}
                  aria-describedby={saveErrorField === 'auth_username' &&
                  saveError &&
                  !showPreviewDrawer
                    ? 'feed-settings-error'
                    : undefined}
                />
              </label>

              <div class="label block">
                <div
                  class="mb-1 flex flex-wrap items-center justify-between gap-2"
                >
                  <label
                    for="feed-settings-auth-password"
                    class="text-sm font-medium"
                  >
                    HTTP Basic Auth Password{@render dirtyBadge(
                      authPasswordDirty,
                    )}
                  </label>
                  {#if feed.has_auth_password || feed.auth_password_unreadable}
                    <div class="flex items-center gap-2">
                      <span
                        class="rounded-none px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
                        style={clearAuthPassword ||
                        feed.auth_password_unreadable
                          ? 'background: color-mix(in oklch, var(--color-warning-500) 15%, transparent); color: var(--fmm-warning-fg);'
                          : 'background: color-mix(in oklch, var(--color-success-500) 15%, transparent); color: var(--fmm-success-fg);'}
                      >
                        {clearAuthPassword
                          ? 'Will clear on save'
                          : feed.auth_password_unreadable
                            ? 'Password unreadable'
                            : 'Saved ••••••••'}
                      </span>
                      <ToggleButton
                        class="rounded-none border px-2 py-0.5 text-xs font-medium transition"
                        pressedClass="border-warning-400/45 bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]"
                        unpressedClass="border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)] hover:border-error-400/55 hover:bg-error-500/18 hover:text-error-200"
                        pressed={clearAuthPassword}
                        label="Clear password"
                        disabled={saving}
                        contextKey={feed.id}
                        title={clearAuthPassword
                          ? feed.auth_password_unreadable
                            ? 'Undo clear password'
                            : 'Keep saved password'
                          : 'Clear saved password on save'}
                        onclick={() => {
                          clearConnectionTestResult();
                          clearAuthPassword = !clearAuthPassword;
                          if (clearAuthPassword) {
                            authPassword = '';
                          }
                        }}
                      />
                    </div>
                  {/if}
                </div>
                <input
                  id="feed-settings-auth-password"
                  class="input glass-input"
                  type="password"
                  maxlength={512}
                  autocomplete="new-password"
                  bind:value={authPassword}
                  oninput={() => {
                    clearConnectionTestResult();
                    if (authPassword.length > 0) clearAuthPassword = false;
                    if (saveErrorField === 'auth_password') {
                      saveError = '';
                      saveErrorField = null;
                    }
                  }}
                  placeholder={clearAuthPassword
                    ? 'Password will be removed on save'
                    : feed.auth_password_unreadable
                      ? 'Enter a new password to replace unreadable password'
                      : feed.has_auth_password
                        ? 'Leave blank to keep saved password'
                        : 'Optional password'}
                  readonly={saving}
                  aria-disabled={saving ? 'true' : undefined}
                  aria-invalid={saveErrorField === 'auth_password'
                    ? 'true'
                    : undefined}
                  aria-describedby={saveErrorField === 'auth_password' &&
                  saveError &&
                  !showPreviewDrawer
                    ? 'feed-settings-error'
                    : undefined}
                />
              </div>

              <div class="label block">
                <div
                  class="mb-1 flex flex-wrap items-center justify-between gap-2"
                >
                  <label
                    for="feed-settings-cookie-header"
                    class="text-sm font-medium"
                  >
                    Cookie Header{@render dirtyBadge(cookieHeaderDirty)}
                  </label>
                  {#if feed.has_cookie_header || feed.cookie_header_unreadable}
                    <div class="flex items-center gap-2">
                      <span
                        class="rounded-none px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
                        style={clearCookieHeader ||
                        feed.cookie_header_unreadable
                          ? 'background: color-mix(in oklch, var(--color-warning-500) 15%, transparent); color: var(--fmm-warning-fg);'
                          : 'background: color-mix(in oklch, var(--color-success-500) 15%, transparent); color: var(--fmm-success-fg);'}
                      >
                        {clearCookieHeader
                          ? 'Will clear on save'
                          : feed.cookie_header_unreadable
                            ? 'Cookie unreadable'
                            : 'Saved ••••••••'}
                      </span>
                      <ToggleButton
                        class="rounded-none border px-2 py-0.5 text-xs font-medium transition"
                        pressedClass="border-warning-400/45 bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]"
                        unpressedClass="border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)] hover:border-error-400/55 hover:bg-error-500/18 hover:text-error-200"
                        pressed={clearCookieHeader}
                        label="Clear cookie"
                        disabled={saving}
                        contextKey={feed.id}
                        title={clearCookieHeader
                          ? feed.cookie_header_unreadable
                            ? 'Undo clear cookie'
                            : 'Keep saved cookie'
                          : 'Clear saved cookie on save'}
                        onclick={() => {
                          clearConnectionTestResult();
                          clearCookieHeader = !clearCookieHeader;
                          if (clearCookieHeader) {
                            cookieHeader = '';
                          }
                        }}
                      />
                    </div>
                  {/if}
                </div>
                <input
                  id="feed-settings-cookie-header"
                  class="input glass-input"
                  type="password"
                  maxlength={4096}
                  autocomplete="off"
                  bind:value={cookieHeader}
                  oninput={() => {
                    clearConnectionTestResult();
                    if (cookieHeader.length > 0) clearCookieHeader = false;
                    if (saveErrorField === 'cookie_header') {
                      saveError = '';
                      saveErrorField = null;
                    }
                  }}
                  placeholder={clearCookieHeader
                    ? 'Cookie will be removed on save'
                    : feed.cookie_header_unreadable
                      ? 'Enter a new cookie to replace unreadable cookie'
                      : feed.has_cookie_header
                        ? 'Leave blank to keep saved cookie'
                        : 'e.g., session=...; tier=subscriber'}
                  readonly={saving}
                  aria-disabled={saving ? 'true' : undefined}
                  aria-invalid={saveErrorField === 'cookie_header'
                    ? 'true'
                    : undefined}
                  aria-describedby={saveErrorField === 'cookie_header' &&
                  saveError &&
                  !showPreviewDrawer
                    ? 'feed-settings-error'
                    : undefined}
                />
              </div>

              <div class="label block">
                <div
                  class="mb-1 flex flex-wrap items-center justify-between gap-2"
                >
                  <label
                    for="feed-settings-custom-headers"
                    class="text-sm font-medium"
                  >
                    Custom HTTP Headers{@render dirtyBadge(customHeadersDirty)}
                  </label>
                  {#if feed.has_custom_headers || feed.custom_headers_unreadable}
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        class="rounded-none px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
                        style={clearCustomHeaders ||
                        feed.custom_headers_unreadable
                          ? 'background: color-mix(in oklch, var(--color-warning-500) 15%, transparent); color: var(--fmm-warning-fg);'
                          : 'background: color-mix(in oklch, var(--color-success-500) 15%, transparent); color: var(--fmm-success-fg);'}
                      >
                        {clearCustomHeaders
                          ? 'Will clear on save'
                          : feed.custom_headers_unreadable
                            ? 'Headers unreadable'
                            : feed.custom_header_names &&
                                feed.custom_header_names.length > 0
                              ? `Saved (${feed.custom_header_names.length}): ${feed.custom_header_names.join(', ')}`
                              : 'Saved ••••••••'}
                      </span>
                      <ToggleButton
                        class="rounded-none border px-2 py-0.5 text-xs font-medium transition"
                        pressedClass="border-warning-400/45 bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]"
                        unpressedClass="border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)] hover:border-error-400/55 hover:bg-error-500/18 hover:text-error-200"
                        pressed={clearCustomHeaders}
                        label="Clear headers"
                        disabled={saving}
                        contextKey={feed.id}
                        title={clearCustomHeaders
                          ? feed.custom_headers_unreadable
                            ? 'Undo clear headers'
                            : 'Keep saved headers'
                          : 'Clear saved custom headers on save'}
                        onclick={() => {
                          clearConnectionTestResult();
                          clearCustomHeaders = !clearCustomHeaders;
                          if (clearCustomHeaders) {
                            customHeaders = '';
                          }
                        }}
                      />
                    </div>
                  {/if}
                </div>
                <textarea
                  id="feed-settings-custom-headers"
                  class="textarea glass-input w-full font-mono text-xs"
                  rows={3}
                  maxlength={8192}
                  autocomplete="off"
                  spellcheck={false}
                  bind:value={customHeaders}
                  oninput={() => {
                    clearConnectionTestResult();
                    if (customHeaders.length > 0) clearCustomHeaders = false;
                    if (saveErrorField === 'custom_headers') {
                      saveError = '';
                      saveErrorField = null;
                    }
                  }}
                  placeholder={clearCustomHeaders
                    ? 'Custom headers will be removed on save'
                    : feed.custom_headers_unreadable
                      ? 'Enter new headers to replace unreadable headers'
                      : feed.has_custom_headers
                        ? 'Leave blank to keep saved headers, or enter new Name: Value lines to replace all'
                        : 'Authorization: Bearer ...\nX-API-Key: ...'}
                  readonly={saving}
                  aria-disabled={saving ? 'true' : undefined}
                  aria-invalid={saveErrorField === 'custom_headers'
                    ? 'true'
                    : undefined}
                  aria-describedby={saveErrorField === 'custom_headers' &&
                  saveError &&
                  !showPreviewDrawer
                    ? 'feed-settings-error'
                    : undefined}></textarea>
                <span
                  class="mt-1 block text-[11px] text-[var(--fmm-ink-muted)]"
                >
                  One <code>Name: Value</code> per line. Encrypted at rest, never
                  exported in OPML, and sent only to this feed's origin.
                </span>
              </div>

              <label class="label block">
                <span class="mb-1 block text-sm font-medium">
                  Custom User-Agent{@render dirtyBadge(userAgentDirty)}
                </span>
                <input
                  class="input glass-input"
                  type="text"
                  maxlength={512}
                  autocomplete="off"
                  bind:value={userAgent}
                  oninput={() => {
                    clearConnectionTestResult();
                    if (saveErrorField === 'user_agent') {
                      saveError = '';
                      saveErrorField = null;
                    }
                  }}
                  placeholder="Use default Feed Me Maybe User-Agent"
                  readonly={saving}
                  aria-disabled={saving ? 'true' : undefined}
                  aria-invalid={saveErrorField === 'user_agent'
                    ? 'true'
                    : undefined}
                  aria-describedby={saveErrorField === 'user_agent' &&
                  saveError &&
                  !showPreviewDrawer
                    ? 'feed-settings-error'
                    : undefined}
                />
              </label>
            </div>

            <div class="mt-4 flex flex-wrap items-center gap-3">
              <button
                bind:this={testConnectionButtonEl}
                id="feed-test-connection-btn"
                type="button"
                class="btn preset-filled-surface-200-800 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                aria-disabled={testingConnection || saving}
                aria-busy={testingConnection}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(event, testingConnection || saving)
                  ) {
                    return;
                  }
                  void testConnection();
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, testingConnection || saving)}
              >
                {testingConnection ? 'Testing…' : 'Test connection'}
              </button>
              {#if connectionTestResult}
                {#if connectionTestResult.ok}
                  <div
                    id="feed-connection-test-status"
                    role="status"
                    class="flex min-w-0 flex-1 items-center gap-2 rounded-none border px-3 py-1.5 text-xs"
                    style="border-color: color-mix(in oklch, var(--color-success-500) 35%, transparent); background: color-mix(in oklch, var(--color-success-500) 12%, transparent); color: var(--fmm-success-fg);"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.2"
                      class="shrink-0"
                      aria-hidden="true"
                    >
                      <path
                        d="M20 6 9 17l-5-5"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                    <span class="truncate">
                      Connection verified: HTTP {connectionTestResult.httpStatus}
                      {connectionTestResult.httpStatus === 200 ? ' OK' : ''} · {formatConnectionTestFormatLabel(
                        connectionTestResult.format,
                      )} · {connectionTestResult.itemCount} recent {connectionTestResult.itemCount ===
                      1
                        ? 'article'
                        : 'articles'} ({formatConnectionTestTransportNote(
                        connectionTestResult,
                      )})
                    </span>
                  </div>
                {:else}
                  <div
                    id="feed-connection-test-status"
                    role="alert"
                    class="flex min-w-0 flex-1 items-center gap-2 rounded-none border px-3 py-1.5 text-xs"
                    style="border-color: color-mix(in oklch, var(--color-error-500) 35%, transparent); background: color-mix(in oklch, var(--color-error-500) 12%, transparent); color: var(--fmm-error-fg);"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      class="shrink-0"
                      aria-hidden="true"
                    >
                      <circle cx="12" cy="12" r="10" />
                      <line x1="12" y1="8" x2="12" y2="12" />
                      <line x1="12" y1="16" x2="12.01" y2="16" />
                    </svg>
                    <span class="truncate">
                      Connection failed{connectionTestResult.httpStatus !== null
                        ? ` (HTTP ${connectionTestResult.httpStatus})`
                        : ''}: {connectionTestResult.error}
                    </span>
                  </div>
                {/if}
              {/if}
            </div>
          </div>
          <label class="label">
            <span class="mb-1 block text-sm font-medium">
              Remove Elements Selector (optional){@render dirtyBadge(
                removeSelectorDirty,
              )}
            </span>
            <input
              class="input glass-input font-mono text-sm"
              type="text"
              bind:value={removeSelector}
              oninput={() => {
                if (saveErrorField === 'remove_selector') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="e.g., .ads, #sidebar, .newsletter-signup"
              readonly={saving}
              aria-disabled={saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'remove_selector'
                ? 'true'
                : undefined}
              aria-describedby={saveErrorField === 'remove_selector' &&
              saveError &&
              !showPreviewDrawer
                ? 'feed-remove-selector-help feed-settings-error'
                : 'feed-remove-selector-help'}
            />
            <span
              id="feed-remove-selector-help"
              class="mt-1 block text-xs"
              style="color: var(--fmm-ink-muted);"
            >
              Strips matching nodes before HTML sanitization in both selector
              and Readability modes.
            </span>
          </label>
          <label class="label">
            <span class="mb-1 block text-sm font-medium">
              URL Rewrite Rule (optional){@render dirtyBadge(
                urlRewriteRulesDirty,
              )}
            </span>
            <input
              class="input glass-input font-mono text-sm"
              type="text"
              bind:value={urlRewriteRules}
              oninput={() => {
                if (saveErrorField === 'url_rewrite_rules') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="rewrite(&quot;^https://www\\.npr\\.org/(.+)$&quot;|&quot;https://text.npr.org/$1&quot;)"
              readonly={saving}
              aria-disabled={saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'url_rewrite_rules' ||
              Boolean(urlRewriteRulesInlineError)
                ? 'true'
                : undefined}
              aria-describedby={urlRewriteRulesInlineError
                ? 'feed-url-rewrite-rules-inline-error feed-url-rewrite-rules-help'
                : saveErrorField === 'url_rewrite_rules' &&
                    saveError &&
                    !showPreviewDrawer
                  ? 'feed-url-rewrite-rules-help feed-settings-error'
                  : 'feed-url-rewrite-rules-help'}
            />
            {#if urlRewriteRulesInlineError}
              <span
                id="feed-url-rewrite-rules-inline-error"
                role="alert"
                class="mt-1 block text-xs text-error-500"
              >
                {urlRewriteRulesInlineError}
              </span>
            {/if}
            <span
              id="feed-url-rewrite-rules-help"
              class="mt-1 block text-xs"
              style="color: var(--fmm-ink-muted);"
            >
              Miniflux syntax: <code>rewrite("pattern"|"replacement")</code>.
              Rewrites the fetched URL during full-text crawling and preview
              without changing stored article links.
            </span>
          </label>
          <div
            class="flex flex-col gap-3 rounded-none border p-4 md:col-span-2 md:flex-row md:items-end md:justify-between"
            style="border-color: var(--fmm-rule); background: var(--fmm-surface);"
          >
            <div class="min-w-0 flex-1">
              <label class="label block">
                <span
                  class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                >
                  Sample article for selector preview
                </span>
                {#if previewSampleArticles.length > 0}
                  <select
                    class="select glass-input text-sm"
                    bind:value={selectedPreviewArticleId}
                    aria-disabled={saving ? 'true' : undefined}
                    onmousedown={(event) =>
                      guardAriaDisabledClick(event, saving)}
                    onclick={(event) => guardAriaDisabledClick(event, saving)}
                    onkeydown={(event) =>
                      guardAriaDisabledKeydown(event, saving, {
                        keys: SELECT_ACTIVATION_KEYS,
                      })}
                  >
                    {#each previewSampleArticles as sample (sample.id)}
                      <option value={sample.id}>
                        {sample.title || sample.url}
                      </option>
                    {/each}
                  </select>
                {:else}
                  <p class="text-xs text-[var(--fmm-warning-fg)]">
                    No stored articles available yet. Refresh this feed to fetch
                    at least one article before previewing selectors.
                  </p>
                {/if}
              </label>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                bind:this={previewTriggerEl}
                type="button"
                class="btn preset-filled-surface-200-800 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                aria-disabled={previewTriggerDisabled}
                aria-busy={previewLoading && !showPreviewDrawer}
                aria-haspopup="dialog"
                aria-expanded={showPreviewDrawer}
                title={!hasPreviewSamples
                  ? 'Refresh this feed to fetch at least one stored article before previewing selectors.'
                  : undefined}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, previewTriggerDisabled)) {
                    return;
                  }
                  openPreviewDrawer();
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, previewTriggerDisabled)}
              >
                {previewLoading && !showPreviewDrawer
                  ? 'Previewing…'
                  : 'Preview Selectors'}
              </button>
              <button
                bind:this={reloadButtonEl}
                type="button"
                class="btn preset-tonal"
                aria-disabled={reloadingArticles || saving || !enabled}
                aria-busy={reloadingArticles}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(
                      event,
                      reloadingArticles || saving || !enabled,
                    )
                  ) {
                    return;
                  }
                  void reloadUnreadArticles();
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(
                    event,
                    reloadingArticles || saving || !enabled,
                  )}
              >
                {reloadingArticles ? 'Queueing…' : 'Reload Unread Articles'}
              </button>
            </div>
          </div>
        {/if}
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Block rules (optional){@render dirtyBadge(blockRulesDirty)}
          </span>
          <textarea
            id="feed-block-rules"
            class="textarea glass-input font-mono text-sm"
            rows="3"
            bind:value={blockRules}
            oninput={() => {
              if (saveErrorField === 'block_rules') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="Sponsored&#10;title:Podcast&#10;author:Bot"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'block_rules' ? 'true' : undefined}
            aria-describedby={saveErrorField === 'block_rules' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-block-rules-help feed-settings-error'
              : 'feed-block-rules-help'}></textarea>
          <span
            id="feed-block-rules-help"
            class="mt-1 block text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            One case-insensitive rule per line. Matching new items are hidden on
            ingest (overrides keep rules). Optional prefixes: <code>
              title:
            </code>,
            <code>author:</code>, <code>url:</code>, <code>tag:</code>.
          </span>
          {#if feedFilterRuleStats}
            <FilterRuleStatsSummary
              entries={feedFilterRuleStats.block}
              windowDays={feedFilterRuleStats.windowDays}
              categoryLabel="Block rules 30-day activity"
            />
          {/if}
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Keep rules (optional){@render dirtyBadge(keepRulesDirty)}
          </span>
          <textarea
            id="feed-keep-rules"
            class="textarea glass-input font-mono text-sm"
            rows="3"
            bind:value={keepRules}
            oninput={() => {
              if (saveErrorField === 'keep_rules') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="SQLite&#10;Svelte&#10;tag:release"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'keep_rules' ? 'true' : undefined}
            aria-describedby={saveErrorField === 'keep_rules' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-keep-rules-help feed-settings-error'
              : 'feed-keep-rules-help'}></textarea>
          <span
            id="feed-keep-rules-help"
            class="mt-1 block text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            One case-insensitive rule per line. When set, new items must match
            at least one rule to stay visible.
          </span>
          {#if feedFilterRuleStats}
            <FilterRuleStatsSummary
              entries={feedFilterRuleStats.keep}
              windowDays={feedFilterRuleStats.windowDays}
              categoryLabel="Keep rules 30-day activity"
            />
          {/if}
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Mark-read rules (optional){@render dirtyBadge(markReadRulesDirty)}
          </span>
          <textarea
            id="feed-mark-read-rules"
            class="textarea glass-input font-mono text-sm"
            rows="3"
            bind:value={markReadRules}
            oninput={() => {
              if (saveErrorField === 'mark_read_rules') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="title:patch notes&#10;tag:changelog"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'mark_read_rules'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'mark_read_rules' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-mark-read-rules-help feed-settings-error'
              : 'feed-mark-read-rules-help'}></textarea>
          <span
            id="feed-mark-read-rules-help"
            class="mt-1 block text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            One case-insensitive rule per line. Matching visible new items are
            marked read on ingest while remaining searchable. Optional prefixes:
            <code>title:</code>, <code>author:</code>, <code>url:</code>,
            <code>tag:</code>.
          </span>
          {#if feedFilterRuleStats}
            <FilterRuleStatsSummary
              entries={feedFilterRuleStats.markRead}
              windowDays={feedFilterRuleStats.windowDays}
              categoryLabel="Mark-read rules 30-day activity"
            />
          {/if}
        </label>
        <label class="label">
          <span class="mb-1 block text-sm font-medium">
            Auto-save rules (optional){@render dirtyBadge(autoSaveRulesDirty)}
          </span>
          <textarea
            id="feed-auto-save-rules"
            class="textarea glass-input font-mono text-sm"
            rows="3"
            bind:value={autoSaveRules}
            oninput={() => {
              if (saveErrorField === 'auto_save_rules') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="tag:security&#10;author:Jane Doe"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'auto_save_rules'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'auto_save_rules' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-auto-save-rules-help feed-settings-error'
              : 'feed-auto-save-rules-help'}></textarea>
          <span
            id="feed-auto-save-rules-help"
            class="mt-1 block text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            One case-insensitive rule per line. Matching visible new items are
            saved automatically on ingest and stay unread (overrides mark-read
            rules). Optional prefixes: <code>title:</code>,
            <code>author:</code>, <code>url:</code>, <code>tag:</code>.
          </span>
          {#if feedFilterRuleStats}
            <FilterRuleStatsSummary
              entries={feedFilterRuleStats.autoSave}
              windowDays={feedFilterRuleStats.windowDays}
              categoryLabel="Auto-save rules 30-day activity"
            />
          {/if}
        </label>
        <label class="label md:col-span-2">
          <span class="mb-1 block text-sm font-medium">
            Auto-tag rules (optional){@render dirtyBadge(autoTagRulesDirty)}
          </span>
          <textarea
            id="feed-auto-tag-rules"
            class="textarea glass-input font-mono text-sm"
            rows="3"
            bind:value={autoTagRules}
            oninput={() => {
              if (saveErrorField === 'auto_tag_rules') {
                saveError = '';
                saveErrorField = null;
              }
            }}
            placeholder="security <= tag:cve&#10;must-read <= author:Jane Doe"
            readonly={saving}
            aria-disabled={saving ? 'true' : undefined}
            aria-invalid={saveErrorField === 'auto_tag_rules'
              ? 'true'
              : undefined}
            aria-describedby={saveErrorField === 'auto_tag_rules' &&
            saveError &&
            !showPreviewDrawer
              ? 'feed-auto-tag-rules-help feed-settings-error'
              : 'feed-auto-tag-rules-help'}></textarea>
          <span
            id="feed-auto-tag-rules-help"
            class="mt-1 block text-xs"
            style="color: var(--fmm-ink-muted);"
          >
            One rule per line using <code>tag &lt;= pattern</code>. Matching
            visible new items receive the custom tag on ingest alongside any
            auto-save or mark-read action. Optional prefixes:
            <code>title:</code>, <code>author:</code>, <code>url:</code>,
            <code>tag:</code>.
          </span>
          {#if feedFilterRuleStats}
            <FilterRuleStatsSummary
              entries={feedFilterRuleStats.autoTag}
              windowDays={feedFilterRuleStats.windowDays}
              categoryLabel="Auto-tag rules 30-day activity"
            />
          {/if}
        </label>
        <div class="md:col-span-2">
          <div class="flex flex-wrap items-center gap-2">
            <button
              bind:this={filterPreviewTriggerEl}
              id="feed-test-filter-rules-trigger"
              type="button"
              class="btn preset-filled-surface-200-800 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              aria-disabled={filterPreviewLoading || saving}
              aria-busy={filterPreviewLoading}
              aria-expanded={filterPreviewOpen}
              aria-controls="feed-filter-rules-preview-panel"
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(event, filterPreviewLoading || saving)
                ) {
                  return;
                }
                void runFilterRulesPreview(event.currentTarget);
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, filterPreviewLoading || saving)}
            >
              {filterPreviewLoading ? 'Testing…' : 'Test rules'}
            </button>
          </div>
          <FilterRulePreviewPanel
            id="feed-filter-rules-preview-panel"
            open={filterPreviewOpen}
            loading={filterPreviewLoading}
            error={filterPreviewError}
            result={filterPreviewResult}
            stale={filterPreviewStale}
            emptyMessage="This feed has no recent stored articles yet. Refresh this feed to test rules against stored items."
            applyScopeLabel="this feed"
            hasUnsavedChanges={filterRulesDirty}
            applying={filterApplyLoading}
            applyError={filterApplyError}
            applyResult={filterApplyResult}
            undoing={filterUndoLoading}
            undoError={filterUndoError}
            undoResult={filterUndoResult}
            onApply={applyFeedFilterRulesRetroactively}
            onUndo={undoFeedFilterRulesApply}
            onClose={() => {
              filterPreviewOpen = false;
              filterPreviewTriggerEl?.focus();
            }}
          />
        </div>
        {#if validatedBlogrollUrl}
          <div
            class="flex flex-col gap-3 rounded-none border p-4 md:col-span-2 md:flex-row md:items-center md:justify-between"
            style="border-color: var(--fmm-rule); background: var(--fmm-surface);"
          >
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <p class="text-sm font-medium text-[var(--fmm-ink)]">
                  Blogroll
                </p>
                {#if isBlogrollFollowed}
                  <span
                    class="rounded-none border border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fmm-success-fg)]"
                  >
                    Following
                  </span>
                {/if}
              </div>
              <p
                class="mt-0.5 truncate text-xs text-[var(--fmm-ink-muted)]"
                title={validatedBlogrollUrl}
              >
                {validatedBlogrollUrl}
              </p>
              {#if blogrollFollowNotice}
                <p
                  class="mt-1 text-xs text-[var(--fmm-success-fg)]"
                  role="status"
                >
                  {blogrollFollowNotice}
                </p>
              {/if}
              {#if blogrollFollowError}
                <p class="mt-1 text-xs text-[var(--fmm-error-fg)]" role="alert">
                  {blogrollFollowError}
                </p>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-2 shrink-0">
              <button
                bind:this={viewBlogrollButtonEl}
                type="button"
                class="btn preset-tonal shrink-0"
                aria-disabled={importingBlogroll ||
                  blogrollOpmlPreviewBusy ||
                  followingBlogroll}
                aria-busy={importingBlogroll}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(
                      event,
                      importingBlogroll ||
                        blogrollOpmlPreviewBusy ||
                        followingBlogroll,
                    )
                  ) {
                    return;
                  }
                  void blogrollOpmlImport.previewRemoteUrl(
                    validatedBlogrollUrl,
                    {
                      trigger: () => event.currentTarget,
                    },
                  );
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(
                    event,
                    importingBlogroll ||
                      blogrollOpmlPreviewBusy ||
                      followingBlogroll,
                  )}
              >
                {importingBlogroll ? 'Loading blogroll…' : 'View blogroll'}
              </button>
              <button
                type="button"
                class="btn {isBlogrollFollowed
                  ? 'preset-tonal'
                  : 'preset-filled-primary-500'} shrink-0"
                aria-disabled={followingBlogroll ||
                  importingBlogroll ||
                  blogrollOpmlPreviewBusy}
                aria-busy={followingBlogroll}
                onclick={(event) => {
                  if (
                    guardAriaDisabledClick(
                      event,
                      followingBlogroll ||
                        importingBlogroll ||
                        blogrollOpmlPreviewBusy,
                    )
                  ) {
                    return;
                  }
                  void handleFollowBlogroll();
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(
                    event,
                    followingBlogroll ||
                      importingBlogroll ||
                      blogrollOpmlPreviewBusy,
                  )}
              >
                {followingBlogroll
                  ? 'Following…'
                  : isBlogrollFollowed
                    ? 'Sync blogroll'
                    : 'Follow blogroll'}
              </button>
            </div>
          </div>
        {/if}
      </div>
      <div class="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-4">
          <button
            bind:this={saveButtonEl}
            class="btn preset-filled-primary-500"
            aria-disabled={saveInactive}
            aria-busy={saving}
            aria-describedby={saveError && !showPreviewDrawer
              ? 'feed-settings-error'
              : saveSuccess
                ? 'feed-settings-saved'
                : undefined}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, saveInactive)) return;
              void saveSettings();
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, saveInactive)}
            type="button"
          >
            {saving
              ? 'Saving...'
              : isSelectingCandidate
                ? 'Confirm & Save Changes'
                : 'Save Changes'}
          </button>
          {#if saveSuccess}
            <span
              id="feed-settings-saved"
              class="text-sm text-[var(--fmm-success-fg)]"
              role="status"
              in:fade
            >
              Settings saved!
            </span>
          {/if}
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <button
            bind:this={mergeButtonEl}
            type="button"
            class="btn action-btn"
            aria-disabled={merging ||
              clearing ||
              deleting ||
              mergeTargetOptions.length === 0}
            aria-busy={merging}
            onclick={(event) => {
              if (
                guardAriaDisabledClick(
                  event,
                  merging ||
                    clearing ||
                    deleting ||
                    mergeTargetOptions.length === 0,
                )
              )
                return;
              requestMergeFeed();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(
                event,
                merging ||
                  clearing ||
                  deleting ||
                  mergeTargetOptions.length === 0,
              )}
          >
            {merging ? 'Merging...' : 'Merge Feed'}
          </button>
          <button
            bind:this={clearButtonEl}
            type="button"
            class="btn action-btn"
            style="border-color: color-mix(in oklch, var(--color-warning-500) 20%, transparent); background: color-mix(in oklch, var(--color-warning-500) 10%, transparent); color: var(--fmm-warning-fg);"
            aria-disabled={clearing || deleting || merging}
            aria-busy={clearing}
            onclick={(event) => {
              if (
                guardAriaDisabledClick(event, clearing || deleting || merging)
              )
                return;
              requestClearFeedItems();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, clearing || deleting || merging)}
          >
            {clearing ? 'Clearing...' : 'Clear Items'}
          </button>
          <button
            bind:this={deleteButtonEl}
            type="button"
            class="btn preset-tonal-error"
            aria-disabled={deleting || clearing || merging}
            aria-busy={deleting}
            onclick={(event) => {
              if (
                guardAriaDisabledClick(event, deleting || clearing || merging)
              )
                return;
              requestDeleteFeed();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(event, deleting || clearing || merging)}
          >
            {deleting ? 'Deleting...' : 'Delete Feed'}
          </button>
        </div>
      </div>

      {#if confirmingAction === 'merge'}
        <FeedConfirmDialog
          bind:element={confirmDialogEl}
          idPrefix="confirm-feed-merge"
          tone="warning"
          class="mt-6 mb-0"
          heading="Merge feed into another subscription"
          description={selectedMergeTarget
            ? `Move all articles, saved bookmarks, highlights, tags, notes, and reading history from this feed into "${selectedMergeTarget.title}", then remove this feed.`
            : 'Choose a destination feed to receive all articles, saved bookmarks, highlights, tags, notes, and reading history from this feed.'}
          warning={mergeCountSummary}
          confirmLabel="Confirm merge"
          busyLabel="Merging..."
          busy={merging}
          onConfirm={(triggerEl) =>
            performFeedMerge(selectedMergeTargetId, 'settings', triggerEl)}
          onCancel={cancelConfirmDialog}
        >
          {#snippet details()}
            <div class="flex flex-col gap-1.5">
              <label
                for="merge-target-feed-select"
                class="text-xs font-medium text-[var(--fmm-ink)]"
              >
                Target feed
              </label>
              <select
                id="merge-target-feed-select"
                bind:value={selectedMergeTargetId}
                disabled={merging}
                class="select max-w-md text-xs"
              >
                {#each mergeTargetOptions as option (option.id)}
                  <option value={option.id}>
                    {option.title}{option.category
                      ? ` (${option.category})`
                      : ''}
                  </option>
                {/each}
              </select>
            </div>
          {/snippet}
        </FeedConfirmDialog>
      {:else if confirmingAction === 'delete'}
        <FeedConfirmDialog
          bind:element={confirmDialogEl}
          idPrefix="confirm-feed-delete"
          tone="danger"
          class="mt-6 mb-0"
          heading="Confirm feed deletion"
          description="Delete this feed? All of its articles will be removed."
          warning={formatSavedBookmarkDeleteWarning(savedBookmarkCount, 1)}
          confirmLabel="Confirm delete"
          busyLabel="Deleting..."
          busy={deleting}
          onConfirm={confirmDeleteFeed}
          onCancel={cancelConfirmDialog}
        />
      {:else if confirmingAction === 'clear'}
        <FeedConfirmDialog
          bind:element={confirmDialogEl}
          idPrefix="confirm-feed-clear"
          tone="warning"
          class="mt-6 mb-0"
          heading="Confirm clearing feed items"
          description="Hide all unsaved articles currently in this feed? Saved articles will stay visible, and new articles will still sync."
          warning={savedBookmarkCount > 0
            ? `${savedBookmarkCount} saved ${savedBookmarkCount === 1 ? 'bookmark' : 'bookmarks'} stored in this feed will stay visible.`
            : ''}
          confirmLabel="Confirm clear"
          busyLabel="Clearing..."
          busy={clearing}
          onConfirm={confirmClearFeedItems}
          onCancel={cancelConfirmDialog}
        />
      {/if}
    </div>
  {/if}

  <FeedToolbar bind:this={toolbarRef} markAllRead={markAllReadConfig}>
    <div class="feed-sort-tabs" role="group" aria-label="Filter feed articles">
      <button
        type="button"
        class={[
          'feed-sort-tab',
          { 'feed-sort-tab-active': !currentUnreadOnly },
        ]}
        aria-pressed={!currentUnreadOnly}
        onclick={() => setUnreadFilter(false)}
      >
        All
      </button>
      <button
        type="button"
        class={['feed-sort-tab', { 'feed-sort-tab-active': currentUnreadOnly }]}
        aria-pressed={currentUnreadOnly}
        onclick={() => setUnreadFilter(true)}
      >
        Unread
      </button>
    </div>
    {#snippet sort()}
      <ArticleSortPills
        sort={currentSort}
        defaultSort={defaultArticleSort}
        ariaLabel="Sort feed articles"
        replace
        urlSource="window"
        enableSaveDefault
        onSaveDefault={saveFeedDefaultSort}
      />
    {/snippet}
    {#snippet actions()}
      <a
        href={buildFeedSearchHref(
          pageData.feedId ?? feed.id,
          currentUnreadOnly,
        )}
        class="btn preset-tonal no-underline"
      >
        Search feed
      </a>
    {/snippet}
  </FeedToolbar>

  {#key `${pageData.feedId}:${currentUnreadOnly}:${currentSort}:${Boolean(pageData.showHiddenContent)}:${Boolean(feed.enabled)}`}
    <ArticleList
      bind:articles
      totalPages={pageData.totalPages}
      initialPage={pageData.page}
      initialHasMore={pageData.initialHasMore}
      initialNextCursor={pageData.nextCursor}
      feedId={pageData.feedId}
      unreadOnly={currentUnreadOnly}
      allowOfflineFallback={!pageData.showHiddenContent &&
        Boolean(feed.enabled)}
      liveUpdates={!pageData.showHiddenContent &&
        Boolean(feed.enabled) &&
        !showPreviewDrawer}
      {loadMoreSearchParams}
      showInfiniteScroll={true}
      feedbackMode={pageData.showHiddenContent ? 'boost' : 'standard'}
      onPreferenceMutation={() => {
        void refreshAll().catch(() => {});
      }}
      onMarkAllRead={pageData.showHiddenContent
        ? undefined
        : () => toolbarRef?.triggerMarkAllRead()}
      emptyTitle={pageData.showHiddenContent
        ? 'No auto-hidden articles yet'
        : currentUnreadOnly
          ? 'No unread articles in this feed'
          : undefined}
      emptyMessage={pageData.showHiddenContent
        ? 'This feed has not produced any model-hidden items yet.'
        : currentUnreadOnly
          ? 'You are all caught up on this feed.'
          : undefined}
      emptyCtaHref={pageData.showHiddenContent || currentUnreadOnly
        ? null
        : undefined}
    />
  {/key}
</PullToRefresh>

{#if showPreviewDrawer}
  <div
    class="fixed inset-0 z-50 flex justify-end"
    style="background: rgba(5, 8, 15, 0.72); backdrop-filter: blur(4px);"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) closePreviewDrawer();
    }}
  >
    <div
      bind:this={previewDrawerEl}
      class="flex h-full w-full max-w-2xl flex-col overflow-hidden border-l shadow-2xl"
      style="background: var(--color-surface-950, #0d1117); border-color: var(--fmm-rule);"
      role="dialog"
      aria-modal="true"
      aria-labelledby="selector-preview-drawer-title"
      tabindex="-1"
      in:fly={{ x: 28, duration: 180 }}
    >
      <div
        class="flex items-start justify-between gap-4 border-b px-5 py-4"
        style="border-color: var(--fmm-rule);"
      >
        <div class="min-w-0">
          <h2
            id="selector-preview-drawer-title"
            class="text-base font-bold text-[var(--fmm-ink)]"
          >
            Live Selector Preview
          </h2>
          <p class="mt-0.5 truncate text-xs text-[var(--fmm-ink-muted)]">
            Test inclusion and removal selectors without mutating stored
            articles.
          </p>
        </div>
        <button
          type="button"
          class="btn preset-tonal px-2.5 py-1.5 text-xs"
          onclick={() => closePreviewDrawer()}
          aria-label="Close selector preview"
        >
          Close
        </button>
      </div>

      <div
        class="space-y-3 border-b px-5 py-4"
        style="border-color: var(--fmm-rule); background: var(--fmm-surface);"
      >
        {#if previewSampleArticles.length > 0}
          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Stored article
            </span>
            <select
              class="select glass-input text-xs"
              bind:value={selectedPreviewArticleId}
              onchange={() => void runSelectorPreview()}
              aria-disabled={previewLoading ? 'true' : undefined}
              onmousedown={(event) =>
                guardAriaDisabledClick(event, previewLoading)}
              onclick={(event) => guardAriaDisabledClick(event, previewLoading)}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, previewLoading, {
                  keys: SELECT_ACTIVATION_KEYS,
                })}
            >
              {#each previewSampleArticles as sample (sample.id)}
                <option value={sample.id}>
                  {sample.title || sample.url}
                </option>
              {/each}
            </select>
          </label>
        {/if}

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              CSS Selector Rules
            </span>
            <input
              class="input glass-input font-mono text-xs"
              type="text"
              bind:value={cssSelector}
              oninput={() => {
                if (saveErrorField === 'css_selector') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="e.g. article .post-body"
              readonly={previewLoading || saving}
              aria-disabled={previewLoading || saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'css_selector'
                ? 'true'
                : undefined}
              aria-describedby={saveErrorField === 'css_selector' && saveError
                ? 'selector-preview-save-error'
                : undefined}
            />
          </label>
          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Remove Elements Selector
            </span>
            <input
              class="input glass-input font-mono text-xs"
              type="text"
              bind:value={removeSelector}
              oninput={() => {
                if (saveErrorField === 'remove_selector') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="e.g. .ads, #sidebar"
              readonly={previewLoading || saving}
              aria-disabled={previewLoading || saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'remove_selector'
                ? 'true'
                : undefined}
              aria-describedby={saveErrorField === 'remove_selector' &&
              saveError
                ? 'selector-preview-save-error'
                : undefined}
            />
          </label>
          <label class="label block sm:col-span-2">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              URL Rewrite Rule (optional)
            </span>
            <input
              class="input glass-input font-mono text-xs"
              type="text"
              bind:value={urlRewriteRules}
              oninput={() => {
                if (saveErrorField === 'url_rewrite_rules') {
                  saveError = '';
                  saveErrorField = null;
                }
              }}
              placeholder="rewrite(&quot;^https://www\\.npr\\.org/(.+)$&quot;|&quot;https://text.npr.org/$1&quot;)"
              readonly={previewLoading || saving}
              aria-disabled={previewLoading || saving ? 'true' : undefined}
              aria-invalid={saveErrorField === 'url_rewrite_rules' ||
              Boolean(urlRewriteRulesInlineError)
                ? 'true'
                : undefined}
              aria-describedby={urlRewriteRulesInlineError
                ? 'selector-preview-url-rewrite-error'
                : saveErrorField === 'url_rewrite_rules' && saveError
                  ? 'selector-preview-save-error'
                  : undefined}
            />
            {#if urlRewriteRulesInlineError}
              <span
                id="selector-preview-url-rewrite-error"
                role="alert"
                class="mt-1 block text-xs text-error-500"
              >
                {urlRewriteRulesInlineError}
              </span>
            {/if}
          </label>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div class="flex flex-wrap items-center gap-2">
            <button
              bind:this={previewTestButtonEl}
              type="button"
              class="btn preset-filled-primary-500 px-3 py-1.5 text-xs"
              aria-disabled={previewLoading}
              aria-busy={previewLoading}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, previewLoading)) return;
                void runSelectorPreview();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, previewLoading)}
            >
              {previewLoading ? 'Testing…' : 'Test Preview'}
            </button>
            <ToggleButton
              bind:buttonEl={previewModeToggleEl}
              class="btn px-3 py-1.5 text-xs"
              pressedClass="border border-primary-400/45 bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]"
              unpressedClass="preset-tonal"
              pressed={showPreviewHtmlSource}
              label="Sanitized HTML"
              disabled={!previewResult || previewLoading}
              contextKey={feed.id}
              title={showPreviewHtmlSource
                ? 'Show rendered article preview'
                : 'Show sanitized HTML source'}
              onclick={() => {
                showPreviewHtmlSource = !showPreviewHtmlSource;
              }}
            />
          </div>
          <button
            type="button"
            class="btn preset-filled-surface-200-800 px-3 py-1.5 text-xs"
            aria-disabled={saving || savingSelectorRules || previewLoading}
            aria-busy={savingSelectorRules || saving}
            aria-describedby={saveError
              ? 'selector-preview-save-error'
              : undefined}
            onclick={async (event) => {
              if (
                guardAriaDisabledClick(
                  event,
                  saving || savingSelectorRules || previewLoading,
                )
              ) {
                return;
              }
              await saveSelectorRules();
            }}
            onkeydown={(event) =>
              guardAriaDisabledKeydown(
                event,
                saving || savingSelectorRules || previewLoading,
              )}
          >
            {savingSelectorRules || saving ? 'Saving…' : 'Save Rules'}
          </button>
        </div>
      </div>

      <div class="flex-1 overflow-y-auto px-5 py-4">
        {#if saveError}
          <div
            id="selector-preview-save-error"
            role="alert"
            class="mb-4 rounded-none border px-3 py-2.5 text-sm text-[var(--fmm-error-fg)]"
            style="background: color-mix(in oklch, var(--color-error-500) 10%, transparent); border-color: color-mix(in oklch, var(--color-error-500) 24%, transparent);"
          >
            {saveError}
          </div>
        {/if}
        {#if previewError}
          <div
            role="alert"
            class="mb-4 rounded-none border px-3 py-2.5 text-sm text-[var(--fmm-error-fg)]"
            style="background: color-mix(in oklch, var(--color-error-500) 10%, transparent); border-color: color-mix(in oklch, var(--color-error-500) 24%, transparent);"
          >
            {previewError}
          </div>
        {/if}

        {#if previewLoading && !previewResult}
          <p class="text-sm text-[var(--fmm-ink-muted)]" role="status">
            Fetching publisher page and evaluating selectors…
          </p>
        {:else if previewResult}
          <div class="mb-4 flex flex-wrap items-center gap-2 text-xs">
            <span
              class="rounded-none px-2 py-1 font-semibold"
              style={previewResult.usedFallback
                ? 'background: color-mix(in oklch, var(--color-warning-500) 16%, transparent); color: var(--fmm-warning-fg);'
                : 'background: color-mix(in oklch, var(--color-success-500) 15%, transparent); color: var(--fmm-success-fg);'}
            >
              {#if previewResult.mode === 'selector'}
                CSS Selector Mode
              {:else if previewResult.usedFallback}
                {previewResult.selectorMatches > 0
                  ? 'Selector Ignored · Readability Fallback'
                  : '0 Selector Matches · Readability Fallback'}
              {:else}
                Readability Mode
              {/if}
            </span>
            <span
              class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-1 text-[var(--fmm-ink-secondary)]"
            >
              Selector matches: <strong>{previewResult.selectorMatches}</strong>
            </span>
            <span
              class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-1 text-[var(--fmm-ink-secondary)]"
            >
              Removed: <strong>{previewResult.removedMatches}</strong>
            </span>
            <span
              class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-1 text-[var(--fmm-ink-secondary)]"
            >
              Plain text:
              <strong>
                {previewResult.plainTextLength.toLocaleString()} chars
              </strong>
            </span>
          </div>

          <div class="mb-3 border-b border-[var(--fmm-rule)] pb-3">
            <h3 class="text-base font-semibold text-[var(--fmm-ink)]">
              {previewResult.title || previewResult.article.title}
            </h3>
            <p class="mt-0.5 break-all text-xs text-[var(--fmm-ink-muted)]">
              {previewResult.finalUrl || previewResult.article.url}
            </p>
          </div>

          {#if showPreviewHtmlSource}
            <pre
              class="overflow-x-auto rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] p-3 font-mono text-xs text-[var(--fmm-ink-secondary)] whitespace-pre-wrap break-words">{previewResult.content}</pre>
          {:else}
            <div class="article-prose max-w-none text-sm text-[var(--fmm-ink)]">
              <!-- eslint-disable-next-line svelte/no-at-html-tags -->
              {@html previewResult.content}
            </div>
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}

<OpmlImportPreviewModal
  open={blogrollOpmlPreview !== null}
  preview={blogrollOpmlPreview?.preview ?? null}
  busy={blogrollOpmlPreviewBusy}
  sourceLabel={blogrollOpmlPreview?.sourceLabel ?? ''}
  onConfirm={async (selectedFeedUrls) => {
    await blogrollOpmlPreview?.confirm(selectedFeedUrls);
  }}
  onCancel={() => {
    blogrollOpmlPreview?.cancel();
  }}
/>
