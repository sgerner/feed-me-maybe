<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { getContext, tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { goto, refreshAll } from '$app/navigation';
  import { page } from '$app/state';
  import { SvelteSet } from 'svelte/reactivity';
  import { formatEmptyPickMessage } from '#lib/article-picker.ts';
  import { pickRandomArticle } from '#lib/client/article-picker.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import {
    createOfflineStreamReconciler,
    subscribePrivateDataCleared,
  } from '#lib/client/stream-offline-state.ts';
  import { readSessionFeedToken } from '#lib/client/feed-token-session.ts';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import SavedImportModal from '#lib/components/SavedImportModal.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import type { SavedImportResult } from '#lib/saved-import.ts';
  import {
    hasNormalizedArticleTag,
    normalizeArticleTagKey,
    normalizeArticleTagLabel,
    type UserTagSummary,
  } from '#lib/article-tags.ts';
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
    isArticleInProgress,
    OFFLINE_ARTICLES_CHANGED_EVENT,
    reconcileArticlesWithOfflineState,
    recordSettledOnlineSave,
    refreshOfflineArticleBodies,
    SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY,
    shouldIgnoreStaleOfflineFallback,
    type OfflineArticle,
    waitForInFlightOnlineSaves,
  } from '#lib/offline/index.ts';
  import {
    DEFAULT_OFFLINE_LIMITS,
    OFFLINE_CACHE_VERSION,
  } from '#lib/offline/types.ts';
  import { MAX_INITIAL_SUBSCRIBE_URL_LENGTH } from '#lib/share-target.ts';
  import {
    buildSyndicationUrl,
    buildTokensSettingsHref,
  } from '#lib/syndication.ts';
  import {
    closeDisclosureMenu,
    disclosureMenu,
  } from '#lib/utils/disclosure-menu.ts';
  import {
    createFocusGuard,
    findArticleCardAnchor,
    findElementById,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
    runWithFocusHandoff,
  } from '#lib/utils/focus.ts';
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
      inProgressOnly?: boolean;
      activeTag?: string;
      hasSavedArticles?: boolean;
      savedTags?: UserTagSummary[];
      allTags?: UserTagSummary[];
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
  let _snapshotCountDelta = $state(0);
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
  let activeInProgressOnly = $state(
    untrack(() =>
      data.inProgressOnly !== undefined
        ? Boolean(data.inProgressOnly)
        : page.url.searchParams.get('inProgress') === '1',
    ),
  );
  let activeSort = $state<ArticleSort>(
    untrack(() =>
      data.sort
        ? parseSavedArticleSort(data.sort)
        : parseSavedArticleSort(page.url.searchParams.get('sort')),
    ),
  );
  let activeTag = $state<string>(
    untrack(() =>
      data.activeTag !== undefined
        ? normalizeArticleTagLabel(data.activeTag)
        : normalizeArticleTagLabel(page.url.searchParams.get('tag') ?? ''),
    ),
  );
  let savedTags = $state<UserTagSummary[]>(
    untrack(() => (Array.isArray(data.savedTags) ? data.savedTags : [])),
  );
  let allTags = $state<UserTagSummary[]>(
    untrack(() => (Array.isArray(data.allTags) ? data.allTags : [])),
  );

  const currentUnreadOnly = $derived(activeUnreadOnly);
  const currentInProgressOnly = $derived(activeInProgressOnly);
  const currentSort = $derived<ArticleSort>(activeSort);
  const currentTag = $derived(activeTag);
  const currentTagKey = $derived(normalizeArticleTagKey(activeTag));
  const tagSuggestionLabels = $derived(allTags.map((item) => item.tag));

  function setSavedTag(nextTag: string | null): void {
    const next = new URL(page.url.href);
    const cleaned = nextTag ? normalizeArticleTagLabel(nextTag) : '';
    if (cleaned) {
      next.searchParams.set('tag', cleaned);
    } else {
      next.searchParams.delete('tag');
    }
    next.searchParams.delete('page');
    const target = `${next.pathname}${next.search}`;
    const current = `${page.url.pathname}${page.url.search}`;
    if (target !== current) {
      void goto(target, { replace: true, reset: false });
    }
  }

  async function refreshTagLists(): Promise<void> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }
    try {
      const [savedRes, allRes] = await Promise.all([
        fetch('/api/tags?saved=1'),
        fetch('/api/tags'),
      ]);
      if (savedRes.status === 401 || allRes.status === 401) {
        markSessionExpired();
        return;
      }
      if (savedRes.ok || allRes.ok) {
        clearSessionExpired();
      }
      if (savedRes.ok) {
        const body = (await savedRes.json()) as { tags?: UserTagSummary[] };
        if (Array.isArray(body.tags)) {
          savedTags = body.tags;
        }
      }
      if (allRes.ok) {
        const body = (await allRes.json()) as { tags?: UserTagSummary[] };
        if (Array.isArray(body.tags)) {
          allTags = body.tags;
        }
      }
    } catch {
      // Non-fatal: keep existing tag chips if offline.
    }
  }

  function handleArticleTagsChange(
    articleId: string,
    nextTags: string[],
  ): void {
    const updatedTags = [...nextTags];
    const existingEntry =
      articles.find((entry) => entry.id === articleId) ??
      liveServerSnapshot.find((entry) => entry.id === articleId);
    const updatedEntry = existingEntry
      ? { ...existingEntry, user_tags: updatedTags }
      : null;
    articles = articles.map((entry) =>
      entry.id === articleId ? { ...entry, user_tags: updatedTags } : entry,
    );
    liveServerSnapshot = liveServerSnapshot.map((entry) =>
      entry.id === articleId ? { ...entry, user_tags: updatedTags } : entry,
    );
    if (currentTagKey && !hasNormalizedArticleTag(updatedTags, currentTagKey)) {
      articles = articles.filter((entry) => entry.id !== articleId);
      applySnapshotCountDelta(-1);
    }
    if (
      typeof window !== 'undefined' &&
      !privateDataCleared &&
      updatedEntry &&
      !updatedEntry.local_only
    ) {
      const scope = shellFeedState?.getUserId() || userId;
      void cacheArticles(scope, [updatedEntry]).catch(() => undefined);
    }
    void refreshTagLists();
  }

  function setSavedFilter(nextFilter: 'all' | 'unread' | 'inProgress'): void {
    const next = new URL(page.url.href);
    if (nextFilter === 'unread') {
      next.searchParams.set('unread', '1');
      next.searchParams.delete('inProgress');
    } else if (nextFilter === 'inProgress') {
      next.searchParams.set('inProgress', '1');
      next.searchParams.delete('unread');
    } else {
      next.searchParams.delete('unread');
      next.searchParams.delete('inProgress');
    }
    next.searchParams.delete('page');
    const target = `${next.pathname}${next.search}`;
    const current = `${page.url.pathname}${page.url.search}`;
    if (target !== current) {
      void goto(target, { replace: true, reset: false });
    }
  }

  function setSavedSort(nextSort: ArticleSort): void {
    const next = new URL(page.url.href);
    if (nextSort === 'newest') {
      next.searchParams.delete('sort');
    } else {
      next.searchParams.set('sort', nextSort);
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
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );

  $effect(() => {
    if (typeof window === 'undefined') return;
    const syncOnlineState = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    const handleOffline = () => {
      browserOffline = true;
    };
    const handleOnline = () => {
      browserOffline = false;
    };
    syncOnlineState();
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  });

  const isOffline = $derived(
    (isFallbackPageData && !hasLiveSavedSnapshot) || browserOffline,
  );
  const effectiveSavedCount = $derived(
    hasLiveSavedSnapshot
      ? Math.max(0, baseSavedCount + _snapshotCountDelta, articles.length)
      : Math.max(
          0,
          data.totalArticles ?? data.articles.length,
          articles.length,
        ),
  );
  // Export always covers the whole library, but the count only covers the
  // filtered view, so zero matches falls back to the server's library check.
  const canExportSaved = $derived(
    !isOffline &&
      (effectiveSavedCount > 0 ||
        ((currentUnreadOnly ||
          currentInProgressOnly ||
          Boolean(currentTagKey)) &&
          data.hasSavedArticles === true)),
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
    if (currentInProgressOnly) {
      params.inProgress = '1';
    }
    if (currentTag) {
      params.tag = currentTag;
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

  function resetSnapshotState(): void {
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
    _snapshotCountDelta = 0;
    reconciledRemovedIds.clear();
    initialReconcileDone = false;
    baseSavedCount = 0;
    articles = [];
  }

  $effect(() => {
    // A private-data clear ends this view's session. Ignore late page data
    // until the reader mounts a new view.
    if (privateDataCleared) return;
    const urlUnread = page.url.searchParams.get('unread') === '1';
    const urlInProgress = page.url.searchParams.get('inProgress') === '1';
    const urlSort = parseSavedArticleSort(page.url.searchParams.get('sort'));
    const urlTag = normalizeArticleTagLabel(
      page.url.searchParams.get('tag') ?? '',
    );
    const incomingUnread = isFallbackPageData
      ? urlUnread
      : data.unreadOnly !== undefined
        ? Boolean(data.unreadOnly)
        : urlUnread;
    const incomingInProgress = isFallbackPageData
      ? urlInProgress
      : data.inProgressOnly !== undefined
        ? Boolean(data.inProgressOnly)
        : urlInProgress;
    const incomingSort = isFallbackPageData
      ? urlSort
      : data.sort
        ? parseSavedArticleSort(data.sort)
        : urlSort;
    const incomingTag = isFallbackPageData
      ? urlTag
      : data.activeTag !== undefined
        ? normalizeArticleTagLabel(data.activeTag)
        : urlTag;
    const incomingTagKey = normalizeArticleTagKey(incomingTag);
    if (isFallbackPageData && (hasLiveSavedSnapshot || articles.length > 0)) {
      const fallbackSort = data.sort
        ? parseSavedArticleSort(data.sort)
        : urlSort;
      if (fallbackSort !== urlSort) {
        return;
      }
    }
    const viewKey = `${incomingUnread}:${incomingInProgress}:${incomingSort}:${incomingTagKey}`;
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
    activeInProgressOnly = incomingInProgress;
    activeSort = incomingSort;
    activeTag = incomingTag;
    if (!isFallbackPageData) {
      if (Array.isArray(data.savedTags)) {
        savedTags = data.savedTags;
      }
      if (Array.isArray(data.allTags)) {
        allTags = data.allTags;
      }
    }
    if (loadedArticles === lastLoadedArticles && !viewChanged) return;
    lastLoadedArticles = loadedArticles;
    if (!isFallbackPageData) {
      if (
        viewChanged ||
        data.snapshotAt !== savedSnapshotAt ||
        data.snapshotRevision !== savedSnapshotRevision
      ) {
        savedSnapshotAt = data.snapshotAt;
        savedSnapshotRevision = data.snapshotRevision;
        _snapshotCountDelta = 0;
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
                (!incomingUnread || !item.read) &&
                (!incomingInProgress || isArticleInProgress(item)) &&
                (!incomingTagKey ||
                  hasNormalizedArticleTag(item.user_tags, incomingTagKey)),
            )
          : [];
      articles = [...loadedArticles, ...existingLocal];
      return;
    }
    resetSnapshotState();
  });

  function readFeedTokenCalloutDismissed(): boolean {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
      return false;
    }
    try {
      return (
        localStorage.getItem(SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY) ===
        '1'
      );
    } catch {
      return false;
    }
  }

  function writeFeedTokenCalloutDismissed(): void {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
      return;
    }
    try {
      localStorage.setItem(SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY, '1');
    } catch {
      // Ignore restricted localStorage errors.
    }
  }

  function clearFeedTokenCalloutDismissed(): void {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
      return;
    }
    try {
      localStorage.removeItem(SAVED_FEED_TOKEN_CALLOUT_DISMISSED_STORAGE_KEY);
    } catch {
      // Ignore restricted localStorage errors.
    }
  }

  $effect(() =>
    subscribePrivateDataCleared(() => {
      privateDataCleared = true;
      resetSnapshotState();
      cachedFeedToken = '';
      feedTokenCalloutDismissed = false;
      saveUrlInput = '';
      saveUrlFeedback = null;
      importModalOpen = false;
      clearFeedTokenCalloutDismissed();
    }),
  );

  function applySnapshotCountDelta(delta: number): void {
    _snapshotCountDelta += delta;
  }

  let cachedFeedToken = $state(readSessionFeedToken());
  let copiedSavedFeed = $state(false);
  let feedTokenCalloutDismissed = $state(readFeedTokenCalloutDismissed());
  let feedTokenCalloutEl = $state<HTMLElement | null>(null);
  let dismissFeedTokenButtonEl = $state<HTMLButtonElement | null>(null);
  let allFilterButtonEl = $state<HTMLButtonElement | null>(null);
  let getFeedUrlLinkEl = $state<HTMLAnchorElement | null>(null);
  let importTriggerEl = $state<HTMLButtonElement | null>(null);
  let importModalOpen = $state(false);
  let saveUrlInput = $state('');
  let saveUrlSubmitting = $state(false);
  let saveUrlFeedback = $state<{
    kind: 'success' | 'duplicate' | 'error';
    message: string;
    articleId?: string;
    articleTitle?: string;
  } | null>(null);
  let pickingArticle = $state(false);
  let savedPickTriggerEl = $state<HTMLElement | null>(null);
  let savedPickFeedback = $state<{
    kind: 'empty' | 'error';
    message: string;
  } | null>(null);

  function dismissSavedPickFeedback(): void {
    savedPickFeedback = null;
    savedPickTriggerEl?.focus();
  }

  $effect(() => {
    void currentUnreadOnly;
    void currentInProgressOnly;
    void currentTagKey;
    savedPickFeedback = null;
  });

  async function handlePickSavedArticle(
    options: {
      maxMinutes?: number;
    } = {},
  ): Promise<void> {
    if (pickingArticle) return;
    pickingArticle = true;
    savedPickFeedback = null;
    try {
      const scope = shellFeedState?.getUserId() || userId;
      const query = {
        scope: 'saved' as const,
        ...(options.maxMinutes !== undefined
          ? { maxMinutes: options.maxMinutes }
          : {}),
        ...(currentUnreadOnly ? { unread: true } : {}),
        ...(currentInProgressOnly ? { inProgress: true } : {}),
        ...(currentTag ? { tag: currentTag } : {}),
      };
      const startedAt = page.url.href;
      const result = await pickRandomArticle({
        ...query,
        userScope: scope,
        offline: isOffline,
      });
      // The reader moved on or changed filters while this was loading.
      if (page.url.href !== startedAt) return;
      if (result.article?.id) {
        await goto(`/articles/${encodeURIComponent(result.article.id)}`);
        return;
      }
      savedPickFeedback = {
        kind: result.error ? 'error' : 'empty',
        message: result.error ?? formatEmptyPickMessage(query),
      };
    } finally {
      pickingArticle = false;
    }
  }

  function handleOpenImportModal(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ): void {
    if (guardAriaDisabledClick(event, isOffline)) return;
    importModalOpen = true;
  }

  async function handleSavedImported(result: SavedImportResult): Promise<void> {
    clearSessionExpired();
    if (result.imported > 0 || result.alreadySaved > 0) {
      await refreshAll().catch(() => undefined);
      void refreshTagLists();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(OFFLINE_ARTICLES_CHANGED_EVENT));
      }
    }
  }

  async function handleSaveUrlSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saveUrlSubmitting) return;

    const trimmed = saveUrlInput.trim();
    if (!trimmed) {
      saveUrlFeedback = {
        kind: 'error',
        message: 'Enter a web page URL to save.',
      };
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      saveUrlFeedback = {
        kind: 'error',
        message: 'Saving a new URL requires an internet connection.',
      };
      return;
    }

    saveUrlSubmitting = true;
    saveUrlFeedback = null;
    try {
      const response = await fetchWithCsrf('/api/articles/save-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      const payload = (await response.json().catch(() => null)) as {
        article?: OfflineArticle;
        alreadyExisted?: boolean;
        serverRevision?: number;
        error?: string;
      } | null;

      if (response.status === 401) {
        markSessionExpired();
        saveUrlFeedback = {
          kind: 'error',
          message: 'Session expired — sign in again to save URLs.',
        };
        return;
      }

      if (response.ok) {
        clearSessionExpired();
      }

      if (!response.ok || !payload?.article) {
        saveUrlFeedback = {
          kind: 'error',
          message: payload?.error || 'Could not save this URL.',
        };
        return;
      }

      const savedArticle = payload.article;
      saveUrlInput = '';
      saveUrlFeedback = payload.alreadyExisted
        ? {
            kind: 'duplicate',
            message: 'Already in your library — moved to the top of Saved.',
            articleId: savedArticle.id,
            articleTitle: savedArticle.title,
          }
        : {
            kind: 'success',
            message: 'Saved web page.',
            articleId: savedArticle.id,
            articleTitle: savedArticle.title,
          };

      const scope = shellFeedState?.getUserId() || userId;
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
      await refreshAll().catch(() => undefined);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(OFFLINE_ARTICLES_CHANGED_EVENT));
      }
    } catch {
      saveUrlFeedback = {
        kind: 'error',
        message: 'Network error while saving this URL.',
      };
    } finally {
      saveUrlSubmitting = false;
    }
  }

  async function dismissFeedTokenCallout(
    trigger?: HTMLButtonElement | null,
  ): Promise<void> {
    const focusGuard = createFocusGuard([
      feedTokenCalloutEl,
      trigger ?? (() => dismissFeedTokenButtonEl),
    ]);
    await runWithFocusHandoff(
      () => {
        feedTokenCalloutDismissed = true;
        writeFeedTokenCalloutDismissed();
      },
      [
        () => {
          for (const item of articles) {
            const anchor = findArticleCardAnchor(item.id);
            if (anchor) return anchor;
          }
          return null;
        },
        () => allFilterButtonEl,
        () => getFeedUrlLinkEl,
        () => findElementById('main-content'),
      ],
      { guard: focusGuard, flush: tick },
    );
  }

  $effect(() => {
    if (typeof window === 'undefined') return;
    cachedFeedToken = readSessionFeedToken();
    feedTokenCalloutDismissed = readFeedTokenCalloutDismissed();
  });

  const savedFeedTokensHref = $derived(
    buildTokensSettingsHref({
      stream: 'saved',
      format: 'rss',
      tag: currentTag || null,
      unread: currentUnreadOnly,
      sort: currentSort !== 'newest' ? currentSort : null,
    }),
  );

  const savedFeedUrl = $derived(
    cachedFeedToken && !currentInProgressOnly
      ? buildSyndicationUrl(page.url.origin, {
          stream: 'saved',
          format: 'rss',
          tag: currentTag || null,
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
    if (currentInProgressOnly) {
      if (currentTag && sortLabel) {
        return `External RSS feeds export saved articles tagged #${currentTag} (In progress is a local filter). Open the builder with #${currentTag} and ${sortLabel} sort pre-filled.`;
      }
      if (currentTag) {
        return `External RSS feeds export saved articles tagged #${currentTag} (In progress is a local filter). Dismissing hides this notice.`;
      }
      if (sortLabel) {
        return `External RSS feeds export all saved articles (In progress is a local filter). Open the builder with ${sortLabel} sort pre-filled.`;
      }
      return 'External RSS feeds export all saved articles (In progress is a local filter). Dismissing hides this notice.';
    }
    if (currentTag) {
      if (currentUnreadOnly && sortLabel) {
        return `External RSS readers need a feed token. Open the builder with #${currentTag}, Unread, and ${sortLabel} filters pre-filled.`;
      }
      if (currentUnreadOnly) {
        return `External RSS readers need a feed token. Open the builder with #${currentTag} and Unread filters pre-filled.`;
      }
      if (sortLabel) {
        return `External RSS readers need a feed token. Open the builder with #${currentTag} and ${sortLabel} filters pre-filled.`;
      }
      return `External RSS readers need a feed token. Open the builder with #${currentTag} tag filter pre-filled.`;
    }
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
      !currentInProgressOnly &&
      !currentTagKey &&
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
    const inProgressFiltered = currentInProgressOnly;
    const tagFiltered = currentTagKey;
    const sortMode = currentSort;
    const isCanonicalAllNewest =
      !unreadFiltered &&
      !inProgressFiltered &&
      !tagFiltered &&
      sortMode === 'newest';
    const isFullSinglePage =
      isCanonicalAllNewest &&
      currentPage === 1 &&
      !currentHasMore &&
      currentTotalPages <= 1;
    const serverArticleIds = new Set(serverArticles.map((item) => item.id));
    const hasFullSavedIdList =
      !unreadFiltered &&
      !inProgressFiltered &&
      !tagFiltered &&
      currentPage === 1 &&
      Array.isArray(currentSavedArticleIds);
    let cancelled = false;

    const reconcileSavedView = createOfflineStreamReconciler({
      getCurrentArticles: () => untrack(() => articles),
      setArticles: (next) => {
        articles = next;
      },
      serverArticles,
      reconciledRemovedIds,
      applySnapshotCountDelta,
      reconcile: (candidateServerArticles) =>
        reconcileArticlesWithOfflineState(scope, candidateServerArticles, {
          savedOnly: true,
          unreadOnly: unreadFiltered,
          inProgressOnly: inProgressFiltered,
          includeRetainedSaved: currentPage === 1 && !tagFiltered,
          isFullSavedSnapshot: isFullSinglePage || hasFullSavedIdList,
          ...(hasFullSavedIdList
            ? { savedArticleIds: currentSavedArticleIds }
            : {}),
          snapshotAt,
          snapshotRevision,
        }),
      isCancelled: () => cancelled || privateDataCleared,
      filterReconciled: (rawReconciled) =>
        rawReconciled.filter(
          (item) =>
            !(item.local_only && serverArticleIds.has(item.id)) &&
            (!tagFiltered ||
              hasNormalizedArticleTag(item.user_tags, tagFiltered)),
        ),
    });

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

<div class="mx-auto max-w-4xl">
  <StreamHeader title="Saved">
    {#snippet actions()}
      <details
        data-saved-pick-menu
        class="relative"
        {@attach fromAction(disclosureMenu, () => ({
          groupSelector: '[data-saved-pick-menu], [data-saved-export-menu]',
        }))}
      >
        <summary
          bind:this={savedPickTriggerEl}
          data-saved-pick-trigger
          class="btn preset-tonal inline-flex h-9 list-none items-center gap-1.5 px-3 text-xs"
        >
          <span>Pick for me</span>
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
            <path d="m6 9 6 6 6-6" />
          </svg>
        </summary>
        <div
          data-saved-pick-options
          role="group"
          aria-label="Pick a saved article"
          class="absolute left-0 top-full z-40 mt-1 flex min-w-60 flex-col gap-0.5 border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] p-1 whitespace-nowrap shadow-md"
        >
          <button
            type="button"
            data-saved-pick-option="random"
            disabled={pickingArticle}
            class="flex w-full items-center justify-between gap-4 rounded-none px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)] disabled:opacity-50"
            onclick={(event) => {
              closeDisclosureMenu(event.currentTarget);
              void handlePickSavedArticle();
            }}
          >
            <span class="font-medium text-[var(--fmm-ink)]">Random saved</span>
            <span class="text-[11px] text-[var(--fmm-ink-muted)]">
              Any length
            </span>
          </button>
          <button
            type="button"
            data-saved-pick-option="quick-5"
            disabled={pickingArticle}
            class="flex w-full items-center justify-between gap-4 rounded-none px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)] disabled:opacity-50"
            onclick={(event) => {
              closeDisclosureMenu(event.currentTarget);
              void handlePickSavedArticle({ maxMinutes: 5 });
            }}
          >
            <span class="font-medium text-[var(--fmm-ink)]">Quick read</span>
            <span class="text-[11px] text-[var(--fmm-ink-muted)]">
              &lt;= 5 min
            </span>
          </button>
          <button
            type="button"
            data-saved-pick-option="medium-15"
            disabled={pickingArticle}
            class="flex w-full items-center justify-between gap-4 rounded-none px-3 py-2 text-left text-xs transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)] disabled:opacity-50"
            onclick={(event) => {
              closeDisclosureMenu(event.currentTarget);
              void handlePickSavedArticle({ maxMinutes: 15 });
            }}
          >
            <span class="font-medium text-[var(--fmm-ink)]">Medium read</span>
            <span class="text-[11px] text-[var(--fmm-ink-muted)]">
              &lt;= 15 min
            </span>
          </button>
          <div
            class="mt-1 border-t border-[var(--fmm-rule)] px-3 py-1.5 text-[11px] text-[var(--fmm-ink-muted)]"
          >
            Also available in Quick Jump (Cmd/Ctrl+K)
          </div>
        </div>
      </details>
      <a
        bind:this={getFeedUrlLinkEl}
        href={savedFeedTokensHref}
        data-get-saved-feed-url
        class="btn preset-tonal inline-flex h-9 items-center gap-1.5 px-3 text-xs no-underline"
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
        <span>
          {currentInProgressOnly
            ? currentTag
              ? `Saved #${currentTag} feed URL`
              : 'All saved feed URL'
            : 'Get feed URL'}
        </span>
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
      <button
        bind:this={importTriggerEl}
        type="button"
        data-saved-import-trigger
        aria-disabled={isOffline ? 'true' : undefined}
        class={`btn preset-tonal inline-flex h-9 items-center gap-1.5 px-3 text-xs ${isOffline ? 'opacity-65' : ''}`}
        onclick={handleOpenImportModal}
        onkeydown={(event) => guardAriaDisabledKeydown(event, isOffline)}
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
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" x2="12" y1="3" y2="15" />
        </svg>
        <span>Import</span>
      </button>
      {#if canExportSaved}
        <details
          data-saved-export-menu
          class="relative"
          {@attach fromAction(disclosureMenu, () => ({
            groupSelector: '[data-saved-pick-menu], [data-saved-export-menu]',
          }))}
        >
          <summary
            data-saved-export-trigger
            class="btn preset-tonal inline-flex h-9 list-none items-center gap-1.5 px-3 text-xs"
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
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" x2="12" y1="15" y2="3" />
            </svg>
            <span>Export</span>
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
              <path d="m6 9 6 6 6-6" />
            </svg>
          </summary>
          <div
            data-saved-export-options
            role="group"
            aria-label="Export saved articles"
            class="absolute left-0 top-full z-40 mt-1 flex min-w-44 flex-col gap-0.5 border border-[var(--fmm-rule-strong)] bg-[var(--fmm-surface)] p-1 whitespace-nowrap shadow-md sm:left-auto sm:right-0"
          >
            <a
              href="/api/saved/export?format=markdown"
              download="saved-articles.md"
              data-saved-export-link="markdown"
              class="flex w-full items-center rounded-none px-3 py-2 text-left text-xs font-medium text-[var(--fmm-ink)] no-underline transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)]"
              onclick={(event) =>
                closeDisclosureMenu(event.currentTarget, {
                  focusSummary: false,
                })}
            >
              Markdown (.md)
            </a>
            <a
              href="/api/saved/export?format=json"
              download="saved-articles.json"
              data-saved-export-link="json"
              class="flex w-full items-center rounded-none px-3 py-2 text-left text-xs font-medium text-[var(--fmm-ink)] no-underline transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)]"
              onclick={(event) =>
                closeDisclosureMenu(event.currentTarget, {
                  focusSummary: false,
                })}
            >
              JSON (.json)
            </a>
            <a
              href="/api/saved/export?format=html"
              download="saved-articles.html"
              data-saved-export-link="html"
              class="flex w-full items-center rounded-none px-3 py-2 text-left text-xs font-medium text-[var(--fmm-ink)] no-underline transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:bg-[var(--fmm-surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--fmm-focus-ring)]"
              onclick={(event) =>
                closeDisclosureMenu(event.currentTarget, {
                  focusSummary: false,
                })}
            >
              Netscape HTML (.html)
            </a>
          </div>
        </details>
      {:else}
        <span
          data-saved-export-trigger
          aria-disabled="true"
          class="btn preset-tonal inline-flex h-9 items-center gap-1.5 px-3 text-xs opacity-65"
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
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" x2="12" y1="15" y2="3" />
          </svg>
          <span>Export</span>
        </span>
      {/if}
      <a
        href="/search?q=is%3Asaved"
        class="btn preset-tonal inline-flex h-9 items-center px-3 text-xs no-underline"
      >
        Search saved
      </a>
    {/snippet}
  </StreamHeader>
  <div role="status">
    {#if savedPickFeedback}
      <div
        transition:slide={{ duration: 160 }}
        data-saved-pick-feedback={savedPickFeedback.kind}
        class={`mb-4 flex items-center justify-between gap-3 rounded-none border px-3.5 py-2 text-xs ${
          savedPickFeedback.kind === 'error'
            ? 'border-[var(--fmm-error-fg)]/30 bg-[var(--fmm-surface)] text-[var(--fmm-error-fg)]'
            : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-secondary)]'
        }`}
      >
        <span>{savedPickFeedback.message}</span>
        <button
          type="button"
          data-saved-pick-dismiss
          class="shrink-0 text-xs font-medium text-[var(--fmm-ink-muted)] hover:text-[var(--fmm-ink)]"
          aria-label="Dismiss picker status"
          onclick={dismissSavedPickFeedback}
        >
          Dismiss
        </button>
      </div>
    {/if}
  </div>
  <form
    data-save-url-form
    onsubmit={(event) => void handleSaveUrlSubmit(event)}
    class="mb-4 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3.5 py-2.5"
  >
    <div class="flex flex-wrap items-center gap-2">
      <label class="sr-only" for="save-page-url-input">Save web page URL</label>
      <input
        id="save-page-url-input"
        data-save-url-input
        type="url"
        inputmode="url"
        autocomplete="off"
        spellcheck="false"
        maxlength={MAX_INITIAL_SUBSCRIBE_URL_LENGTH}
        placeholder="Paste a web page URL to save (https://…)"
        bind:value={saveUrlInput}
        disabled={saveUrlSubmitting}
        class="h-9 min-w-[200px] flex-1 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-3 text-xs text-[var(--fmm-ink)] placeholder:text-[var(--fmm-ink-muted)] transition-colors focus:border-primary-400 focus:outline-none disabled:opacity-60"
      />
      <button
        type="submit"
        data-save-url-submit
        disabled={saveUrlSubmitting || !saveUrlInput.trim()}
        class="btn preset-filled-primary-500 h-9 shrink-0 px-3.5 text-xs font-medium disabled:opacity-50"
      >
        {saveUrlSubmitting ? 'Saving…' : 'Save URL'}
      </button>
    </div>
    {#if saveUrlFeedback}
      <div
        transition:slide={{ duration: 160 }}
        data-save-url-feedback={saveUrlFeedback.kind}
        role={saveUrlFeedback.kind === 'error' ? 'alert' : 'status'}
        aria-live="polite"
        class={`mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs ${
          saveUrlFeedback.kind === 'error'
            ? 'text-[var(--fmm-error-fg)]'
            : saveUrlFeedback.kind === 'duplicate'
              ? 'text-[var(--fmm-accent-fg)]'
              : 'text-[var(--fmm-success-fg)]'
        }`}
      >
        <span>{saveUrlFeedback.message}</span>
        {#if saveUrlFeedback.articleId}
          <a
            href={`/articles/${saveUrlFeedback.articleId}`}
            data-save-url-open-link
            class="font-medium underline underline-offset-2 hover:text-[var(--fmm-ink)]"
          >
            Open in reader
          </a>
        {/if}
      </div>
    {/if}
  </form>
  <FeedToolbar>
    <div class="feed-sort-tabs" role="group" aria-label="Filter saved articles">
      <button
        type="button"
        bind:this={allFilterButtonEl}
        class={[
          'feed-sort-tab',
          {
            'feed-sort-tab-active':
              !currentUnreadOnly && !currentInProgressOnly,
          },
        ]}
        aria-pressed={!currentUnreadOnly && !currentInProgressOnly}
        onclick={() => setSavedFilter('all')}
      >
        All
      </button>
      <button
        type="button"
        class={[
          'feed-sort-tab',
          {
            'feed-sort-tab-active': currentUnreadOnly && !currentInProgressOnly,
          },
        ]}
        aria-pressed={currentUnreadOnly && !currentInProgressOnly}
        onclick={() => setSavedFilter('unread')}
      >
        Unread
      </button>
      <button
        type="button"
        class={[
          'feed-sort-tab',
          { 'feed-sort-tab-active': currentInProgressOnly },
        ]}
        aria-pressed={currentInProgressOnly}
        onclick={() => setSavedFilter('inProgress')}
      >
        In progress
      </button>
    </div>
    {#snippet actions()}
      <select
        aria-label="Sort saved articles"
        data-saved-sort-select
        onchange={(event) =>
          setSavedSort(parseSavedArticleSort(event.currentTarget.value))}
        class="h-9 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] px-2.5 text-xs font-medium text-[var(--fmm-ink-secondary)] transition-colors hover:border-[var(--fmm-rule)] focus:border-primary-400 focus:outline-none"
      >
        <option value="newest" selected={currentSort === 'newest'}>
          Newest
        </option>
        <option value="ranked" selected={currentSort === 'ranked'}>
          Ranked
        </option>
        <option value="oldest" selected={currentSort === 'oldest'}>
          Oldest
        </option>
      </select>
    {/snippet}
  </FeedToolbar>
  {#if savedTags.length > 0 || currentTag}
    <div
      data-saved-tag-strip
      role="group"
      aria-label="Filter saved articles by tag"
      class="mb-4 flex flex-wrap items-center gap-1.5"
    >
      <button
        type="button"
        data-saved-tag-chip=""
        class={`inline-flex items-center rounded-none border px-2.5 py-1 text-xs font-medium transition-colors ${
          !currentTagKey
            ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
            : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-muted)] hover:border-[var(--fmm-rule)] hover:text-[var(--fmm-ink)]'
        }`}
        aria-pressed={!currentTagKey}
        onclick={() => setSavedTag(null)}
      >
        All tags
      </button>
      {#each savedTags as tagItem (tagItem.normalizedTag)}
        {const isActive = $derived(currentTagKey === tagItem.normalizedTag)}
        <button
          type="button"
          data-saved-tag-chip={tagItem.tag}
          class={`inline-flex items-center gap-1.5 rounded-none border px-2.5 py-1 text-xs font-medium transition-colors ${
            isActive
              ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
              : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-muted)] hover:border-[var(--fmm-rule)] hover:text-[var(--fmm-ink)]'
          }`}
          aria-pressed={isActive}
          onclick={() => setSavedTag(isActive ? null : tagItem.tag)}
        >
          <span>#{tagItem.tag}</span>
          <span class="text-[10px] opacity-75 tabular-nums">
            {tagItem.count}
          </span>
        </button>
      {/each}
      {#if currentTag && !savedTags.some((t) => t.normalizedTag === currentTagKey)}
        <button
          type="button"
          data-saved-tag-chip={currentTag}
          class="inline-flex items-center gap-1.5 rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2.5 py-1 text-xs font-medium text-[var(--fmm-accent-fg)] transition-colors"
          aria-pressed={true}
          onclick={() => setSavedTag(null)}
        >
          <span>#{currentTag}</span>
          <span aria-hidden="true">×</span>
        </button>
      {/if}
    </div>
  {/if}
  {#if !cachedFeedToken && !feedTokenCalloutDismissed}
    <section
      transition:slide={{ duration: 160 }}
      bind:this={feedTokenCalloutEl}
      aria-label="Feed token notice"
      data-saved-feed-token-callout
      class="fmm-callout mb-4 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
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
          class="shrink-0 text-[var(--fmm-ink-muted)]"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </svg>
        <p class="text-xs text-[var(--fmm-ink-secondary)]">
          {savedFeedCalloutText}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <a
          href={savedFeedTokensHref}
          class="btn preset-tonal h-8 px-3 text-xs no-underline"
        >
          Open Feed URL Builder
        </a>
        <button
          type="button"
          bind:this={dismissFeedTokenButtonEl}
          class="btn preset-tonal h-8 px-2.5 text-xs"
          onclick={(event) => void dismissFeedTokenCallout(event.currentTarget)}
        >
          Dismiss
        </button>
      </div>
    </section>
  {/if}
  {#key `${currentUnreadOnly}:${currentInProgressOnly}:${currentSort}:${currentTagKey}`}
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
      inProgressOnly={currentInProgressOnly}
      enableTagging={true}
      tagSuggestions={tagSuggestionLabels}
      onTagClick={(tag) => setSavedTag(tag)}
      onArticleTagsChange={handleArticleTagsChange}
      matchesArticleFilter={currentUnreadOnly ||
      currentInProgressOnly ||
      Boolean(currentTagKey)
        ? (item) =>
            Boolean(item.saved) &&
            (!currentUnreadOnly || !item.read) &&
            (!currentInProgressOnly || isArticleInProgress(item)) &&
            (!currentTagKey ||
              hasNormalizedArticleTag(item.user_tags, currentTagKey))
        : undefined}
      emptyTitle={currentTag
        ? `No saved articles tagged #${currentTag}`
        : currentInProgressOnly
          ? 'No in-progress saved articles'
          : currentUnreadOnly
            ? 'No unread saved articles'
            : 'No saved articles'}
      emptyMessage={currentTag
        ? 'Clear the tag filter or tag another saved article to see it here.'
        : currentInProgressOnly
          ? 'Start reading a saved article to track your progress here.'
          : currentUnreadOnly
            ? 'All saved bookmarks have been read.'
            : 'Save an article to read it later.'}
      emptyCtaHref={null}
    />
  {/key}
  <SavedImportModal
    open={importModalOpen}
    previouslyFocused={importTriggerEl}
    fallbackFocus={importTriggerEl}
    restoreFocus={true}
    onClose={() => {
      importModalOpen = false;
    }}
    onImported={handleSavedImported}
    onSessionExpired={() => markSessionExpired()}
  />
</div>

<style>
  [data-saved-export-menu] > summary::-webkit-details-marker {
    display: none;
  }
</style>
