<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { refreshAll } from '$app/navigation';
  import { ARTICLE_OPEN_MODES } from '#lib/constants/article-open-modes.ts';
  import { redirectToLoginOnUnauthorized } from '#lib/client/auth.ts';
  import {
    FEED_DISCOVERY_TIMEOUT_MS,
    fetchWithCsrf,
  } from '#lib/client/csrf.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import OpmlImportPreviewModal from '#lib/components/OpmlImportPreviewModal.svelte';
  import {
    createOpmlImportController,
    type OpmlImportPreviewState,
  } from '#lib/client/opml-import.ts';
  import {
    createFocusGuard,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    handoffFocus,
    isBodyOrMissingFocus,
    isFocusWithin,
    type FocusCandidate,
    type FocusGuard,
    type HandoffFocusOptions,
  } from '#lib/utils/focus.ts';
  import {
    extractClientUrlCredentials,
    formatDisplaySiteUrl,
    formatPreviewPostDate,
    formatWeeklyPostRate,
    type FeedPreviewCandidate,
    type FeedPreviewFormat,
    type FeedPreviewResponse,
    type PodcastSearchResponse,
    type PodcastSearchResult,
  } from '#lib/feed-preview.ts';
  import type { WebScrapeSelectorField } from '#lib/web-scrape.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';

  export type DiscoveredCandidateOption = {
    url: string;
    redirectedFromUrl?: string;
    title: string;
    streamLabel?: string;
    type?: FeedPreviewFormat;
    format?: FeedPreviewFormat;
    mimeType?: string;
    siteUrl?: string;
    description?: string;
    hasStreamTitle?: boolean;
    alreadySubscribed?: boolean;
    feedId?: string;
    enabled?: boolean;
    pollSuspendedReason?: string | null;
  };

  export type FeedSubscriptionSuccessMeta = {
    feeds: Array<Record<string, unknown>>;
    addAnother: boolean;
  };

  let {
    idPrefix = 'feed',
    categories = [],
    proxyAvailable = false,
    compact = false,
    submitLabel = 'Add feed',
    submittingLabel = 'Adding feed...',
    previewLabel = 'Preview feed',
    previewingLabel = 'Checking feed...',
    allowAddAnother = false,
    initialPreviewCandidates = [],
    initialPreviewUrl = '',
    autoPreview = false,
    initialBlogrollUrl = '',
    userScope = 'admin',
    disabled = false,
    onCancel,
    onBusyChange,
    onBlogrollPreviewOpenChange,
    onInspectBlogroll,
    onSuccess,
  }: {
    idPrefix?: string;
    categories?: string[];
    proxyAvailable?: boolean;
    compact?: boolean;
    submitLabel?: string;
    submittingLabel?: string;
    previewLabel?: string;
    previewingLabel?: string;
    allowAddAnother?: boolean;
    initialPreviewCandidates?: FeedPreviewCandidate[];
    initialPreviewUrl?: string;
    autoPreview?: boolean;
    initialBlogrollUrl?: string;
    userScope?: string;
    disabled?: boolean;
    onCancel?: () => void;
    onBusyChange?: (busy: boolean) => void;
    onBlogrollPreviewOpenChange?: (open: boolean) => void;
    onInspectBlogroll?: (
      blogrollUrl: string,
      trigger?: HTMLElement | null,
    ) => void | Promise<void>;
    onSuccess?: (
      feed: Record<string, unknown>,
      meta: FeedSubscriptionSuccessMeta,
    ) => void | Promise<void>;
  } = $props();

  function buildInitialSelectedUrls(
    previewCandidates: FeedPreviewCandidate[],
  ): string[] {
    if (previewCandidates.length === 0) return [];
    if (previewCandidates.length === 1) {
      return previewCandidates[0].alreadySubscribed
        ? []
        : [previewCandidates[0].url];
    }
    const firstUnsubscribed = previewCandidates.find(
      (candidate) => !candidate.alreadySubscribed,
    );
    return firstUnsubscribed ? [firstUnsubscribed.url] : [];
  }

  const seededUrl = untrack(() => initialPreviewUrl);
  const seededCandidates = untrack(() => initialPreviewCandidates);
  const seededBlogrollUrl = untrack(
    () =>
      initialBlogrollUrl ||
      seededCandidates.find((candidate) => candidate.blogrollUrl)
        ?.blogrollUrl ||
      '',
  );

  let feedUrl = $state(seededUrl);
  let feedTitle = $state('');
  let feedCategory = $state('');
  let openMode = $state('');
  let useProxy = $state(false);
  let resumingFeedId = $state<string | null>(null);
  let showAdvancedOptions = $state(false);
  let showAuthOptions = $state(false);
  let showExtractionOptions = $state(false);
  let authUsername = $state('');
  let authPassword = $state('');
  let cookieHeader = $state('');
  let customHeaders = $state('');
  let userAgent = $state('');
  let candidateFallbackAuth = $state<{
    origin: string | null;
    username: string;
    password: string;
  } | null>(null);
  let fetchFullText = $state(false);
  let cssSelector = $state('');
  let removeSelector = $state('');
  let webScrapeMode = $state(false);
  let podcastSearchMode = $state(false);
  let podcastQuery = $state('');
  let podcastQueryInvalid = $state(false);
  let podcastSearchResults = $state<PodcastSearchResult[]>([]);
  let podcastSearchSubmittedQuery = $state('');
  let previewingPodcastFeedUrl = $state<string | null>(null);
  let offerWebScrapeFallback = $state(false);
  let itemSelector = $state('');
  let titleSelector = $state('');
  let linkSelector = $state('');
  let summarySelector = $state('');
  let dateSelector = $state('');
  let webScrapeInvalidField = $state<WebScrapeSelectorField | null>(null);
  let loading = $state(false);
  let feedError = $state('');
  let postSaveError = $state('');
  let feedUrlInvalid = $state(false);
  let authInvalidField = $state<string | null>(null);
  let cssSelectorInvalid = $state(false);
  let removeSelectorInvalid = $state(false);
  let candidates = $state<FeedPreviewCandidate[]>(seededCandidates);
  let selectedCandidateUrls = $state<string[]>(
    buildInitialSelectedUrls(seededCandidates),
  );
  let submittedSiteUrl = $state(seededUrl);
  let previewBlogrollUrl = $state(seededBlogrollUrl);
  let blogrollBusy = $state(false);
  let followingBlogroll = $state(false);
  let blogrollFollowed = $state(false);
  let blogrollFollowNotice = $state('');
  let blogrollFollowError = $state('');
  let opmlPreview = $state<OpmlImportPreviewState | null>(null);
  let opmlPreviewBusy = $state(false);
  let viewBlogrollButtonEl = $state<HTMLButtonElement | null>(null);
  let addAnother = $state(false);
  let sessionAddedCount = $state(0);
  let formEl = $state<HTMLFormElement | null>(null);
  let urlInputEl = $state<HTMLInputElement | null>(null);
  let podcastSearchInputEl = $state<HTMLInputElement | null>(null);
  let podcastResultsContainerEl = $state<HTMLElement | null>(null);
  let cssSelectorInputEl = $state<HTMLInputElement | null>(null);
  let removeSelectorInputEl = $state<HTMLInputElement | null>(null);
  let itemSelectorInputEl = $state<HTMLInputElement | null>(null);
  let titleSelectorInputEl = $state<HTMLInputElement | null>(null);
  let linkSelectorInputEl = $state<HTMLInputElement | null>(null);
  let summarySelectorInputEl = $state<HTMLInputElement | null>(null);
  let dateSelectorInputEl = $state<HTMLInputElement | null>(null);
  let previewContainerEl = $state<HTMLElement | null>(null);
  let changeUrlButtonEl = $state<HTMLButtonElement | null>(null);
  let cancelButtonEl = $state<HTMLButtonElement | null>(null);
  let submitButtonEl = $state<HTMLButtonElement | null>(null);
  let authUsernameInputEl = $state<HTMLInputElement | null>(null);
  let authPasswordInputEl = $state<HTMLInputElement | null>(null);
  let cookieHeaderInputEl = $state<HTMLInputElement | null>(null);
  let customHeadersInputEl = $state<HTMLTextAreaElement | null>(null);
  let userAgentInputEl = $state<HTMLInputElement | null>(null);

  function getWebScrapeFieldFocusTarget(
    field: WebScrapeSelectorField | null,
  ): HTMLInputElement | null {
    if (field === 'item_selector') return itemSelectorInputEl;
    if (field === 'title_selector') return titleSelectorInputEl;
    if (field === 'link_selector') return linkSelectorInputEl;
    if (field === 'summary_selector') return summarySelectorInputEl;
    if (field === 'date_selector') return dateSelectorInputEl;
    return null;
  }

  function isWebScrapeSelectorField(
    field: unknown,
  ): field is WebScrapeSelectorField {
    return (
      field === 'item_selector' ||
      field === 'title_selector' ||
      field === 'link_selector' ||
      field === 'summary_selector' ||
      field === 'date_selector'
    );
  }

  function getAuthFieldFocusTarget(
    field: string | null,
  ): HTMLInputElement | HTMLTextAreaElement | null {
    if (field === 'auth_username') return authUsernameInputEl;
    if (field === 'auth_password') return authPasswordInputEl;
    if (field === 'cookie_header') return cookieHeaderInputEl;
    if (field === 'custom_headers') return customHeadersInputEl;
    if (field === 'user_agent') return userAgentInputEl;
    return null;
  }

  let unmounted = false;
  let activePreviewController: AbortController | null = null;

  onMount(() => {
    const trimmedSeededUrl = seededUrl.trim();
    if (
      autoPreview &&
      trimmedSeededUrl.length > 0 &&
      seededCandidates.length === 0 &&
      !disabled
    ) {
      void requestFeedPreview(trimmedSeededUrl);
    }
  });

  onDestroy(() => {
    unmounted = true;
    activePreviewController?.abort();
    activePreviewController = null;
    if (opmlPreview !== null) {
      onBlogrollPreviewOpenChange?.(false);
    }
    if (loading || blogrollBusy || opmlPreview !== null) {
      onBusyChange?.(false);
    }
  });

  function syncParentBusy() {
    onBusyChange?.(
      loading || blogrollBusy || followingBlogroll || opmlPreview !== null,
    );
  }

  const blogrollOpmlImport = createOpmlImportController({
    getUserScope: () => userScope,
    isBusy: () => loading || blogrollBusy || opmlPreviewBusy,
    setBusy: (busy) => {
      blogrollBusy = busy;
      syncParentBusy();
    },
    setResult: () => {},
    setError: (message) => {
      if (message) {
        feedError = message;
      }
    },
    setErrorsOpen: () => {},
    getErrorsDetailsEl: () => null,
    getRemoteUrl: () => previewBlogrollUrl,
    setRemoteUrl: () => {},
    getFileTriggerEl: () => viewBlogrollButtonEl,
    getRemoteInputEl: () => viewBlogrollButtonEl,
    getRemoteSubmitEl: () => viewBlogrollButtonEl,
    setPreview: (state) => {
      const wasOpen = opmlPreview !== null;
      const isOpen = state !== null;
      opmlPreview = state;
      if (wasOpen !== isOpen) {
        onBlogrollPreviewOpenChange?.(isOpen);
      }
      syncParentBusy();
    },
    setPreviewBusy: (busy) => {
      opmlPreviewBusy = busy;
      syncParentBusy();
    },
    fallbackFocus: [
      () => viewBlogrollButtonEl,
      () => changeUrlButtonEl,
      () => submitButtonEl,
    ],
  });

  async function handleInspectBlogroll(trigger: HTMLElement | null) {
    if (
      !previewBlogrollUrl ||
      formDisabled ||
      blogrollBusy ||
      followingBlogroll
    )
      return;
    if (onInspectBlogroll) {
      await onInspectBlogroll(previewBlogrollUrl, trigger);
      return;
    }
    await blogrollOpmlImport.previewRemoteUrl(previewBlogrollUrl, {
      trigger: () => trigger ?? viewBlogrollButtonEl,
    });
  }

  async function handleFollowBlogroll() {
    if (
      !previewBlogrollUrl ||
      formDisabled ||
      blogrollBusy ||
      followingBlogroll
    )
      return;
    followingBlogroll = true;
    blogrollFollowNotice = '';
    blogrollFollowError = '';
    syncParentBusy();
    try {
      const res = await fetchWithCsrf('/api/opml/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: previewBlogrollUrl, syncNow: true }),
      });
      if (res.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }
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
      if (!res.ok) {
        blogrollFollowError =
          payload.error || 'Could not follow this blogroll.';
        addToast(blogrollFollowError, 'error');
        return;
      }
      blogrollFollowed = true;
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
      syncParentBusy();
    }
  }

  const SELECT_ACTIVATION_KEYS: ReadonlyArray<string> = [
    'Enter',
    ' ',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
  ];

  const isPreviewing = $derived(candidates.length > 0);
  const isMultiStream = $derived(candidates.length > 1);
  const singleCandidate = $derived(
    candidates.length === 1 ? candidates[0] : null,
  );
  const selectedCount = $derived(
    isMultiStream
      ? selectedCandidateUrls.length
      : singleCandidate && !singleCandidate.alreadySubscribed
        ? 1
        : 0,
  );
  const allCandidatesSubscribed = $derived(
    isMultiStream &&
      candidates.every((candidate) => Boolean(candidate.alreadySubscribed)),
  );
  const allPreviewCandidatesSubscribed = $derived(
    isPreviewing &&
      (allCandidatesSubscribed || Boolean(singleCandidate?.alreadySubscribed)),
  );
  const selectedPrimaryCandidate = $derived(
    isMultiStream
      ? (candidates.find((candidate) =>
          selectedCandidateUrls.includes(candidate.url),
        ) ??
          candidates[0] ??
          null)
      : singleCandidate,
  );
  const customTitleDisabled = $derived(
    formDisabledHelper(loading, disabled) ||
      (isMultiStream && selectedCount > 1),
  );
  const formDisabled = $derived(loading || disabled);
  const hasConfiguredExtraction = $derived(
    Boolean(fetchFullText || cssSelector.trim() || removeSelector.trim()),
  );
  const hasConfiguredAuthOrHeaders = $derived(
    Boolean(
      authUsername.trim() ||
      authPassword.length > 0 ||
      cookieHeader.trim().length > 0 ||
      customHeaders.trim().length > 0 ||
      userAgent.trim().length > 0,
    ),
  );
  const hasConfiguredSensitiveHeaders = $derived(
    Boolean(
      authUsername.trim() ||
      authPassword.length > 0 ||
      cookieHeader.trim().length > 0 ||
      customHeaders.trim().length > 0,
    ),
  );
  const hasConfiguredAdvancedOptions = $derived(
    Boolean(
      feedTitle.trim() ||
      feedCategory.trim() ||
      openMode ||
      (proxyAvailable && useProxy) ||
      hasConfiguredExtraction ||
      hasConfiguredAuthOrHeaders,
    ),
  );
  const uniqueCategories = $derived(
    Array.from(
      new Set(
        categories
          .map((category) => category.trim())
          .filter((category) => category.length > 0),
      ),
    ).sort((left, right) => left.localeCompare(right)),
  );

  const confirmButtonLabel = $derived.by(() => {
    if (!isPreviewing) {
      return podcastSearchMode ? 'Search podcasts' : previewLabel;
    }
    if (!isMultiStream && singleCandidate?.alreadySubscribed) {
      return 'Already subscribed';
    }
    if (isMultiStream && selectedCount > 1) {
      return `Subscribe (${selectedCount})`;
    }
    return submitLabel;
  });

  function formDisabledHelper(isBusy: boolean, isDisabled: boolean): boolean {
    return isBusy || isDisabled;
  }

  function setBusy(nextBusy: boolean) {
    loading = nextBusy;
    syncParentBusy();
  }

  function captureFormFocusGuard(): FocusGuard | null {
    return isFocusWithin(() => formEl) ? createFocusGuard(() => formEl) : null;
  }

  async function handoffFormFocus(
    targets: readonly FocusCandidate[],
    focusGuard: FocusGuard | null,
    options: Omit<HandoffFocusOptions, 'guard'> = {},
  ) {
    if (unmounted) return null;
    if (
      !focusGuard &&
      !isBodyOrMissingFocus(
        typeof document !== 'undefined' ? document.activeElement : null,
      )
    ) {
      return null;
    }
    return handoffFocus(targets, {
      flush: tick,
      ...options,
      ...(focusGuard ? { guard: focusGuard } : {}),
    });
  }

  function formatBadgeLabel(format: FeedPreviewFormat | undefined): string {
    if (format === 'atom') return 'Atom';
    if (format === 'json') return 'JSON';
    if (format === 'hfeed') return 'h-feed';
    if (format === 'reddit') return 'Reddit';
    if (format === 'web_scrape') return 'Web scrape';
    return 'RSS';
  }

  function formatLatestPostSummary(candidate: FeedPreviewCandidate): string {
    if (candidate.latestPostAt !== null) {
      return `Latest: ${formatPreviewPostDate(candidate.latestPostAt)}`;
    }
    if (candidate.totalItems === 0) {
      return 'Latest: No posts';
    }
    return 'Latest: No dates';
  }

  function formatDormantReason(candidate: FeedPreviewCandidate): string {
    if (candidate.totalItems === 0) {
      return 'Dormant source — no published posts found in this feed.';
    }
    return `Dormant source — 0 posts in the last 30 days (latest ${formatPreviewPostDate(candidate.latestPostAt)}).`;
  }

  function toggleCandidateSelection(url: string, checked: boolean) {
    if (
      formDisabled ||
      candidates.some(
        (candidate) => candidate.url === url && candidate.alreadySubscribed,
      )
    ) {
      return;
    }
    feedError = '';
    if (checked) {
      if (!selectedCandidateUrls.includes(url)) {
        selectedCandidateUrls = [...selectedCandidateUrls, url];
      }
    } else {
      selectedCandidateUrls = selectedCandidateUrls.filter(
        (entry) => entry !== url,
      );
    }
  }

  function handleGuardedCheckboxClick(
    event: MouseEvent & { currentTarget: HTMLInputElement },
  ) {
    guardAriaDisabledClick(event, formDisabled);
  }

  function handleGuardedCheckboxKeydown(
    event: KeyboardEvent & { currentTarget: HTMLInputElement },
  ) {
    guardAriaDisabledKeydown(event, formDisabled);
  }

  async function handleChangeUrl() {
    if (formDisabled) return;
    activePreviewController?.abort();
    activePreviewController = null;
    candidates = [];
    selectedCandidateUrls = [];
    submittedSiteUrl = '';
    previewBlogrollUrl = '';
    candidateFallbackAuth = null;
    feedError = '';
    postSaveError = '';
    feedUrlInvalid = false;
    webScrapeInvalidField = null;
    offerWebScrapeFallback = false;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;
    await handoffFocus(
      [
        () => (podcastSearchMode ? podcastSearchInputEl : urlInputEl),
        () => urlInputEl,
        () => submitButtonEl,
      ],
      {
        flush: tick,
      },
    );
  }

  async function enableWebScrapeMode() {
    if (formDisabled) return;
    webScrapeMode = true;
    podcastSearchMode = false;
    offerWebScrapeFallback = false;
    feedError = '';
    feedUrlInvalid = false;
    podcastQueryInvalid = false;
    webScrapeInvalidField = null;
    await handoffFocus([() => itemSelectorInputEl, () => urlInputEl], {
      flush: tick,
    });
  }

  async function togglePodcastSearchMode() {
    if (formDisabled) return;
    const nextMode = !podcastSearchMode;
    podcastSearchMode = nextMode;
    if (nextMode) {
      webScrapeMode = false;
    }
    offerWebScrapeFallback = false;
    feedError = '';
    postSaveError = '';
    feedUrlInvalid = false;
    podcastQueryInvalid = false;
    webScrapeInvalidField = null;
    await handoffFocus(
      [
        () => (nextMode ? podcastSearchInputEl : urlInputEl),
        () => submitButtonEl,
      ],
      { flush: tick },
    );
  }

  async function switchToDirectUrlEntry() {
    if (formDisabled) return;
    podcastSearchMode = false;
    webScrapeMode = false;
    offerWebScrapeFallback = false;
    feedError = '';
    postSaveError = '';
    feedUrlInvalid = false;
    podcastQueryInvalid = false;
    await handoffFocus([() => urlInputEl, () => submitButtonEl], {
      flush: tick,
    });
  }

  async function handleCancelAction() {
    if (formDisabled) return;
    activePreviewController?.abort();
    activePreviewController = null;
    if (onCancel) {
      onCancel();
      return;
    }
    feedUrl = '';
    feedTitle = '';
    feedCategory = '';
    openMode = '';
    useProxy = false;
    authUsername = '';
    authPassword = '';
    cookieHeader = '';
    customHeaders = '';
    userAgent = '';
    showAdvancedOptions = false;
    showAuthOptions = false;
    showExtractionOptions = false;
    candidateFallbackAuth = null;
    authInvalidField = null;
    fetchFullText = false;
    cssSelector = '';
    removeSelector = '';
    webScrapeMode = false;
    podcastSearchMode = false;
    podcastQuery = '';
    podcastQueryInvalid = false;
    podcastSearchResults = [];
    podcastSearchSubmittedQuery = '';
    previewingPodcastFeedUrl = null;
    offerWebScrapeFallback = false;
    itemSelector = '';
    titleSelector = '';
    linkSelector = '';
    summarySelector = '';
    dateSelector = '';
    webScrapeInvalidField = null;
    candidates = [];
    selectedCandidateUrls = [];
    submittedSiteUrl = '';
    feedError = '';
    postSaveError = '';
    feedUrlInvalid = false;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;
    await handoffFocus([() => urlInputEl, () => submitButtonEl], {
      flush: tick,
    });
  }

  function normalizeDiscoveredToPreviewCandidate(
    candidate: DiscoveredCandidateOption & Partial<FeedPreviewCandidate>,
  ): FeedPreviewCandidate {
    const format: FeedPreviewFormat =
      candidate.format ?? candidate.type ?? 'rss';
    return {
      url: candidate.url,
      title: candidate.title || candidate.url,
      ...(candidate.streamLabel ? { streamLabel: candidate.streamLabel } : {}),
      description: candidate.description ?? '',
      siteUrl: candidate.siteUrl ?? '',
      format,
      type: candidate.type ?? format,
      ...(candidate.mimeType ? { mimeType: candidate.mimeType } : {}),
      ...(candidate.hasStreamTitle ? { hasStreamTitle: true } : {}),
      alreadySubscribed: Boolean(candidate.alreadySubscribed),
      ...(candidate.feedId ? { feedId: candidate.feedId } : {}),
      ...(candidate.enabled !== undefined
        ? { enabled: candidate.enabled }
        : {}),
      ...(candidate.pollSuspendedReason !== undefined
        ? { pollSuspendedReason: candidate.pollSuspendedReason }
        : {}),
      totalItems: candidate.totalItems ?? 0,
      latestPostAt: candidate.latestPostAt ?? null,
      recentPostCount30d: candidate.recentPostCount30d ?? 0,
      postsPerWeek: candidate.postsPerWeek ?? 0,
      hasPublishDates: candidate.hasPublishDates ?? false,
      isDormant: candidate.isDormant ?? false,
      sampleItems: Array.isArray(candidate.sampleItems)
        ? candidate.sampleItems
        : [],
    };
  }

  async function presentPreviewCandidates(
    nextCandidates: FeedPreviewCandidate[],
    nextSiteUrl: string,
    focusGuard: FocusGuard | null,
    nextBlogrollUrl?: string,
  ) {
    candidates = nextCandidates;
    submittedSiteUrl = nextSiteUrl;
    previewBlogrollUrl =
      nextBlogrollUrl ||
      nextCandidates.find((candidate) => candidate.blogrollUrl)?.blogrollUrl ||
      '';
    selectedCandidateUrls = buildInitialSelectedUrls(nextCandidates);
    if (nextCandidates.length === 1 && nextCandidates[0]?.alreadySubscribed) {
      feedError = 'You already follow this feed.';
    }
    setBusy(false);
    await handoffFormFocus(
      [
        () =>
          previewContainerEl?.querySelector<HTMLInputElement>(
            'input[type="checkbox"]:checked:not(:disabled)',
          ),
        () =>
          previewContainerEl?.querySelector<HTMLInputElement>(
            'input[type="checkbox"]:not(:disabled)',
          ),
        () =>
          nextCandidates.length === 1 && !nextCandidates[0]?.alreadySubscribed
            ? submitButtonEl
            : null,
        () => changeUrlButtonEl,
        () => submitButtonEl,
      ],
      focusGuard,
    );
  }

  async function requestPodcastSearch(query: string) {
    const focusGuard = captureFormFocusGuard();
    activePreviewController?.abort();
    const controller = new AbortController();
    activePreviewController = controller;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, FEED_DISCOVERY_TIMEOUT_MS);
    setBusy(true);
    feedError = '';
    postSaveError = '';
    podcastQueryInvalid = false;

    try {
      const searchRequestBody: Record<string, unknown> = { query };
      if (useProxy) {
        searchRequestBody.use_proxy = true;
      }

      const response = await fetchWithCsrf('/api/feeds/podcast-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(searchRequestBody),
        signal: controller.signal,
        timeoutMs: FEED_DISCOVERY_TIMEOUT_MS,
      });

      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }

      const payload = (await response.json().catch(() => null)) as
        | (Partial<PodcastSearchResponse> & {
            error?: string;
            field?: string;
          })
        | null;

      if (!response.ok) {
        if (unmounted) return;
        feedError =
          payload?.error ||
          'Could not search Apple Podcasts right now. You can try again or enter a feed URL directly.';
        podcastQueryInvalid =
          payload?.field === 'query' || response.status === 400;
        setBusy(false);
        await handoffFormFocus(
          [() => podcastSearchInputEl, () => submitButtonEl],
          focusGuard,
        );
        return;
      }

      if (unmounted) return;
      const results = Array.isArray(payload?.results) ? payload.results : [];
      podcastSearchResults = results;
      podcastSearchSubmittedQuery = query;
      setBusy(false);
      await handoffFormFocus(
        [
          () =>
            results.length > 0
              ? (podcastResultsContainerEl?.querySelector<HTMLElement>(
                  'button:not(:disabled), a[href]',
                ) ?? null)
              : null,
          () => podcastSearchInputEl,
          () => submitButtonEl,
        ],
        focusGuard,
      );
    } catch {
      if (unmounted) return;
      let shouldRefocus = false;
      if (timedOut) {
        feedError =
          'Podcast directory search timed out. Try again or enter a feed URL directly.';
        shouldRefocus = true;
      } else if (!controller.signal.aborted) {
        feedError =
          'Could not reach the podcast directory. Check your connection or enter a feed URL directly.';
        shouldRefocus = true;
      }
      setBusy(false);
      if (shouldRefocus) {
        await handoffFormFocus(
          [() => podcastSearchInputEl, () => submitButtonEl],
          focusGuard,
        );
      }
    } finally {
      clearTimeout(timeoutId);
      if (activePreviewController === controller) {
        activePreviewController = null;
      }
      if (!unmounted && loading) setBusy(false);
    }
  }

  async function selectPodcastSearchResult(result: PodcastSearchResult) {
    if (formDisabled || result.alreadySubscribed) return;
    // Credentials typed for another site must not reach a directory result.
    authUsername = '';
    authPassword = '';
    cookieHeader = '';
    customHeaders = '';
    candidateFallbackAuth = null;
    feedUrl = result.feedUrl;
    previewingPodcastFeedUrl = result.feedUrl;
    try {
      await requestFeedPreview(result.feedUrl);
    } finally {
      if (!unmounted) {
        previewingPodcastFeedUrl = null;
      }
    }
  }

  async function requestFeedPreview(targetUrl: string) {
    const focusGuard = captureFormFocusGuard();
    activePreviewController?.abort();
    const controller = new AbortController();
    activePreviewController = controller;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, FEED_DISCOVERY_TIMEOUT_MS);
    setBusy(true);
    feedError = '';
    postSaveError = '';
    feedUrlInvalid = false;
    authInvalidField = null;
    webScrapeInvalidField = null;
    offerWebScrapeFallback = false;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;

    try {
      const previewRequestBody: Record<string, unknown> = { url: targetUrl };
      if (webScrapeMode) {
        previewRequestBody.source_type = 'web_scrape';
        previewRequestBody.item_selector = itemSelector.trim();
        previewRequestBody.title_selector = titleSelector.trim();
        previewRequestBody.link_selector = linkSelector.trim();
        if (summarySelector.trim()) {
          previewRequestBody.summary_selector = summarySelector.trim();
        }
        if (dateSelector.trim()) {
          previewRequestBody.date_selector = dateSelector.trim();
        }
      }
      if (useProxy) {
        previewRequestBody.use_proxy = true;
      }
      if (authUsername.trim()) {
        previewRequestBody.auth_username = authUsername.trim();
      }
      if (authPassword.length > 0) {
        previewRequestBody.auth_password = authPassword;
      }
      if (cookieHeader.trim()) {
        previewRequestBody.cookie_header = cookieHeader.trim();
      }
      if (customHeaders.trim()) {
        previewRequestBody.custom_headers = customHeaders.trim();
      }
      if (userAgent.trim()) {
        previewRequestBody.user_agent = userAgent.trim();
      }

      const response = await fetchWithCsrf('/api/feeds/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewRequestBody),
        signal: controller.signal,
        timeoutMs: FEED_DISCOVERY_TIMEOUT_MS,
      });

      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }

      const payload = (await response.json().catch(() => null)) as
        | (Partial<FeedPreviewResponse> & {
            error?: string;
            field?: string;
            httpStatus?: number;
          })
        | null;

      if (!response.ok) {
        if (unmounted) return;
        feedError = payload?.error || 'Failed to preview feed';
        const isAuthChallenge =
          payload?.httpStatus === 401 || payload?.httpStatus === 403;
        if (isWebScrapeSelectorField(payload?.field)) {
          webScrapeInvalidField = payload.field;
          feedUrlInvalid = false;
        } else if (
          isAuthChallenge ||
          payload?.field === 'auth_username' ||
          payload?.field === 'auth_password' ||
          payload?.field === 'cookie_header' ||
          payload?.field === 'custom_headers' ||
          payload?.field === 'user_agent'
        ) {
          authInvalidField = isAuthChallenge
            ? 'auth_username'
            : (payload?.field ?? 'auth_username');
          showAdvancedOptions = true;
          showAuthOptions = true;
          feedUrlInvalid = false;
        } else {
          feedUrlInvalid =
            payload?.field === 'url' ||
            [400, 409, 422].includes(response.status);
          if (
            !webScrapeMode &&
            !podcastSearchMode &&
            response.status === 422 &&
            !isAuthChallenge
          ) {
            offerWebScrapeFallback = true;
          }
        }
        setBusy(false);
        await handoffFormFocus(
          [
            () => getWebScrapeFieldFocusTarget(webScrapeInvalidField),
            () => getAuthFieldFocusTarget(authInvalidField),
            () => urlInputEl,
            () => podcastSearchInputEl,
            () => submitButtonEl,
          ],
          focusGuard,
        );
        return;
      }

      const previewCandidates = Array.isArray(payload?.candidates)
        ? payload.candidates
        : [];
      if (previewCandidates.length === 0) {
        if (unmounted) return;
        feedError = 'No readable feeds were found at this URL';
        feedUrlInvalid = true;
        setBusy(false);
        await handoffFormFocus(
          [() => urlInputEl, () => podcastSearchInputEl, () => submitButtonEl],
          focusGuard,
        );
        return;
      }

      if (unmounted) return;
      const extractedUrl = extractClientUrlCredentials(targetUrl);
      candidateFallbackAuth =
        extractedUrl.username || extractedUrl.password
          ? {
              origin: extractedUrl.origin,
              username: extractedUrl.username,
              password: extractedUrl.password,
            }
          : null;
      await presentPreviewCandidates(
        previewCandidates,
        payload?.requestedUrl || extractedUrl.cleanUrl,
        focusGuard,
        typeof payload?.blogrollUrl === 'string'
          ? payload.blogrollUrl
          : undefined,
      );
    } catch {
      if (unmounted) return;
      let shouldRefocus = false;
      if (timedOut) {
        feedError = 'Feed discovery timed out. Check the URL and try again.';
        shouldRefocus = true;
      } else if (!controller.signal.aborted) {
        feedError =
          'Failed to preview feed. Check your connection and try again.';
        shouldRefocus = true;
      }
      setBusy(false);
      if (shouldRefocus) {
        await handoffFormFocus(
          [() => urlInputEl, () => podcastSearchInputEl, () => submitButtonEl],
          focusGuard,
        );
      }
    } finally {
      clearTimeout(timeoutId);
      if (activePreviewController === controller) {
        activePreviewController = null;
      }
      if (!unmounted && loading) setBusy(false);
    }
  }

  async function confirmSubscription() {
    if (selectedCount === 0 || formDisabled) return;

    const targetUrls = isMultiStream
      ? candidates
          .filter(
            (candidate) =>
              selectedCandidateUrls.includes(candidate.url) &&
              !candidate.alreadySubscribed,
          )
          .map((candidate) => candidate.url)
      : singleCandidate && !singleCandidate.alreadySubscribed
        ? [singleCandidate.url]
        : [];
    if (targetUrls.length === 0) return;

    const focusGuard = captureFormFocusGuard();
    activePreviewController?.abort();
    activePreviewController = null;
    setBusy(true);
    feedError = '';
    postSaveError = '';
    feedUrlInvalid = false;
    authInvalidField = null;
    cssSelectorInvalid = false;
    removeSelectorInvalid = false;

    let createdFeeds: Array<Record<string, unknown>>;
    let keepOpen: boolean;

    try {
      const trimmedTitle = feedTitle.trim();
      const trimmedCssSelector = cssSelector.trim();
      const trimmedRemoveSelector = removeSelector.trim();
      const extractionOverrides = {
        ...(useProxy ? { use_proxy: true } : {}),
        ...(openMode ? { open_mode: openMode } : {}),
        ...(fetchFullText ? { fetch_full_text: true } : {}),
        ...(trimmedCssSelector ? { css_selector: trimmedCssSelector } : {}),
        ...(trimmedRemoveSelector
          ? { remove_selector: trimmedRemoveSelector }
          : {}),
      };
      const isWebScrapeSubscription =
        webScrapeMode ||
        (targetUrls.length === 1 &&
          candidates.find((candidate) => candidate.url === targetUrls[0])
            ?.format === 'web_scrape');
      const webScrapeOverrides = isWebScrapeSubscription
        ? {
            source_type: 'web_scrape',
            item_selector: itemSelector.trim(),
            title_selector: titleSelector.trim(),
            link_selector: linkSelector.trim(),
            ...(summarySelector.trim()
              ? { summary_selector: summarySelector.trim() }
              : {}),
            ...(dateSelector.trim()
              ? { date_selector: dateSelector.trim() }
              : {}),
          }
        : {};
      let requestBody: Record<string, unknown>;
      if (targetUrls.length === 1) {
        const targetUrl = targetUrls[0];
        const matchedCandidate =
          candidates.find((candidate) => candidate.url === targetUrl) ?? null;
        requestBody = {
          url: targetUrl,
          title: trimmedTitle,
          category: feedCategory.trim(),
          discover: false,
          ...(!trimmedTitle &&
          matchedCandidate?.title &&
          (matchedCandidate.hasStreamTitle || isMultiStream)
            ? { candidateTitle: matchedCandidate.title }
            : {}),
          ...webScrapeOverrides,
          ...extractionOverrides,
        };
      } else {
        const candidateTitles: Record<string, string> = {};
        for (const url of targetUrls) {
          const matched = candidates.find((candidate) => candidate.url === url);
          if (matched?.title && (matched.hasStreamTitle || isMultiStream)) {
            candidateTitles[url] = matched.title;
          }
        }
        requestBody = {
          urls: targetUrls,
          category: feedCategory.trim(),
          discover: false,
          ...(Object.keys(candidateTitles).length > 0
            ? { candidateTitles }
            : {}),
          ...extractionOverrides,
        };
      }

      const effectiveUsername =
        authUsername.trim() || (candidateFallbackAuth?.username ?? '');
      const effectivePassword =
        authPassword.length > 0
          ? authPassword
          : (candidateFallbackAuth?.password ?? '');
      const trimmedCookie = cookieHeader.trim();
      const trimmedCustomHeaders = customHeaders.trim();
      const trimmedUserAgent = userAgent.trim();
      const hasSensitive =
        effectiveUsername.length > 0 ||
        effectivePassword.length > 0 ||
        trimmedCookie.length > 0 ||
        trimmedCustomHeaders.length > 0;

      if (effectiveUsername) {
        requestBody.auth_username = effectiveUsername;
      }
      if (effectivePassword.length > 0) {
        requestBody.auth_password = effectivePassword;
      }
      if (trimmedCookie) {
        requestBody.cookie_header = trimmedCookie;
      }
      if (trimmedCustomHeaders) {
        requestBody.custom_headers = trimmedCustomHeaders;
      }
      if (trimmedUserAgent) {
        requestBody.user_agent = trimmedUserAgent;
      }
      if (hasSensitive && (candidateFallbackAuth?.origin || submittedSiteUrl)) {
        requestBody.origin_url =
          candidateFallbackAuth?.origin || submittedSiteUrl;
      }

      const response = await fetchWithCsrf('/api/feeds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        timeoutMs: null,
      });

      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        field?: string;
        httpStatus?: number;
        feed?: Record<string, unknown>;
        feeds?: Array<Record<string, unknown>>;
        candidates?: Array<
          DiscoveredCandidateOption & Partial<FeedPreviewCandidate>
        >;
      } | null;

      if (!response.ok) {
        if (!unmounted) {
          feedError = payload?.error || 'Failed to add feed';
          const isAuthChallenge =
            payload?.httpStatus === 401 || payload?.httpStatus === 403;
          if (
            isAuthChallenge ||
            payload?.field === 'auth_username' ||
            payload?.field === 'auth_password' ||
            payload?.field === 'cookie_header' ||
            payload?.field === 'custom_headers' ||
            payload?.field === 'user_agent'
          ) {
            authInvalidField = isAuthChallenge
              ? 'auth_username'
              : (payload?.field ?? 'auth_username');
            showAdvancedOptions = true;
            showAuthOptions = true;
          }
          cssSelectorInvalid = payload?.field === 'css_selector';
          removeSelectorInvalid = payload?.field === 'remove_selector';
          if (cssSelectorInvalid || removeSelectorInvalid) {
            showAdvancedOptions = true;
            showExtractionOptions = true;
          }
          setBusy(false);
          await handoffFormFocus(
            [
              () => getAuthFieldFocusTarget(authInvalidField),
              () => (cssSelectorInvalid ? cssSelectorInputEl : null),
              () => (removeSelectorInvalid ? removeSelectorInputEl : null),
              () =>
                previewContainerEl?.querySelector<HTMLInputElement>(
                  'input[type="checkbox"]:not(:disabled)',
                ),
              () => submitButtonEl,
              () => changeUrlButtonEl,
            ],
            focusGuard,
          );
        }
        return;
      }

      if (Array.isArray(payload?.candidates) && payload.candidates.length > 0) {
        if (unmounted) return;
        const discoveredCandidates = payload.candidates.map(
          normalizeDiscoveredToPreviewCandidate,
        );
        await presentPreviewCandidates(
          discoveredCandidates,
          submittedSiteUrl || targetUrls[0] || '',
          focusGuard,
        );
        return;
      }

      createdFeeds = Array.isArray(payload?.feeds)
        ? payload.feeds.filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry) && typeof entry === 'object',
          )
        : payload?.feed && typeof payload.feed === 'object'
          ? [payload.feed]
          : [];

      if (response.status !== 201 || createdFeeds.length === 0) {
        if (!unmounted) {
          feedError = payload?.error || 'Failed to add feed';
          setBusy(false);
          await handoffFormFocus(
            [
              () =>
                previewContainerEl?.querySelector<HTMLInputElement>(
                  'input[type="checkbox"]:not(:disabled)',
                ),
              () => submitButtonEl,
              () => changeUrlButtonEl,
            ],
            focusGuard,
          );
        }
        return;
      }

      keepOpen = Boolean(allowAddAnother && addAnother);

      if (!unmounted) {
        feedUrl = '';
        feedTitle = '';
        feedCategory = '';
        openMode = '';
        useProxy = false;
        authUsername = '';
        authPassword = '';
        cookieHeader = '';
        customHeaders = '';
        userAgent = '';
        showAdvancedOptions = false;
        showAuthOptions = false;
        showExtractionOptions = false;
        candidateFallbackAuth = null;
        authInvalidField = null;
        fetchFullText = false;
        cssSelector = '';
        removeSelector = '';
        webScrapeMode = false;
        podcastSearchMode = false;
        podcastQuery = '';
        podcastQueryInvalid = false;
        podcastSearchResults = [];
        podcastSearchSubmittedQuery = '';
        previewingPodcastFeedUrl = null;
        offerWebScrapeFallback = false;
        itemSelector = '';
        titleSelector = '';
        linkSelector = '';
        summarySelector = '';
        dateSelector = '';
        webScrapeInvalidField = null;
        cssSelectorInvalid = false;
        removeSelectorInvalid = false;
        candidates = [];
        selectedCandidateUrls = [];
        submittedSiteUrl = '';
        previewBlogrollUrl = '';
        feedError = '';
        feedUrlInvalid = false;
        if (keepOpen) {
          sessionAddedCount += Math.max(1, createdFeeds.length);
        }
        setBusy(false);
      }
    } catch {
      if (unmounted) return;
      feedError = 'Failed to add feed. Check your connection and try again.';
      setBusy(false);
      await handoffFormFocus(
        [
          () =>
            previewContainerEl?.querySelector<HTMLInputElement>(
              'input[type="checkbox"]:not(:disabled)',
            ),
          () => submitButtonEl,
          () => changeUrlButtonEl,
        ],
        focusGuard,
      );
      return;
    } finally {
      if (!unmounted && loading) setBusy(false);
    }

    try {
      await onSuccess?.(createdFeeds[0] ?? {}, {
        feeds: createdFeeds,
        addAnother: keepOpen,
      });
    } catch {
      const refreshErrorMessage =
        createdFeeds.length > 1
          ? 'Feeds added, but failed to refresh the view.'
          : 'Feed added, but failed to refresh the view.';
      addToast(refreshErrorMessage, 'warning');
      if (!unmounted) {
        postSaveError = refreshErrorMessage;
      }
    }

    const formRemainsActive =
      Boolean(formEl?.isConnected) && !formEl?.closest?.('[inert]');
    if (!unmounted && (keepOpen || !onCancel || formRemainsActive)) {
      await handoffFormFocus(
        [() => urlInputEl, () => submitButtonEl],
        focusGuard,
      );
    }
  }

  async function handleSubmit(event: Event) {
    event.preventDefault();
    if (formDisabled) return;

    if (!isPreviewing) {
      if (podcastSearchMode) {
        const trimmedQuery = podcastQuery.trim();
        if (!trimmedQuery) {
          feedError = 'Podcast search query is required';
          podcastQueryInvalid = true;
          await handoffFocus(
            [() => podcastSearchInputEl, () => submitButtonEl],
            { flush: tick },
          );
          return;
        }
        await requestPodcastSearch(trimmedQuery);
        return;
      }
      const targetUrl = feedUrl.trim();
      if (!targetUrl) {
        feedError = 'Feed URL is required';
        feedUrlInvalid = true;
        await handoffFocus([() => urlInputEl, () => submitButtonEl], {
          flush: tick,
        });
        return;
      }
      await requestFeedPreview(targetUrl);
      return;
    }

    if (selectedCount === 0) {
      feedError = candidates.every((candidate) => candidate.alreadySubscribed)
        ? candidates.length > 1
          ? 'You already follow every feed discovered at this URL.'
          : 'You already follow this feed.'
        : 'Select at least one feed to subscribe.';
      await handoffFocus(
        [
          () =>
            previewContainerEl?.querySelector<HTMLInputElement>(
              'input[type="checkbox"]:not(:disabled)',
            ),
          () => changeUrlButtonEl,
          () => cancelButtonEl,
        ],
        { flush: tick },
      );
      return;
    }

    await confirmSubscription();
  }

  async function resumeSubscribedFeed(candidate: {
    feedId?: string;
    title: string;
  }) {
    if (!candidate.feedId || formDisabled || resumingFeedId !== null) return;
    const focusGuard = captureFormFocusGuard();
    resumingFeedId = candidate.feedId;
    feedError = '';
    let resumed = false;
    try {
      const response = await fetchWithCsrf(`/api/feeds/${candidate.feedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
        timeoutMs: null,
      });
      if (response.status === 401) {
        await redirectToLoginOnUnauthorized();
        return;
      }
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!response.ok) {
        if (!unmounted) {
          feedError = payload?.error || 'Failed to resume feed';
        }
        return;
      }
      if (!unmounted) {
        candidates = candidates.map((entry) =>
          entry.feedId === candidate.feedId
            ? { ...entry, enabled: true, pollSuspendedReason: null }
            : entry,
        );
        podcastSearchResults = podcastSearchResults.map((entry) =>
          entry.feedId === candidate.feedId
            ? { ...entry, enabled: true, pollSuspendedReason: null }
            : entry,
        );
        resumed = true;
        addToast(`Resumed ${candidate.title}`, 'success');
      }
    } catch {
      if (!unmounted) {
        feedError =
          'Failed to resume feed. Check your connection and try again.';
      }
    } finally {
      if (!unmounted) {
        resumingFeedId = null;
      }
    }
    if (resumed && !unmounted) {
      const targetHref = `/feeds/${candidate.feedId}`;
      await handoffFormFocus(
        [
          () => {
            if (!formEl) return null;
            const links = Array.from(
              formEl.querySelectorAll<HTMLAnchorElement>('a'),
            );
            return (
              links.find((link) => link.getAttribute('href') === targetHref) ??
              null
            );
          },
          () => changeUrlButtonEl,
          () => submitButtonEl,
          () => urlInputEl,
          () => cancelButtonEl,
        ],
        focusGuard,
      );
    }
  }
</script>

{#snippet subscribedCandidateActions(candidate: {
  alreadySubscribed?: boolean;
  feedId?: string;
  enabled?: boolean;
  pollSuspendedReason?: string | null;
  title: string;
})}
  {#if candidate.alreadySubscribed && candidate.feedId}
    {const isPaused = $derived(candidate.enabled === false)}
    {const isSuspended = $derived(Boolean(candidate.pollSuspendedReason))}
    {const canResume = $derived(isPaused || isSuspended)}
    {const isResuming = $derived(resumingFeedId === candidate.feedId)}
    <div class="mt-2 flex flex-wrap items-center gap-2">
      {#if isPaused}
        <span
          class="rounded-none bg-[var(--fmm-surface-hover)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
        >
          Paused
        </span>
      {:else if isSuspended}
        <span
          class="rounded-none bg-[var(--fmm-warning-bg)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-warning-fg)]"
        >
          Suspended
        </span>
      {/if}
      <a
        href="/feeds/{candidate.feedId}"
        onclick={() => {
          onCancel?.();
        }}
        class="inline-flex items-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2 py-1 text-xs font-medium text-[var(--fmm-accent-fg)] transition hover:border-[var(--fmm-accent-border)] hover:bg-[var(--fmm-surface-active)] hover:text-primary-100"
      >
        Open feed
      </a>
      {#if canResume}
        <SpinnerButton
          baseClass="inline-flex items-center gap-1.5 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-2 py-1 text-xs font-medium text-[var(--fmm-warning-fg)] transition hover:border-warning-400/60 hover:bg-warning-500/25"
          spinnerClass="h-3 w-3 animate-spin"
          busy={isResuming}
          ariaDisabled={formDisabled || resumingFeedId !== null}
          label="Resume"
          busyLabel="Resuming…"
          onclick={() => void resumeSubscribedFeed(candidate)}
        />
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet candidateDetails(candidate: FeedPreviewCandidate)}
  <div
    class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--fmm-ink-secondary)]"
  >
    <span class="font-medium text-[var(--fmm-accent-fg)]">
      {formatWeeklyPostRate(candidate)}
    </span>
    {#if candidate.format === 'web_scrape' && candidate.matchedCount !== undefined}
      <span class="text-surface-500" aria-hidden="true">·</span>
      <span class="text-[var(--fmm-ink-muted)]">
        {candidate.totalItems} extracted ({candidate.matchedCount} matched)
      </span>
    {/if}
    <span class="text-surface-500" aria-hidden="true">·</span>
    <span class="text-[var(--fmm-ink-muted)]">
      {formatLatestPostSummary(candidate)}
    </span>
  </div>

  {#if candidate.isDormant}
    <div
      role="status"
      class="mt-2 flex items-start gap-2 rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-2.5 py-2 text-xs text-[var(--fmm-warning-fg)]"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        class="mt-0.5 shrink-0"
        aria-hidden="true"
      >
        <path
          d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"
        />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
      <span>{formatDormantReason(candidate)}</span>
    </div>
  {/if}

  {#if candidate.description}
    <p
      class="mt-2 line-clamp-2 text-xs leading-relaxed text-[var(--fmm-ink-muted)]"
    >
      {candidate.description}
    </p>
  {/if}

  {#if candidate.redirectedFromUrl}
    <p
      class="mt-1.5 truncate text-xs text-[var(--fmm-ink-muted)]"
      title="Redirected from {candidate.redirectedFromUrl}"
    >
      Redirected from
      <span class="text-[var(--fmm-ink-muted)]">
        {formatDisplaySiteUrl(candidate.redirectedFromUrl)}
      </span>
    </p>
  {/if}

  {#if candidate.siteUrl}
    <div class="mt-1.5 flex items-center gap-1.5 text-xs">
      <span class="text-[var(--fmm-ink-muted)]">Site:</span>
      <a
        href={candidate.siteUrl}
        target="_blank"
        rel="noopener noreferrer"
        class="inline-flex min-w-0 items-center gap-1 truncate text-[var(--fmm-accent-fg)] underline decoration-primary-400/40 underline-offset-2 hover:text-primary-200"
      >
        <span class="truncate">{formatDisplaySiteUrl(candidate.siteUrl)}</span>
        <span class="sr-only">(opens in new tab)</span>
      </a>
    </div>
  {/if}

  {#if Array.isArray(candidate.sampleItems) && candidate.sampleItems.length > 0}
    <div class="mt-2.5 border-t border-[var(--fmm-rule)] pt-2">
      <p
        class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
      >
        Recent headlines ({candidate.sampleItems.length})
      </p>
      <ul class="space-y-1">
        {#each candidate.sampleItems as item, itemIdx (`${candidate.url}-${itemIdx}`)}
          <li class="flex items-baseline justify-between gap-2 text-xs">
            {#if item.url}
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                class="min-w-0 flex-1 truncate text-[var(--fmm-ink)] hover:text-primary-300 hover:underline"
                title={item.title}
              >
                {item.title}
              </a>
            {:else}
              <span
                class="min-w-0 flex-1 truncate text-[var(--fmm-ink)]"
                title={item.title}
              >
                {item.title}
              </span>
            {/if}
            {#if item.publishedAt !== null}
              <span class="shrink-0 text-[11px] text-[var(--fmm-ink-muted)]">
                {formatPreviewPostDate(item.publishedAt)}
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/if}
{/snippet}

{#snippet authInput(
  field: 'auth_username' | 'auth_password' | 'cookie_header' | 'user_agent',
  idSuffix: string,
  name: string,
  label: string,
  maxlength: number,
  placeholder: string,
  getValue: () => string,
  setValue: (next: string) => void,
  getEl: () => HTMLInputElement | null,
  setEl: (el: HTMLInputElement | null) => void,
  type: 'text' | 'password' = 'text',
  autocomplete: 'off' | 'new-password' = 'off',
)}
  <label class="label block">
    <span
      class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
    >
      {label}
    </span>
    <input
      bind:this={getEl, setEl}
      id="{idPrefix}-{idSuffix}"
      {name}
      {type}
      {maxlength}
      bind:value={getValue, setValue}
      oninput={() => {
        feedError = '';
        authInvalidField = null;
      }}
      {placeholder}
      {autocomplete}
      class="input glass-input w-full text-sm"
      aria-invalid={authInvalidField === field ? 'true' : undefined}
      readonly={formDisabled}
      aria-disabled={formDisabled ? 'true' : undefined}
      onkeydown={(event) =>
        guardAriaDisabledKeydown(event, formDisabled, {
          keys: ['Enter'],
        })}
    />
  </label>
{/snippet}

<form
  bind:this={formEl}
  class="space-y-4"
  novalidate
  aria-busy={loading || undefined}
  aria-describedby={feedError &&
  !feedUrlInvalid &&
  !cssSelectorInvalid &&
  !removeSelectorInvalid
    ? `${idPrefix}-error`
    : postSaveError
      ? `${idPrefix}-post-save-status`
      : undefined}
  onsubmit={handleSubmit}
>
  {#if allowAddAnother && sessionAddedCount > 0 && !isPreviewing}
    <p
      role="status"
      class="rounded-none border border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] px-3 py-2 text-xs text-[var(--fmm-success-fg)]"
    >
      Added {sessionAddedCount} feed{sessionAddedCount === 1 ? '' : 's'} in this session.
      Enter another URL below or close when finished.
    </p>
  {/if}

  {#if isPreviewing}
    <section
      bind:this={previewContainerEl}
      aria-labelledby="{idPrefix}-preview-heading"
      class="space-y-3"
    >
      <div
        class="flex items-start justify-between gap-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2.5 text-xs text-[var(--fmm-ink-secondary)]"
      >
        <div class="min-w-0">
          <h2
            id="{idPrefix}-preview-heading"
            class="text-xs font-semibold text-[var(--fmm-ink)]"
          >
            {#if isMultiStream}
              Multiple feeds found ({candidates.length})
            {:else}
              Feed preview
            {/if}
          </h2>
          <p
            class="mt-0.5 truncate text-[var(--fmm-ink-muted)]"
            title={submittedSiteUrl}
          >
            {submittedSiteUrl}
          </p>
        </div>
        <button
          bind:this={changeUrlButtonEl}
          id="{idPrefix}-change-url"
          type="button"
          class="shrink-0 text-xs font-medium text-[var(--fmm-accent-fg)] underline underline-offset-2 hover:text-primary-200"
          aria-disabled={formDisabled}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, formDisabled)) return;
            void handleChangeUrl();
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
        >
          {podcastSearchMode ? 'Back to search' : 'Change URL'}
        </button>
      </div>

      {#if previewBlogrollUrl}
        <div
          class="flex flex-wrap items-center justify-between gap-2 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-3 py-2 text-xs text-[var(--fmm-ink-secondary)]"
        >
          <div class="min-w-0 flex-1">
            <p class="font-medium text-[var(--fmm-accent-fg)]">
              Blogroll discovered
            </p>
            <p
              class="truncate text-[11px] text-[var(--fmm-ink-muted)]"
              title={previewBlogrollUrl}
            >
              {formatDisplaySiteUrl(previewBlogrollUrl)}
            </p>
            {#if blogrollFollowNotice}
              <p
                class="mt-0.5 text-[11px] text-[var(--fmm-success-fg)]"
                role="status"
              >
                {blogrollFollowNotice}
              </p>
            {/if}
            {#if blogrollFollowError}
              <p
                class="mt-0.5 text-[11px] text-[var(--fmm-error-fg)]"
                role="alert"
              >
                {blogrollFollowError}
              </p>
            {/if}
          </div>
          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            <button
              bind:this={viewBlogrollButtonEl}
              id="{idPrefix}-view-blogroll"
              type="button"
              class="btn preset-tonal shrink-0 min-h-8 px-2.5 py-1 text-xs"
              aria-disabled={formDisabled || blogrollBusy || followingBlogroll}
              aria-busy={blogrollBusy}
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(
                    event,
                    formDisabled || blogrollBusy || followingBlogroll,
                  )
                ) {
                  return;
                }
                void handleInspectBlogroll(event.currentTarget);
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  formDisabled || blogrollBusy || followingBlogroll,
                )}
            >
              {blogrollBusy ? 'Loading blogroll…' : 'View blogroll'}
            </button>
            <button
              id="{idPrefix}-follow-blogroll"
              type="button"
              class="btn {blogrollFollowed
                ? 'preset-tonal'
                : 'preset-filled-primary-500'} shrink-0 min-h-8 px-2.5 py-1 text-xs"
              aria-disabled={formDisabled || blogrollBusy || followingBlogroll}
              aria-busy={followingBlogroll}
              onclick={(event) => {
                if (
                  guardAriaDisabledClick(
                    event,
                    formDisabled || blogrollBusy || followingBlogroll,
                  )
                ) {
                  return;
                }
                void handleFollowBlogroll();
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(
                  event,
                  formDisabled || blogrollBusy || followingBlogroll,
                )}
            >
              {followingBlogroll
                ? 'Following…'
                : blogrollFollowed
                  ? 'Following blogroll'
                  : 'Follow blogroll'}
            </button>
          </div>
        </div>
      {/if}

      {#if isMultiStream}
        <fieldset
          class="min-w-0 space-y-2"
          aria-busy={loading || undefined}
          aria-disabled={formDisabled ? 'true' : undefined}
        >
          <legend
            class="mb-1 flex w-full items-center justify-between text-xs font-medium text-[var(--fmm-ink-secondary)]"
          >
            <span>Select streams to follow</span>
            <span class="text-[var(--fmm-ink-muted)]">
              {selectedCount} selected
            </span>
          </legend>
          <div class="max-h-72 space-y-2.5 overflow-y-auto pr-1">
            {#each candidates as candidate, index (candidate.url)}
              {const isSelected = $derived(
                selectedCandidateUrls.includes(candidate.url),
              )}
              {const checkboxId = $derived(`${idPrefix}-candidate-${index}`)}
              <div
                class="rounded-none border p-3 transition {candidate.alreadySubscribed
                  ? 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)]'
                  : isSelected
                    ? 'border-primary-400/60 bg-[var(--fmm-surface-active)]'
                    : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] hover:border-[var(--fmm-rule)]'}"
              >
                <div class="flex items-start gap-2.5">
                  <input
                    id={checkboxId}
                    type="checkbox"
                    checked={isSelected && !candidate.alreadySubscribed}
                    onclick={handleGuardedCheckboxClick}
                    onkeydown={handleGuardedCheckboxKeydown}
                    onchange={(event) =>
                      toggleCandidateSelection(
                        candidate.url,
                        (event.currentTarget as HTMLInputElement).checked,
                      )}
                    class="mt-0.5 shrink-0 accent-primary-500"
                    disabled={Boolean(candidate.alreadySubscribed)}
                    aria-disabled={!candidate.alreadySubscribed && formDisabled
                      ? 'true'
                      : undefined}
                  />
                  <div class="min-w-0 flex-1">
                    <label
                      for={checkboxId}
                      class="flex flex-wrap items-center gap-1.5 {candidate.alreadySubscribed
                        ? 'cursor-default'
                        : 'cursor-pointer'}"
                    >
                      <span class="text-sm font-medium text-[var(--fmm-ink)]">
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
                      {#if candidate.alreadySubscribed}
                        <span
                          class="rounded-none bg-[var(--fmm-warning-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-warning-fg)]"
                        >
                          Subscribed
                        </span>
                      {:else}
                        <span
                          class="rounded-none bg-[var(--fmm-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--fmm-ink-muted)]"
                        >
                          Not subscribed
                        </span>
                      {/if}
                    </label>
                    <p
                      class="mt-0.5 truncate text-[11px] text-[var(--fmm-ink-muted)]"
                      title={candidate.url}
                    >
                      {candidate.url}
                    </p>
                    {@render subscribedCandidateActions(candidate)}
                    {@render candidateDetails(candidate)}
                  </div>
                </div>
              </div>
            {/each}
          </div>
        </fieldset>
        {#if allCandidatesSubscribed}
          <p
            class="rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-3 py-2 text-xs text-[var(--fmm-warning-fg)]"
            role="status"
          >
            You're already subscribed to every feed discovered at this URL.
            Choose a different URL to add another source.
          </p>
        {/if}
      {:else if singleCandidate}
        <div
          class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3.5"
        >
          <div class="flex flex-wrap items-center gap-1.5">
            <h3 class="text-sm font-semibold text-[var(--fmm-ink)]">
              {singleCandidate.title}
            </h3>
            <span
              class="rounded-none bg-[var(--fmm-surface-hover)] px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--fmm-ink-secondary)]"
            >
              {formatBadgeLabel(singleCandidate.format ?? singleCandidate.type)}
            </span>
            {#if singleCandidate.streamLabel}
              <span
                class="rounded-none bg-[var(--fmm-surface-active)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-accent-fg)]"
              >
                {singleCandidate.streamLabel}
              </span>
            {/if}
            {#if singleCandidate.alreadySubscribed}
              <span
                class="rounded-none bg-[var(--fmm-warning-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-warning-fg)]"
              >
                Subscribed
              </span>
            {:else}
              <span
                class="rounded-none bg-[var(--fmm-success-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-success-fg)]"
              >
                Not subscribed
              </span>
            {/if}
          </div>
          <p
            class="mt-0.5 truncate text-[11px] text-[var(--fmm-ink-muted)]"
            title={singleCandidate.url}
          >
            {singleCandidate.url}
          </p>
          {@render subscribedCandidateActions(singleCandidate)}
          {@render candidateDetails(singleCandidate)}
        </div>
      {/if}
    </section>
  {:else}
    {#if podcastSearchMode}
      <label class="label block">
        <span
          class="mb-1 block text-sm font-medium text-[var(--fmm-ink-secondary)]"
        >
          Podcast search
        </span>
        <input
          bind:this={podcastSearchInputEl}
          id="{idPrefix}-podcast-query"
          name="podcastQuery"
          type="search"
          maxlength={200}
          bind:value={podcastQuery}
          oninput={() => {
            feedError = '';
            postSaveError = '';
            podcastQueryInvalid = false;
            podcastSearchSubmittedQuery = '';
            podcastSearchResults = [];
          }}
          placeholder="e.g., Acquired, Hard Fork, 99% Invisible"
          autocomplete="off"
          class="input glass-input w-full"
          aria-invalid={podcastQueryInvalid ? 'true' : undefined}
          aria-describedby={podcastQueryInvalid && feedError
            ? `${idPrefix}-podcast-help ${idPrefix}-error`
            : `${idPrefix}-podcast-help`}
          required
          readonly={formDisabled}
          aria-disabled={formDisabled ? 'true' : undefined}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, formDisabled, { keys: ['Enter'] })}
        />
        <span
          id="{idPrefix}-podcast-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          Search Apple Podcasts by show title or host, then pick a show to
          preview its RSS feed.
        </span>
      </label>
    {:else}
      <label class="label block">
        <span
          class="mb-1 block text-sm font-medium text-[var(--fmm-ink-secondary)]"
        >
          Feed URL
        </span>
        <input
          bind:this={urlInputEl}
          id="{idPrefix}-url"
          name="feedUrl"
          type="text"
          inputmode="url"
          autocapitalize="none"
          spellcheck="false"
          bind:value={feedUrl}
          oninput={() => {
            feedError = '';
            postSaveError = '';
            feedUrlInvalid = false;
            offerWebScrapeFallback = false;
          }}
          placeholder={webScrapeMode
            ? 'https://example.com/changelog'
            : 'https://example.com/feed.xml'}
          autocomplete="url"
          class="input glass-input w-full"
          aria-invalid={feedUrlInvalid ? 'true' : undefined}
          aria-describedby={feedUrlInvalid && feedError
            ? `${idPrefix}-url-help ${idPrefix}-error`
            : `${idPrefix}-url-help`}
          required
          readonly={formDisabled}
          aria-disabled={formDisabled ? 'true' : undefined}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, formDisabled, { keys: ['Enter'] })}
        />
        <span
          id="{idPrefix}-url-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          {#if webScrapeMode}
            Enter the public web page URL and CSS selectors below to build a
            feed from plain HTML.
          {:else if compact}
            Works with RSS, Atom, JSON Feed, websites, YouTube, Reddit,
            Mastodon, or Bluesky.
          {:else}
            RSS, Atom, JSON Feed, website, GitHub, YouTube, Reddit (<code>
              r/topic
            </code>), Mastodon (<code>@user@domain</code>), Bluesky (<code>
              @handle.bsky.social
            </code>), <code>feed://</code>, or
            <code>https://user:pass@host/feed.xml</code> URLs work too.
          {/if}
        </span>
      </label>
    {/if}

    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
      <button
        id="{idPrefix}-web-scrape-toggle"
        type="button"
        class="text-xs font-medium text-[var(--fmm-accent-fg)] underline underline-offset-2 transition hover:text-primary-200"
        aria-pressed={webScrapeMode}
        aria-disabled={formDisabled}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, formDisabled)) return;
          webScrapeMode = !webScrapeMode;
          if (webScrapeMode) {
            podcastSearchMode = false;
          }
          offerWebScrapeFallback = false;
          feedError = '';
          podcastQueryInvalid = false;
          webScrapeInvalidField = null;
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
      >
        {webScrapeMode
          ? 'Use standard feed discovery instead'
          : 'No RSS feed? Create a feed from a web page'}
      </button>

      <button
        id="{idPrefix}-podcast-search-toggle"
        type="button"
        class="text-xs font-medium text-[var(--fmm-accent-fg)] underline underline-offset-2 transition hover:text-primary-200"
        aria-pressed={podcastSearchMode}
        aria-disabled={formDisabled}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, formDisabled)) return;
          void togglePodcastSearchMode();
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
      >
        {podcastSearchMode
          ? 'Enter a feed URL instead'
          : 'Search podcasts by title'}
      </button>
    </div>

    {#if podcastSearchMode && (podcastSearchResults.length > 0 || podcastSearchSubmittedQuery)}
      <section
        bind:this={podcastResultsContainerEl}
        aria-labelledby="{idPrefix}-podcast-results-heading"
        class="space-y-2.5"
      >
        {#if podcastSearchResults.length > 0}
          <div class="flex items-center justify-between gap-2">
            <h2
              id="{idPrefix}-podcast-results-heading"
              class="text-xs font-semibold text-[var(--fmm-ink)]"
            >
              Podcast results ({podcastSearchResults.length})
            </h2>
            <span class="text-[11px] text-[var(--fmm-ink-muted)]">
              Apple Podcasts directory
            </span>
          </div>
          <ul
            class="max-h-72 space-y-2 overflow-y-auto pr-1"
            aria-label="Podcast search results"
          >
            {#each podcastSearchResults as result (result.feedUrl)}
              {const isPreviewingThis = $derived(
                previewingPodcastFeedUrl === result.feedUrl,
              )}
              <li
                class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-2.5 transition hover:border-[var(--fmm-accent-border)]"
              >
                <div class="flex items-start gap-3">
                  {#if result.artworkUrl}
                    <img
                      src={result.artworkUrl}
                      alt=""
                      aria-hidden="true"
                      loading="lazy"
                      decoding="async"
                      class="h-12 w-12 shrink-0 rounded-none border border-[var(--fmm-rule)] object-cover"
                    />
                  {:else}
                    <div
                      aria-hidden="true"
                      class="flex h-12 w-12 shrink-0 items-center justify-center rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface-hover)] text-xs font-semibold text-[var(--fmm-ink-muted)]"
                    >
                      RSS
                    </div>
                  {/if}
                  <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span
                        class="truncate text-sm font-semibold text-[var(--fmm-ink)]"
                        title={result.title}
                      >
                        {result.title}
                      </span>
                      {#if result.genre}
                        <span
                          class="rounded-none bg-[var(--fmm-surface-hover)] px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--fmm-ink-secondary)]"
                        >
                          {result.genre}
                        </span>
                      {/if}
                      {#if result.alreadySubscribed}
                        <span
                          class="rounded-none bg-[var(--fmm-warning-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--fmm-warning-fg)]"
                        >
                          Subscribed
                        </span>
                      {/if}
                    </div>
                    {#if result.author}
                      <p
                        class="mt-0.5 truncate text-xs text-[var(--fmm-ink-secondary)]"
                        title={result.author}
                      >
                        {result.author}
                      </p>
                    {/if}
                    {#if result.alreadySubscribed}
                      {@render subscribedCandidateActions(result)}
                    {:else}
                      <div class="mt-2">
                        <SpinnerButton
                          baseClass="btn preset-tonal min-h-8 px-2.5 py-1 text-xs"
                          spinnerClass="h-3 w-3 animate-spin"
                          busy={isPreviewingThis}
                          ariaDisabled={formDisabled}
                          label="Preview feed"
                          busyLabel="Checking…"
                          onclick={() => void selectPodcastSearchResult(result)}
                        />
                      </div>
                    {/if}
                  </div>
                </div>
              </li>
            {/each}
          </ul>
        {:else}
          <div
            role="status"
            class="space-y-2 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2.5 text-xs text-[var(--fmm-ink-secondary)]"
          >
            <h2
              id="{idPrefix}-podcast-results-heading"
              class="font-semibold text-[var(--fmm-ink)]"
            >
              No podcasts found for "{podcastSearchSubmittedQuery}"
            </h2>
            <p class="text-[var(--fmm-ink-muted)]">
              Try a different show title or host name, or paste the podcast's
              RSS feed URL directly.
            </p>
            <div>
              <button
                id="{idPrefix}-podcast-empty-url-fallback"
                type="button"
                class="btn preset-tonal min-h-8 px-2.5 py-1 text-xs"
                aria-disabled={formDisabled}
                onclick={(event) => {
                  if (guardAriaDisabledClick(event, formDisabled)) return;
                  void switchToDirectUrlEntry();
                }}
                onkeydown={(event) =>
                  guardAriaDisabledKeydown(event, formDisabled)}
              >
                Enter a feed URL instead
              </button>
            </div>
          </div>
        {/if}
      </section>
    {/if}

    {#if webScrapeMode}
      <div
        id="{idPrefix}-web-scrape-fields"
        class="space-y-3 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] p-3"
      >
        <div>
          <p class="text-xs font-semibold text-[var(--fmm-accent-fg)]">
            Web page CSS selectors
          </p>
          <p class="mt-0.5 text-[11px] text-[var(--fmm-ink-muted)]">
            Select each item container on the page, then specify relative
            selectors for its title and link.
          </p>
        </div>

        <label class="label block">
          <span
            class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
          >
            Item selector <span class="text-[var(--fmm-error-fg)]">*</span>
          </span>
          <input
            bind:this={itemSelectorInputEl}
            id="{idPrefix}-item-selector"
            name="itemSelector"
            type="text"
            bind:value={itemSelector}
            oninput={() => {
              feedError = '';
              webScrapeInvalidField = null;
            }}
            placeholder="e.g., article, .changelog-entry, ul.posts > li"
            autocomplete="off"
            class="input glass-input w-full font-mono text-sm"
            aria-invalid={webScrapeInvalidField === 'item_selector'
              ? 'true'
              : undefined}
            required
            readonly={formDisabled}
            aria-disabled={formDisabled ? 'true' : undefined}
          />
        </label>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Title selector <span class="text-[var(--fmm-error-fg)]">*</span>
            </span>
            <input
              bind:this={titleSelectorInputEl}
              id="{idPrefix}-title-selector"
              name="titleSelector"
              type="text"
              bind:value={titleSelector}
              oninput={() => {
                feedError = '';
                webScrapeInvalidField = null;
              }}
              placeholder="e.g., h2, .entry-title"
              autocomplete="off"
              class="input glass-input w-full font-mono text-sm"
              aria-invalid={webScrapeInvalidField === 'title_selector'
                ? 'true'
                : undefined}
              required
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}
            />
          </label>

          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Link selector <span class="text-[var(--fmm-error-fg)]">*</span>
            </span>
            <input
              bind:this={linkSelectorInputEl}
              id="{idPrefix}-link-selector"
              name="linkSelector"
              type="text"
              bind:value={linkSelector}
              oninput={() => {
                feedError = '';
                webScrapeInvalidField = null;
              }}
              placeholder="e.g., a, h2 a"
              autocomplete="off"
              class="input glass-input w-full font-mono text-sm"
              aria-invalid={webScrapeInvalidField === 'link_selector'
                ? 'true'
                : undefined}
              required
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}
            />
          </label>
        </div>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Summary selector <span
                class="font-normal text-[var(--fmm-ink-muted)]"
              >
                (optional)
              </span>
            </span>
            <input
              bind:this={summarySelectorInputEl}
              id="{idPrefix}-summary-selector"
              name="summarySelector"
              type="text"
              bind:value={summarySelector}
              oninput={() => {
                feedError = '';
                webScrapeInvalidField = null;
              }}
              placeholder="e.g., p, .excerpt"
              autocomplete="off"
              class="input glass-input w-full font-mono text-sm"
              aria-invalid={webScrapeInvalidField === 'summary_selector'
                ? 'true'
                : undefined}
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}
            />
          </label>

          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Date selector <span
                class="font-normal text-[var(--fmm-ink-muted)]"
              >
                (optional)
              </span>
            </span>
            <input
              bind:this={dateSelectorInputEl}
              id="{idPrefix}-date-selector"
              name="dateSelector"
              type="text"
              bind:value={dateSelector}
              oninput={() => {
                feedError = '';
                webScrapeInvalidField = null;
              }}
              placeholder="e.g., time, .date"
              autocomplete="off"
              class="input glass-input w-full font-mono text-sm"
              aria-invalid={webScrapeInvalidField === 'date_selector'
                ? 'true'
                : undefined}
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}
            />
          </label>
        </div>
      </div>
    {/if}
  {/if}

  {#snippet advancedConfigurationControls()}
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <label class="label block">
        <span
          class="mb-1 block text-sm font-medium text-[var(--fmm-ink-secondary)]"
        >
          Feed title <span class="font-normal text-[var(--fmm-ink-muted)]">
            (optional)
          </span>
        </span>
        <input
          id="{idPrefix}-title"
          name="feedTitle"
          type="text"
          bind:value={feedTitle}
          placeholder={isMultiStream && selectedCount > 1
            ? 'Keep each stream title'
            : isPreviewing && selectedPrimaryCandidate?.title
              ? selectedPrimaryCandidate.title
              : "Use the feed's title"}
          autocomplete="off"
          class="input glass-input w-full"
          readonly={customTitleDisabled}
          aria-disabled={customTitleDisabled ? 'true' : undefined}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, customTitleDisabled, {
              keys: ['Enter'],
            })}
        />
      </label>

      <label class="label block">
        <span
          class="mb-1 block text-sm font-medium text-[var(--fmm-ink-secondary)]"
        >
          Category <span class="font-normal text-[var(--fmm-ink-muted)]">
            (optional)
          </span>
        </span>
        <input
          id="{idPrefix}-category"
          name="feedCategory"
          type="text"
          bind:value={feedCategory}
          placeholder="e.g. Tech, News, Releases"
          list="{idPrefix}-categories"
          autocomplete="off"
          class="input glass-input w-full"
          readonly={formDisabled}
          aria-disabled={formDisabled ? 'true' : undefined}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, formDisabled, { keys: ['Enter'] })}
        />
      </label>
    </div>

    <datalist id="{idPrefix}-categories">
      {#each uniqueCategories as category (category)}
        <option value={category}></option>
      {/each}
    </datalist>

    <div
      class={proxyAvailable
        ? 'grid grid-cols-1 gap-3 sm:grid-cols-2'
        : 'grid grid-cols-1 gap-3'}
    >
      <label class="label block">
        <span
          class="mb-1 block text-sm font-medium text-[var(--fmm-ink-secondary)]"
        >
          Open Mode Override
        </span>
        <select
          id="{idPrefix}-open-mode"
          name="openMode"
          class="select glass-input w-full"
          bind:value={openMode}
          aria-disabled={formDisabled ? 'true' : undefined}
          onmousedown={(event) => guardAriaDisabledClick(event, formDisabled)}
          onclick={(event) => guardAriaDisabledClick(event, formDisabled)}
          onkeydown={(event) =>
            guardAriaDisabledKeydown(event, formDisabled, {
              keys: SELECT_ACTIVATION_KEYS,
            })}
        >
          <option value="">Use Global Default</option>
          {#each ARTICLE_OPEN_MODES as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      </label>

      {#if proxyAvailable}
        <div class="flex flex-col justify-center gap-1.5 sm:pt-5">
          <button
            id="{idPrefix}-use-proxy"
            type="button"
            role="switch"
            aria-checked={useProxy}
            aria-describedby={useProxy && hasConfiguredSensitiveHeaders
              ? `${idPrefix}-use-proxy-help`
              : undefined}
            aria-disabled={formDisabled ? 'true' : undefined}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, formDisabled)) {
                return;
              }
              useProxy = !useProxy;
            }}
            onkeydown={(event) => {
              guardAriaDisabledKeydown(event, formDisabled);
            }}
            class="flex w-full cursor-pointer items-center justify-between gap-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-left transition hover:border-[var(--fmm-rule)]"
          >
            <span class="text-sm font-medium text-[var(--fmm-ink-secondary)]">
              Fetch through proxy
            </span>
            <span
              aria-hidden="true"
              class="inline-flex h-5 w-9 shrink-0 items-center rounded-none p-0.5 transition {useProxy
                ? 'bg-primary-500'
                : 'bg-[var(--fmm-surface-hover)]'}"
            >
              <span
                class="h-4 w-4 rounded-none bg-white shadow-xs transition-transform {useProxy
                  ? 'translate-x-4'
                  : 'translate-x-0'}"
              ></span>
            </span>
          </button>
          {#if useProxy && hasConfiguredSensitiveHeaders}
            <p
              id="{idPrefix}-use-proxy-help"
              class="text-[11px] text-[var(--fmm-warning-fg)]"
            >
              Direct requests are used automatically while Basic Auth or Cookie
              headers are configured so credentials are not stripped by the
              proxy.
            </p>
          {/if}
        </div>
      {/if}
    </div>

    <div
      class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)]"
    >
      <button
        id="{idPrefix}-extraction-toggle"
        type="button"
        class="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-[var(--fmm-ink-secondary)] transition hover:text-[var(--fmm-ink)]"
        aria-expanded={showExtractionOptions}
        aria-controls="{idPrefix}-extraction-options"
        aria-disabled={formDisabled}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, formDisabled)) return;
          showExtractionOptions = !showExtractionOptions;
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
      >
        <span class="flex items-center gap-2">
          <span>Full-text extraction</span>
          <span class="font-normal text-[var(--fmm-ink-muted)]">
            (optional)
          </span>
          {#if hasConfiguredExtraction}
            <span
              class="rounded-none bg-[var(--fmm-surface-active)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-accent-fg)]"
            >
              Configured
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
          class="shrink-0 transition-transform {showExtractionOptions
            ? 'rotate-180'
            : ''}"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {#if showExtractionOptions}
        <div
          id="{idPrefix}-extraction-options"
          class="space-y-3 border-t border-[var(--fmm-rule)] px-3 py-3"
        >
          <div class="space-y-1">
            <button
              id="{idPrefix}-fetch-full-text"
              type="button"
              role="switch"
              aria-checked={fetchFullText}
              aria-describedby="{idPrefix}-fetch-full-text-help"
              aria-disabled={formDisabled ? 'true' : undefined}
              onclick={(event) => {
                if (guardAriaDisabledClick(event, formDisabled)) return;
                fetchFullText = !fetchFullText;
              }}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, formDisabled)}
              class="flex w-full cursor-pointer items-center justify-between gap-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 py-2 text-left transition hover:border-[var(--fmm-rule)]"
            >
              <span class="text-sm font-medium text-[var(--fmm-ink-secondary)]">
                Fetch full text automatically
              </span>
              <span
                aria-hidden="true"
                class="inline-flex h-5 w-9 shrink-0 items-center rounded-none p-0.5 transition {fetchFullText
                  ? 'bg-primary-500'
                  : 'bg-[var(--fmm-surface-hover)]'}"
              >
                <span
                  class="h-4 w-4 rounded-none bg-white shadow-xs transition-transform {fetchFullText
                    ? 'translate-x-4'
                    : 'translate-x-0'}"
                ></span>
              </span>
            </button>
            <p
              id="{idPrefix}-fetch-full-text-help"
              class="text-xs text-[var(--fmm-ink-muted)]"
            >
              Queue background publisher extraction for summary-only articles.
            </p>
          </div>

          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              CSS selector
              <span class="font-normal text-[var(--fmm-ink-muted)]">
                (optional)
              </span>
            </span>
            <input
              bind:this={cssSelectorInputEl}
              id="{idPrefix}-css-selector"
              name="cssSelector"
              type="text"
              bind:value={cssSelector}
              oninput={() => {
                if (cssSelectorInvalid) {
                  feedError = '';
                  cssSelectorInvalid = false;
                }
              }}
              placeholder="e.g. article .post-body, .entry-content"
              autocomplete="off"
              spellcheck="false"
              class="input glass-input w-full font-mono text-sm"
              aria-invalid={cssSelectorInvalid ? 'true' : undefined}
              aria-describedby={cssSelectorInvalid
                ? `${idPrefix}-css-selector-help ${idPrefix}-error`
                : `${idPrefix}-css-selector-help`}
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, formDisabled, {
                  keys: ['Enter'],
                })}
            />
            <span
              id="{idPrefix}-css-selector-help"
              class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
            >
              Tried before Readability when extracting publisher pages.
            </span>
          </label>

          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Remove elements selector
              <span class="font-normal text-[var(--fmm-ink-muted)]">
                (optional)
              </span>
            </span>
            <input
              bind:this={removeSelectorInputEl}
              id="{idPrefix}-remove-selector"
              name="removeSelector"
              type="text"
              bind:value={removeSelector}
              oninput={() => {
                if (removeSelectorInvalid) {
                  feedError = '';
                  removeSelectorInvalid = false;
                }
              }}
              placeholder="e.g. .ads, #sidebar, .newsletter-signup"
              autocomplete="off"
              spellcheck="false"
              class="input glass-input w-full font-mono text-sm"
              aria-invalid={removeSelectorInvalid ? 'true' : undefined}
              aria-describedby={removeSelectorInvalid
                ? `${idPrefix}-remove-selector-help ${idPrefix}-error`
                : `${idPrefix}-remove-selector-help`}
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}
              onkeydown={(event) =>
                guardAriaDisabledKeydown(event, formDisabled, {
                  keys: ['Enter'],
                })}
            />
            <span
              id="{idPrefix}-remove-selector-help"
              class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
            >
              Stripped from extracted HTML before sanitization in both selector
              and Readability modes.
            </span>
          </label>
        </div>
      {/if}
    </div>

    <div
      class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)]"
    >
      <button
        type="button"
        class="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-[var(--fmm-ink-secondary)] transition hover:text-[var(--fmm-ink)]"
        aria-expanded={showAuthOptions}
        aria-controls="{idPrefix}-auth-options"
        aria-disabled={formDisabled}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, formDisabled)) return;
          showAuthOptions = !showAuthOptions;
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
      >
        <span class="flex items-center gap-2">
          <span>Authentication &amp; headers</span>
          <span class="font-normal text-[var(--fmm-ink-muted)]">
            (optional)
          </span>
          {#if hasConfiguredAuthOrHeaders}
            <span
              class="rounded-none bg-[var(--fmm-surface-active)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-accent-fg)]"
            >
              Configured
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
          class="shrink-0 transition-transform {showAuthOptions
            ? 'rotate-180'
            : ''}"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {#if showAuthOptions}
        <div
          id="{idPrefix}-auth-options"
          class="space-y-3 border-t border-[var(--fmm-rule)] px-3 py-3"
        >
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {@render authInput(
              'auth_username',
              'auth-username',
              'authUsername',
              'HTTP Username',
              256,
              'Optional username',
              () => authUsername,
              (next) => (authUsername = next),
              () => authUsernameInputEl,
              (el) => (authUsernameInputEl = el),
            )}

            {@render authInput(
              'auth_password',
              'auth-password',
              'authPassword',
              'HTTP Password',
              512,
              'Optional password',
              () => authPassword,
              (next) => (authPassword = next),
              () => authPasswordInputEl,
              (el) => (authPasswordInputEl = el),
              'password',
              'new-password',
            )}
          </div>

          {@render authInput(
            'cookie_header',
            'cookie-header',
            'cookieHeader',
            'Cookie header',
            4096,
            'e.g. session=...; subscriber=1',
            () => cookieHeader,
            (next) => (cookieHeader = next),
            () => cookieHeaderInputEl,
            (el) => (cookieHeaderInputEl = el),
            'password',
          )}

          <label class="label block">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Custom HTTP headers
            </span>
            <textarea
              bind:this={customHeadersInputEl}
              id="{idPrefix}-custom-headers"
              name="customHeaders"
              rows={3}
              maxlength={8192}
              bind:value={customHeaders}
              oninput={() => {
                feedError = '';
                authInvalidField = null;
              }}
              placeholder="Authorization: Bearer ...&#10;X-API-Key: ..."
              autocomplete="off"
              spellcheck={false}
              class="textarea glass-input w-full font-mono text-xs"
              aria-invalid={authInvalidField === 'custom_headers'
                ? 'true'
                : undefined}
              readonly={formDisabled}
              aria-disabled={formDisabled ? 'true' : undefined}></textarea>
            <span class="mt-1 block text-[11px] text-[var(--fmm-ink-muted)]">
              One <code>Name: Value</code> per line. Sent only to this feed's origin
              (never through proxies or cross-origin redirects).
            </span>
          </label>

          {@render authInput(
            'user_agent',
            'user-agent',
            'userAgent',
            'Custom User-Agent',
            512,
            'Use default Feed Me Maybe User-Agent',
            () => userAgent,
            (next) => (userAgent = next),
            () => userAgentInputEl,
            (el) => (userAgentInputEl = el),
          )}

          <p class="text-[11px] text-[var(--fmm-ink-muted)]">
            Passwords, cookies, and custom headers are encrypted at rest and
            never included in OPML exports.
          </p>
        </div>
      {/if}
    </div>
  {/snippet}

  {#if !allPreviewCandidatesSubscribed && (!podcastSearchMode || isPreviewing)}
    {#if compact}
      <div
        class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)]"
      >
        <button
          id="{idPrefix}-advanced-toggle"
          type="button"
          class="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-[var(--fmm-ink-secondary)] transition hover:text-[var(--fmm-ink)]"
          aria-expanded={showAdvancedOptions}
          aria-controls="{idPrefix}-advanced-options"
          aria-disabled={formDisabled}
          onclick={(event) => {
            if (guardAriaDisabledClick(event, formDisabled)) return;
            showAdvancedOptions = !showAdvancedOptions;
          }}
          onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
        >
          <span class="flex items-center gap-2">
            <span>Advanced options</span>
            {#if hasConfiguredAdvancedOptions}
              <span
                class="rounded-none bg-[var(--fmm-surface-active)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--fmm-accent-fg)]"
              >
                Configured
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
            class="shrink-0 transition-transform {showAdvancedOptions
              ? 'rotate-180'
              : ''}"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>

        {#if showAdvancedOptions}
          <div
            id="{idPrefix}-advanced-options"
            class="space-y-4 border-t border-[var(--fmm-rule)] px-3 py-3"
          >
            {@render advancedConfigurationControls()}
          </div>
        {/if}
      </div>
    {:else}
      {@render advancedConfigurationControls()}
    {/if}
  {/if}

  {#if allowAddAnother && !allPreviewCandidatesSubscribed}
    <label
      class="flex cursor-pointer items-center gap-2.5 text-xs text-[var(--fmm-ink-secondary)]"
    >
      <input
        id="{idPrefix}-add-another"
        type="checkbox"
        bind:checked={addAnother}
        onclick={handleGuardedCheckboxClick}
        onkeydown={handleGuardedCheckboxKeydown}
        class="accent-primary-500"
        aria-disabled={formDisabled ? 'true' : undefined}
      />
      <span>Add another feed after subscribing</span>
    </label>
  {/if}

  {#if postSaveError}
    <p
      id="{idPrefix}-post-save-status"
      class="rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-3 py-2 text-xs text-[var(--fmm-warning-fg)]"
      role="status"
    >
      {postSaveError}
    </p>
  {/if}

  {#if feedError}
    <div
      id="{idPrefix}-error"
      class="flex flex-col gap-2 px-3 py-2 text-sm"
      role="alert"
      style="background: color-mix(in oklch, var(--color-error-500) 10%, transparent); color: var(--fmm-error-fg); border: 1px solid color-mix(in oklch, var(--color-error-500) 20%, transparent); border-radius: 0;"
    >
      <div class="flex items-center gap-2">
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
          <circle cx="12" cy="12" r="10" /><line
            x1="12"
            y1="8"
            x2="12"
            y2="12"
          /><line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
        <span>{feedError}</span>
      </div>
      {#if offerWebScrapeFallback && !webScrapeMode && !isPreviewing}
        <div>
          <button
            id="{idPrefix}-offer-web-scrape"
            type="button"
            class="btn preset-tonal min-h-8 px-2.5 py-1 text-xs"
            onclick={() => void enableWebScrapeMode()}
          >
            Scrape this web page with CSS selectors
          </button>
        </div>
      {:else if podcastSearchMode && !isPreviewing}
        <div>
          <button
            id="{idPrefix}-podcast-error-url-fallback"
            type="button"
            class="btn preset-tonal min-h-8 px-2.5 py-1 text-xs"
            aria-disabled={formDisabled}
            onclick={(event) => {
              if (guardAriaDisabledClick(event, formDisabled)) return;
              void switchToDirectUrlEntry();
            }}
            onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
          >
            Enter a feed URL instead
          </button>
        </div>
      {/if}
    </div>
  {/if}

  <div
    class={onCancel || isPreviewing ? 'flex justify-end gap-3 pt-2' : 'flex'}
  >
    {#if onCancel || isPreviewing}
      <button
        bind:this={cancelButtonEl}
        id="{idPrefix}-cancel"
        type="button"
        class="btn preset-tonal min-h-11"
        aria-disabled={formDisabled}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, formDisabled)) return;
          void handleCancelAction();
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, formDisabled)}
      >
        {!isPreviewing && sessionAddedCount > 0 ? 'Done' : 'Cancel'}
      </button>
    {/if}
    {#if !allPreviewCandidatesSubscribed}
      <SpinnerButton
        bind:buttonEl={submitButtonEl}
        id="{idPrefix}-submit"
        type="submit"
        class={onCancel || isPreviewing ? '' : 'w-full'}
        busy={loading}
        disabled={formDisabled ||
          (isPreviewing
            ? selectedCount === 0
            : podcastSearchMode
              ? !podcastQuery.trim()
              : !feedUrl.trim())}
        label={confirmButtonLabel}
        busyLabel={isPreviewing
          ? submittingLabel
          : podcastSearchMode
            ? 'Searching podcasts...'
            : previewingLabel}
      />
    {/if}
  </div>
</form>

{#if !onInspectBlogroll}
  <OpmlImportPreviewModal
    open={opmlPreview !== null}
    preview={opmlPreview?.preview ?? null}
    busy={opmlPreviewBusy}
    sourceLabel={opmlPreview?.sourceLabel ?? ''}
    onConfirm={async (selectedFeedUrls) => {
      await opmlPreview?.confirm(selectedFeedUrls);
    }}
    onCancel={() => {
      opmlPreview?.cancel();
    }}
  />
{/if}
