<script lang="ts">
  import { tick } from 'svelte';
  import { SvelteURLSearchParams } from 'svelte/reactivity';
  import { goto, replaceState } from '$app/navigation';
  import { page as pageStore } from '$app/state';
  import ArticleList from '#lib/components/ArticleList.svelte';
  import PaginationControl from '#lib/components/PaginationControl.svelte';
  import StreamHeader from '#lib/components/StreamHeader.svelte';
  import FeedToolbar from '#lib/components/FeedToolbar.svelte';
  import ToggleButton from '#lib/components/ToggleButton.svelte';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findArticleCardAnchor,
    findElementById,
    focusElement,
    guardAriaDisabledClick,
    restorePaginationFocus,
  } from '#lib/utils/focus.ts';
  import { invalidateReaderCounts } from '#lib/client/triage.ts';
  import { getCachedArticles } from '#lib/offline/index.ts';
  import type { ReaderQueuePagination } from '#lib/reader-queue.ts';
  import {
    applyMatchCountDelta,
    buildSearchQuery as composeSearchQuery,
    findActiveSavedSearchId,
    isSavedSearchLoaded,
    parseSearchQuery,
    SEARCH_STATE_FILTERS,
    searchCachedArticles,
    SearchQueryError,
    splitPrimaryStateFilter,
    tokenizeSearchQuery,
    type SearchFeedMetadata,
    type SearchFilters,
    type SearchSort,
    type SearchStateFilter,
  } from '#lib/search-query.ts';

  type Article = {
    id: string;
    feed_id?: string | null;
    url: string;
    title: string;
    author?: string | null;
    summary?: string | null;
    image_url?: string | null;
    categories?: string | null;
    published_at?: number | null;
    fetched_at?: number | null;
    feed_title?: string | null;
    feed_title_highlight?: string | null;
    title_highlight?: string | null;
    summary_highlight?: string | null;
    content_highlight?: string | null;
    feed_category?: string | null;
    feed_open_mode?: string | null;
    feed_url?: string | null;
    feed_site_url?: string | null;
    saved?: boolean | null;
    read?: boolean | null;
    hidden?: boolean | null;
    thumbs_up?: boolean | null;
    thumbs_down?: boolean | null;
    rejected?: boolean | null;
  };

  type SavedSearchErrorField = 'name' | 'query' | 'sort' | 'form';

  type SavedSearchItem = {
    id: string;
    name: string;
    query: string;
    sort: SearchSort;
    pinned: boolean;
    unreadCount: number;
    totalCount: number;
    updatedAt?: number;
  };

  type SearchResponse = {
    articles?: Article[];
    total?: number;
    totalArticles?: number;
    nextCursor?: string | null;
    sort?: SearchSort;
  };

  const FILTERS = SEARCH_STATE_FILTERS;

  const SORT_OPTIONS: Array<{ value: SearchSort; label: string }> = [
    { value: 'relevance', label: 'Relevance' },
    { value: 'recent', label: 'Newest' },
  ];

  function normalizeSavedSearchItem(
    raw: Partial<SavedSearchItem>,
  ): SavedSearchItem {
    return {
      id: String(raw.id || ''),
      name: String(raw.name || ''),
      query: String(raw.query || ''),
      sort: raw.sort === 'recent' ? 'recent' : 'relevance',
      pinned: Boolean(raw.pinned),
      unreadCount: Number(raw.unreadCount ?? 0),
      totalCount: Number(raw.totalCount ?? 0),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
    };
  }

  function sortSavedSearches(items: SavedSearchItem[]): SavedSearchItem[] {
    return [...items].sort(
      (left, right) =>
        Number(right.pinned) - Number(left.pinned) ||
        left.name.toLowerCase().localeCompare(right.name.toLowerCase()) ||
        (right.updatedAt ?? 0) - (left.updatedAt ?? 0),
    );
  }

  function sortLabel(value: SearchSort): string {
    return value === 'recent' ? 'Newest' : 'Relevance';
  }

  const initialPinnedSearches = sortSavedSearches(
    (
      (pageStore.data.pinnedSearches as
        Partial<SavedSearchItem>[] | undefined) || []
    ).map(normalizeSavedSearchItem),
  );

  let query = $state('');
  let activeFilter = $state<SearchStateFilter>('all');
  let sort = $state<SearchSort>('relevance');
  let activeSearchQuery = $state('');
  let activeSearchSort = $state<SearchSort>('relevance');
  let preferredSort = $state<SearchSort>('relevance');
  let articles = $state<Article[]>([]);
  let total = $state(0);
  let nextCursor = $state<string | null>(null);
  let loading = $state(false);
  let loadingMore = $state(false);
  let searched = $state(false);
  let offlineResults = $state(false);
  let errorMessage = $state('');
  let loadMoreError = $state('');
  let statusAnnouncement = $state('');
  let savedSearches = $state<SavedSearchItem[]>(initialPinnedSearches);
  let showSaveSearch = $state(false);
  let savingSearch = $state(false);
  let pinningSavedSearchIds = $state<Record<string, boolean>>({});
  let showSavedSearchDetails = $state(initialPinnedSearches.length > 0);
  let autoExpandedSavedSearches = initialPinnedSearches.length > 0;
  let showFilters = $state(false);
  let saveSearchName = $state('');
  let savedSearchError = $state('');
  let savedSearchErrorId = $state<string | null>(null);
  let savedSearchErrorField = $state<SavedSearchErrorField | null>(null);
  let editingSavedSearchId = $state<string | null>(null);
  let editingSavedSearchName = $state('');
  let searchInputEl = $state<HTMLInputElement | null>(null);
  let saveSearchToggleEl = $state<HTMLButtonElement | null>(null);
  let saveSearchFormEl = $state<HTMLFormElement | null>(null);
  let saveSearchNameInputEl = $state<HTMLInputElement | null>(null);
  let loadMoreButtonEl = $state<HTMLButtonElement | null>(null);
  let editingSavedSearchQuery = $state('');
  let editingSavedSearchSort = $state<SearchSort>('relevance');
  let editingSavedSearchPinned = $state(false);
  let lastAppliedUrlSearch: string | null = null;
  let searchSequence = 0;
  let searchController: AbortController | null = null;
  let loadMoreController: AbortController | null = null;

  function layoutFeeds(): SearchFeedMetadata[] {
    return Array.isArray(pageStore.data.feeds)
      ? (pageStore.data.feeds as SearchFeedMetadata[])
      : [];
  }

  function toListArticle(article: Record<string, unknown>): Article {
    const feedId =
      (article.feedId as string | null) ??
      (article.feed_id as string | null) ??
      null;
    const fallbackFeed = feedId
      ? layoutFeeds().find((feed) => feed.id === feedId)
      : undefined;
    const isRejected = Boolean(
      article.rejected ?? article.thumbsDown ?? article.thumbs_down,
    );
    return {
      id: String(article.id),
      feed_id: feedId,
      url: String(article.url || ''),
      title: String(article.title || 'Untitled'),
      author: (article.author as string | null) ?? null,
      summary: (article.summary as string | null) ?? null,
      image_url:
        (article.imageUrl as string | null) ??
        (article.image_url as string | null) ??
        null,
      categories: (article.categories as string | null) ?? null,
      published_at:
        (article.publishedAt as number | null) ??
        (article.published_at as number | null) ??
        null,
      fetched_at:
        (article.fetchedAt as number | null) ??
        (article.fetched_at as number | null) ??
        null,
      feed_title:
        (article.feedTitle as string | null) ??
        (article.feed_title as string | null) ??
        fallbackFeed?.title ??
        null,
      feed_title_highlight:
        (article.feedTitleHighlight as string | null) ??
        (article.feed_title_highlight as string | null) ??
        null,
      title_highlight:
        (article.titleHighlight as string | null) ??
        (article.title_highlight as string | null) ??
        null,
      summary_highlight:
        (article.summaryHighlight as string | null) ??
        (article.summary_highlight as string | null) ??
        null,
      content_highlight:
        (article.contentHighlight as string | null) ??
        (article.content_highlight as string | null) ??
        null,
      feed_category:
        (article.feedCategory as string | null) ??
        (article.feed_category as string | null) ??
        fallbackFeed?.category ??
        null,
      feed_open_mode:
        (article.feedOpenMode as string | null) ??
        (article.feed_open_mode as string | null) ??
        null,
      feed_url:
        (article.feedUrl as string | null) ??
        (article.feed_url as string | null) ??
        fallbackFeed?.url ??
        null,
      feed_site_url:
        (article.feedSiteUrl as string | null) ??
        (article.feed_site_url as string | null) ??
        fallbackFeed?.site_url ??
        null,
      read: Boolean(article.read),
      saved: Boolean(article.saved),
      hidden: Boolean(article.hidden),
      thumbs_up: Boolean(article.thumbsUp ?? article.thumbs_up),
      thumbs_down: Boolean(
        article.thumbsDown ?? article.thumbs_down ?? isRejected,
      ),
      rejected: isRejected,
    };
  }

  const matchedFeeds = $derived.by(() => {
    const seen: Record<string, { id: string; title: string }> =
      Object.create(null);
    for (const article of articles) {
      const feedId = article.feed_id?.trim();
      if (!feedId || seen[feedId]) continue;
      seen[feedId] = {
        id: feedId,
        title: article.feed_title?.trim() || 'Feed',
      };
    }
    return Object.values(seen);
  });

  const activeSearchOrigin = $derived.by(() => {
    const params = new SvelteURLSearchParams();
    if (activeSearchQuery) params.set('q', activeSearchQuery);
    if (activeSearchSort === 'recent') params.set('sort', 'recent');
    return `/search${params.toString() ? `?${params}` : ''}`;
  });

  const searchQueuePagination = $derived<ReaderQueuePagination | null>(
    searched && !offlineResults
      ? {
          kind: 'search',
          nextCursor,
          query: activeSearchQuery,
          sort: activeSearchSort,
        }
      : null,
  );

  const activeParsedFilters = $derived.by<SearchFilters | null>(() => {
    if (!searched) return null;
    try {
      return parseSearchQuery(activeSearchQuery).filters;
    } catch {
      return null;
    }
  });

  const activeSearchFilter = $derived(
    splitPrimaryStateFilter(activeSearchQuery).primaryFilter,
  );

  function hasExplicitStateToken(raw: string): boolean {
    return tokenizeSearchQuery(raw).some(
      (token) =>
        !(token.startsWith('"') && token.endsWith('"')) && /^is:/i.test(token),
    );
  }

  function buildSearchQuery(): string {
    const trimmed = query.trim();
    if (hasExplicitStateToken(trimmed)) {
      return composeSearchQuery(trimmed, 'all');
    }
    return composeSearchQuery(trimmed, activeFilter);
  }

  function handleSearchFormSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (hasExplicitStateToken(query)) {
      const parsed = splitPrimaryStateFilter(query);
      query = parsed.textQuery;
      activeFilter = parsed.primaryFilter;
      if (parsed.primaryFilter !== 'all') {
        showFilters = true;
      }
    }
    void runSearch();
  }

  function handleSnapshotCountDelta(delta: number) {
    total = applyMatchCountDelta(total, delta);
  }

  async function responseError(
    response: Response,
    fallback: string,
  ): Promise<string> {
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (typeof payload.error === 'string' && payload.error.trim()) {
        return payload.error;
      }
    } catch {
      // Use the local fallback when the server response is not JSON.
    }
    return fallback;
  }

  async function syncSearchUrl(
    params: SvelteURLSearchParams,
    options: { sequence: number; offline: boolean },
  ) {
    if (options.sequence !== searchSequence) return;
    const queryString = params.toString();
    const target = `/search${queryString ? `?${queryString}` : ''}`;
    const current = `${pageStore.url.pathname}${pageStore.url.search}`;
    if (target !== current) {
      lastAppliedUrlSearch = queryString ? `?${queryString}` : '';
      try {
        if (
          options.offline ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          replaceState(target, {});
        } else {
          await goto(target, { replace: true, reset: false });
        }
      } catch {
        // Ignore URL sync errors when client navigation is interrupted.
      }
    }
  }

  async function runOfflineCachedSearch(options: {
    sequence: number;
    searchQuery: string;
    requestedSort: SearchSort;
    params: SvelteURLSearchParams;
    updateUrl: boolean;
  }) {
    const { sequence, searchQuery, requestedSort, params, updateUrl } = options;
    try {
      // Validate query syntax up front so malformed offline operator queries
      // surface the exact same validation message as online requests.
      parseSearchQuery(searchQuery);
      const cached = await getCachedArticles(
        String(pageStore.data.userId || 'admin'),
      ).catch(() => []);
      if (sequence !== searchSequence) return;

      const evaluated = searchCachedArticles(cached, {
        query: searchQuery,
        sort: requestedSort,
        feeds: layoutFeeds(),
      });
      articles = evaluated.articles.map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      offlineResults = true;
      activeSearchQuery = searchQuery;
      sort = evaluated.sort;
      activeSearchSort = evaluated.sort;
      total = articles.length;
      nextCursor = null;
      searched = true;
      showFilters = true;
      errorMessage = '';
      statusAnnouncement = articles.length
        ? `${total} ${total === 1 ? 'cached match' : 'cached matches'} found. Showing stories cached on this device.`
        : '0 cached matches found. Only stories cached on this device can be searched offline.';

      if (updateUrl) {
        await syncSearchUrl(params, { sequence, offline: true });
      }
    } catch (error) {
      if (sequence !== searchSequence) return;
      offlineResults = false;
      articles = [];
      total = 0;
      nextCursor = null;
      if (error instanceof SearchQueryError) {
        errorMessage = error.message;
        statusAnnouncement = error.message;
      } else {
        errorMessage = 'Search is unavailable right now.';
        statusAnnouncement = '';
      }
    }
  }

  function clearSavedSearchError() {
    savedSearchError = '';
    savedSearchErrorId = null;
    savedSearchErrorField = null;
  }

  async function savedSearchResponseError(
    response: Response,
    fallback: string,
  ): Promise<{ message: string; field: SavedSearchErrorField }> {
    try {
      const payload = (await response.json()) as {
        error?: unknown;
        field?: unknown;
      };
      const message =
        typeof payload.error === 'string' && payload.error.trim()
          ? payload.error
          : fallback;
      const field: SavedSearchErrorField =
        payload.field === 'name' ||
        payload.field === 'query' ||
        payload.field === 'sort'
          ? payload.field
          : 'form';
      return { message, field };
    } catch {
      return { message: fallback, field: 'form' };
    }
  }

  async function runSearch(updateUrl = true) {
    const sequence = ++searchSequence;
    searchController?.abort();
    loadMoreController?.abort();
    loadingMore = false;
    loadMoreError = '';
    const controller = new AbortController();
    searchController = controller;
    loading = true;
    errorMessage = '';
    statusAnnouncement = 'Searching your library.';

    const searchQuery = buildSearchQuery();
    const parsedSearch = splitPrimaryStateFilter(searchQuery);
    const searchText = parsedSearch.textQuery;
    const searchFilter = parsedSearch.primaryFilter;
    query = searchText;
    activeFilter = searchFilter;
    const requestedSort = preferredSort;
    if (!searchQuery) {
      articles = [];
      total = 0;
      nextCursor = null;
      searched = false;
      offlineResults = false;
      activeSearchQuery = '';
      activeSearchSort = requestedSort;
      sort = requestedSort;
      statusAnnouncement = '';
      searchController = null;
      loading = false;
      if (updateUrl) {
        const emptyParams = new SvelteURLSearchParams();
        if (requestedSort === 'recent') emptyParams.set('sort', 'recent');
        await syncSearchUrl(emptyParams, {
          sequence,
          offline:
            typeof navigator !== 'undefined' && navigator.onLine === false,
        });
      }
      return;
    }

    const params = new SvelteURLSearchParams();
    params.set('q', searchQuery);
    params.set('sort', requestedSort);

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      try {
        await runOfflineCachedSearch({
          sequence,
          searchQuery,
          requestedSort,
          params,
          updateUrl,
        });
      } finally {
        if (sequence === searchSequence) {
          searchController = null;
          loading = false;
        }
      }
      return;
    }

    let httpErrorMessage: string | null = null;
    try {
      const response = await fetch(`/api/search?${params.toString()}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12_000),
        ]),
      });
      if (!response.ok) {
        httpErrorMessage = await responseError(
          response,
          'Search is unavailable right now.',
        );
        throw new Error(httpErrorMessage);
      }

      const payload = (await response.json()) as SearchResponse;
      if (sequence !== searchSequence) return;
      offlineResults = false;
      sort =
        payload.sort === 'recent' || payload.sort === 'relevance'
          ? payload.sort
          : requestedSort;
      articles = (payload.articles || []).map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      activeSearchQuery = searchQuery;
      activeSearchSort = sort;
      total = payload.total ?? payload.totalArticles ?? articles.length;
      nextCursor = payload.nextCursor ?? null;
      searched = true;
      showFilters = true;
      statusAnnouncement = `${total} ${total === 1 ? 'match' : 'matches'} found.`;

      if (updateUrl) {
        await syncSearchUrl(params, { sequence, offline: false });
      }
    } catch {
      if (controller.signal.aborted || sequence !== searchSequence) return;
      if (httpErrorMessage === null) {
        await runOfflineCachedSearch({
          sequence,
          searchQuery,
          requestedSort,
          params,
          updateUrl,
        });
      } else {
        offlineResults = false;
        errorMessage = httpErrorMessage;
        articles = [];
        total = 0;
        nextCursor = null;
        statusAnnouncement = '';
      }
    } finally {
      if (sequence === searchSequence) {
        searchController = null;
        loading = false;
      }
    }
  }

  async function loadMoreSearch(trigger?: HTMLElement | null) {
    if (!nextCursor || loadingMore) return;
    const focusGuard = createFocusGuard(trigger ?? loadMoreButtonEl);
    const sequence = searchSequence;
    const cursor = nextCursor;
    const controller = new AbortController();
    loadMoreController = controller;
    loadingMore = true;
    loadMoreError = '';
    try {
      const params = new SvelteURLSearchParams({
        q: buildSearchQuery(),
        cursor,
        sort,
      });
      const response = await fetch(`/api/search?${params}`, {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12_000),
        ]),
      });
      if (!response.ok) {
        throw new Error(
          await responseError(response, 'Could not load more results.'),
        );
      }
      const payload = (await response.json()) as SearchResponse;
      if (sequence !== searchSequence) return;
      if (payload.sort === 'recent' || payload.sort === 'relevance') {
        sort = payload.sort;
      }
      const existingIds = new Set(articles.map((item) => item.id));
      const incoming = (payload.articles || []).map((article) =>
        toListArticle(article as unknown as Record<string, unknown>),
      );
      const deduped = incoming.filter((item) => !existingIds.has(item.id));
      const firstNewItemId = deduped[0]?.id ?? null;
      articles = [...articles, ...deduped];
      const lastItemId = articles[articles.length - 1]?.id ?? null;
      nextCursor = payload.nextCursor ?? null;
      statusAnnouncement = `Loaded more results. ${articles.length} articles shown.`;
      loadMoreController = null;
      loadingMore = false;
      await tick();
      restorePaginationFocus({
        guard: focusGuard,
        firstNewItemId,
        lastItemId,
        resolveItemAnchor: (id) => findArticleCardAnchor(id),
        paginationButton: () => loadMoreButtonEl,
        fallbackTarget: () => searchInputEl,
      });
    } catch (error) {
      if (controller.signal.aborted || sequence !== searchSequence) return;
      loadMoreError =
        error instanceof Error ? error.message : 'Could not load more results.';
      statusAnnouncement = '';
      loadMoreController = null;
      loadingMore = false;
      await tick();
      restorePaginationFocus({
        guard: focusGuard,
        failed: true,
        lastItemId: articles[articles.length - 1]?.id ?? null,
        resolveItemAnchor: (id) => findArticleCardAnchor(id),
        paginationButton: () => loadMoreButtonEl,
        fallbackTarget: () => searchInputEl,
      });
    } finally {
      if (sequence === searchSequence) {
        loadMoreController = null;
        loadingMore = false;
      }
    }
  }

  const loadedSavedSearchId = $derived(
    searched
      ? findActiveSavedSearchId(savedSearches, {
          query: activeSearchQuery,
          sort,
        })
      : null,
  );

  function isSavedSearchCurrentlyLoaded(
    candidate: Pick<SavedSearchItem, 'query' | 'sort'> & { id?: string },
  ): boolean {
    if (!searched) return false;
    if (
      candidate.id &&
      savedSearches.some((item) => item.id === candidate.id)
    ) {
      return loadedSavedSearchId === candidate.id;
    }
    return isSavedSearchLoaded(
      {
        id: candidate.id || '__candidate__',
        query: candidate.query,
        sort: candidate.sort,
      },
      { query: activeSearchQuery, sort },
      savedSearches,
    );
  }

  async function loadSavedSearches() {
    try {
      const response = await fetch('/api/searches');
      if (response.ok) {
        const payload = (await response.json()) as {
          searches?: Partial<SavedSearchItem>[];
        };
        const next = sortSavedSearches(
          (payload.searches || []).map(normalizeSavedSearchItem),
        );
        savedSearches = next;
        if (next.length > 0 && !autoExpandedSavedSearches) {
          showSavedSearchDetails = true;
          autoExpandedSavedSearches = true;
        }
      }
    } catch {
      // Saved searches are an enhancement; the main search remains available.
    }
  }

  async function saveCurrentSearch() {
    const name = saveSearchName.trim();
    const searchQuery = buildSearchQuery();
    if (savingSearch) return;
    if (!name) {
      savedSearchError = 'Enter a name for this saved search.';
      savedSearchErrorId = null;
      savedSearchErrorField = 'name';
      return;
    }
    if (!searchQuery) return;
    const focusGuard = createFocusGuard(saveSearchFormEl);
    savingSearch = true;
    clearSavedSearchError();
    try {
      const response = await fetchWithCsrf('/api/searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          query: searchQuery,
          sort,
          pinned: true,
        }),
      });
      if (!response.ok) {
        const failed = await savedSearchResponseError(
          response,
          'Could not save this search.',
        );
        savedSearchError = failed.message;
        savedSearchErrorId = null;
        savedSearchErrorField = failed.field;
        return;
      }
      const payload = (await response.json()) as {
        search?: Partial<SavedSearchItem>;
      };
      if (payload.search) {
        const created = normalizeSavedSearchItem(payload.search);
        savedSearches = sortSavedSearches([
          created,
          ...savedSearches.filter((item) => item.id !== created.id),
        ]);
        showSavedSearchDetails = true;
        autoExpandedSavedSearches = true;
        if (
          created.sort !== sort ||
          created.sort !== preferredSort ||
          pageStore.url.searchParams.get('sort') !== created.sort
        ) {
          preferredSort = created.sort;
          sort = created.sort;
          void runSearch(true);
        }
      }
      saveSearchName = '';
      showSaveSearch = false;
      clearSavedSearchError();
      statusAnnouncement = 'Search saved.';
      invalidateReaderCounts();
      savingSearch = false;
      await tick();
      focusGuard.restore([() => saveSearchToggleEl, () => searchInputEl]);
    } catch (error) {
      savedSearchError =
        error instanceof Error ? error.message : 'Could not save this search.';
      savedSearchErrorId = null;
      savedSearchErrorField = 'form';
    } finally {
      savingSearch = false;
    }
  }

  function beginEditSavedSearch(search: SavedSearchItem) {
    editingSavedSearchId = search.id;
    editingSavedSearchName = search.name;
    editingSavedSearchQuery = search.query;
    editingSavedSearchSort = search.sort;
    editingSavedSearchPinned = search.pinned;
    clearSavedSearchError();
    void tick().then(() =>
      focusElement(() => findElementById(`saved-search-name-${search.id}`)),
    );
  }

  async function cancelEditSavedSearch(id: string, origin?: unknown) {
    const focusGuard = createFocusGuard(origin);
    editingSavedSearchId = null;
    clearSavedSearchError();
    await tick();
    focusGuard.restore([
      () => findElementById(`saved-search-edit-${id}`),
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function updateSavedSearch(
    id: string,
    updates: {
      name?: string;
      query?: string;
      sort?: SearchSort;
      pinned?: boolean;
    },
  ): Promise<SavedSearchItem | null> {
    clearSavedSearchError();
    try {
      const response = await fetchWithCsrf('/api/searches', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...updates }),
      });
      if (!response.ok) {
        const failed = await savedSearchResponseError(
          response,
          'Could not update this saved search.',
        );
        savedSearchError = failed.message;
        savedSearchErrorId = id;
        savedSearchErrorField = failed.field;
        statusAnnouncement = '';
        return null;
      }
      const payload = (await response.json()) as {
        search?: Partial<SavedSearchItem>;
      };
      if (!payload.search)
        throw new Error('Saved search update was incomplete.');
      const updated = normalizeSavedSearchItem(payload.search);
      savedSearches = sortSavedSearches(
        savedSearches.map((search) => (search.id === id ? updated : search)),
      );
      clearSavedSearchError();
      statusAnnouncement = 'Saved search updated.';
      invalidateReaderCounts();
      return updated;
    } catch (error) {
      savedSearchError =
        error instanceof Error
          ? error.message
          : 'Could not update this saved search.';
      savedSearchErrorId = id;
      savedSearchErrorField = 'form';
      statusAnnouncement = '';
      return null;
    }
  }

  async function toggleSavedSearchPin(
    savedSearch: SavedSearchItem,
    trigger: HTMLButtonElement,
  ) {
    if (
      pinningSavedSearchIds[savedSearch.id] ||
      trigger.getAttribute('aria-disabled') === 'true'
    ) {
      return;
    }
    const focusGuard = createFocusGuard(trigger);
    pinningSavedSearchIds = {
      ...pinningSavedSearchIds,
      [savedSearch.id]: true,
    };
    try {
      await updateSavedSearch(savedSearch.id, {
        pinned: !savedSearch.pinned,
      });
    } finally {
      const nextPinning = { ...pinningSavedSearchIds };
      delete nextPinning[savedSearch.id];
      pinningSavedSearchIds = nextPinning;
    }
    await tick();
    focusGuard.restore([
      () => findElementById(`saved-search-pin-${savedSearch.id}`),
      () => searchInputEl,
    ]);
  }

  async function saveEditedSavedSearch(
    event: SubmitEvent,
    previous: SavedSearchItem,
  ) {
    event.preventDefault();
    const name = editingSavedSearchName.trim();
    const nextQuery = editingSavedSearchQuery.trim();
    if (!name) {
      savedSearchError = 'Enter a name for this saved search.';
      savedSearchErrorId = previous.id;
      savedSearchErrorField = 'name';
      return;
    }
    if (!nextQuery) {
      savedSearchError = 'Enter a search word or supported filter.';
      savedSearchErrorId = previous.id;
      savedSearchErrorField = 'query';
      return;
    }
    const wasLoaded = isSavedSearchCurrentlyLoaded(previous);
    const updated = await updateSavedSearch(previous.id, {
      name,
      query: nextQuery,
      sort: editingSavedSearchSort,
      pinned: editingSavedSearchPinned,
    });
    if (updated) {
      editingSavedSearchId = null;
      if (
        wasLoaded ||
        previous.query !== updated.query ||
        previous.sort !== updated.sort
      ) {
        loadSavedSearch(updated);
      }
      await tick();
      document.getElementById(`saved-search-edit-${previous.id}`)?.focus();
    }
  }

  async function deleteSavedSearch(id: string, name: string) {
    if (!confirm(`Delete the saved search “${name}”?`)) return;
    const index = savedSearches.findIndex((search) => search.id === id);
    clearSavedSearchError();
    try {
      const response = await fetchWithCsrf('/api/searches', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) {
        const failed = await savedSearchResponseError(
          response,
          'Could not delete this saved search.',
        );
        savedSearchError = failed.message;
        savedSearchErrorId = id;
        savedSearchErrorField = failed.field;
        statusAnnouncement = '';
        return;
      }
      savedSearches = savedSearches.filter((search) => search.id !== id);
      if (editingSavedSearchId === id) {
        editingSavedSearchId = null;
      }
      clearSavedSearchError();
      statusAnnouncement = 'Saved search deleted.';
      invalidateReaderCounts();
      await tick();
      const openButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          '[data-saved-search-open]',
        ),
      );
      (
        openButtons[Math.min(index, openButtons.length - 1)] ||
        document.getElementById('search-query')
      )?.focus();
    } catch (error) {
      savedSearchError =
        error instanceof Error
          ? error.message
          : 'Could not delete this saved search.';
      savedSearchErrorId = id;
      savedSearchErrorField = 'form';
      statusAnnouncement = '';
    }
  }

  function loadSavedSearch(search: Pick<SavedSearchItem, 'query' | 'sort'>) {
    const parsed = splitPrimaryStateFilter(search.query);
    query = parsed.textQuery;
    activeFilter = parsed.primaryFilter;
    preferredSort = search.sort;
    sort = search.sort;
    showFilters = parsed.primaryFilter !== 'all' || showFilters;
    void runSearch();
  }

  function applyFilter(value: SearchStateFilter) {
    query = splitPrimaryStateFilter(query).textQuery;
    activeFilter = value;
    showFilters = true;
    void runSearch();
  }

  function applySort(nextSort: SearchSort) {
    preferredSort = nextSort;
    sort = nextSort;
    if (searched || buildSearchQuery()) {
      void runSearch();
    }
  }

  $effect(() => {
    const url = pageStore.url;
    if (url.pathname !== '/search') {
      searchSequence += 1;
      searchController?.abort();
      loadMoreController?.abort();
      loading = false;
      loadingMore = false;
      return;
    }
    const urlSearch = url.search;
    if (lastAppliedUrlSearch === urlSearch) return;
    lastAppliedUrlSearch = urlSearch;

    const urlSort: SearchSort =
      url.searchParams.get('sort') === 'recent' ? 'recent' : 'relevance';

    if (!url.searchParams.has('q')) {
      searchSequence += 1;
      searchController?.abort();
      loadMoreController?.abort();
      loading = false;
      loadingMore = false;
      query = '';
      activeFilter = 'all';
      preferredSort = urlSort;
      sort = urlSort;
      activeSearchQuery = '';
      activeSearchSort = urlSort;
      articles = [];
      total = 0;
      nextCursor = null;
      searched = false;
      offlineResults = false;
      errorMessage = '';
      loadMoreError = '';
      statusAnnouncement = '';
      return;
    }

    const initialQuery = url.searchParams.get('q') || '';
    const parsed = splitPrimaryStateFilter(initialQuery);
    const nextQuery = parsed.textQuery;
    const nextFilter = parsed.primaryFilter;

    if (
      nextQuery === query &&
      nextFilter === activeFilter &&
      urlSort === preferredSort &&
      searched
    ) {
      return;
    }
    query = nextQuery;
    activeFilter = nextFilter;
    preferredSort = urlSort;
    sort = urlSort;
    showFilters = nextFilter !== 'all' || showFilters;
    void runSearch(false);
  });

  $effect(() => {
    void pageStore.data.pinnedSearches;
    void loadSavedSearches();
  });

  async function dismissSaveSearchForm(origin?: unknown) {
    const focusGuard = createFocusGuard(
      origin ?? [() => saveSearchFormEl, () => saveSearchToggleEl],
    );
    showSaveSearch = false;
    clearSavedSearchError();
    await tick();
    focusGuard.restore([
      () => saveSearchToggleEl ?? findElementById('save-search-toggle'),
      () => searchInputEl ?? findElementById('search-query'),
    ]);
  }

  async function toggleSaveSearchForm() {
    if (showSaveSearch) {
      await dismissSaveSearchForm(saveSearchToggleEl);
      return;
    }
    showSavedSearchDetails = true;
    showSaveSearch = true;
    await tick();
    if (!showSaveSearch) return;
    focusElement(
      () => saveSearchNameInputEl ?? findElementById('saved-search-name'),
    );
  }

  $effect(() => {
    if (!showSavedSearchDetails) {
      showSaveSearch = false;
      clearSavedSearchError();
    }
  });
</script>

<svelte:head>
  <title>Search · Feed Me Maybe</title>
  <meta
    name="description"
    content="Search every story in your personal reading library."
  />
</svelte:head>

<div class="mx-auto max-w-7xl">
  <p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {statusAnnouncement}
  </p>
  <StreamHeader
    eyebrow="Search your library"
    title="Search"
    subtitle="Find stories by title, source, summary, or full article text."
  >
    {#snippet badges()}
      <details class="mt-3 max-w-2xl text-sm text-surface-300">
        <summary class="cursor-pointer text-primary-300">Search tips</summary>
        <p class="mt-2 leading-relaxed">
          Add filters such as
          <code class="rounded bg-white/10 px-1.5 py-0.5 text-primary-300"
            >is:unread</code
          >
          or
          <code class="rounded bg-white/10 px-1.5 py-0.5 text-primary-300"
            >after:2026-01-01</code
          >. You can also use a source name or ordinary words.
        </p>
      </details>
    {/snippet}
  </StreamHeader>

  <form class="mb-5" onsubmit={handleSearchFormSubmit}>
    <div class="relative block">
      <label class="sr-only" for="search-query">Search your library</label>
      <svg
        class="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-primary-300"
        xmlns="http://www.w3.org/2000/svg"
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        ><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg
      >
      <input
        id="search-query"
        bind:this={searchInputEl}
        class="input glass-input h-14 w-full pl-12 pr-28 text-base md:text-lg"
        type="search"
        bind:value={query}
        placeholder="Search stories, sources, or filters"
        autocomplete="off"
      />
      <button
        class="btn preset-filled-primary-500 absolute right-2 top-2 h-10"
        type="submit"
        disabled={loading}>{loading ? 'Searching…' : 'Search'}</button
      >
    </div>
  </form>

  <FeedToolbar>
    <div class="feed-sort-tabs" role="group" aria-label="Sort search results">
      {#each SORT_OPTIONS as option (option.value)}
        <button
          type="button"
          class="feed-sort-tab"
          class:feed-sort-tab-active={sort === option.value}
          aria-pressed={sort === option.value}
          onclick={() => applySort(option.value)}>{option.label}</button
        >
      {/each}
    </div>
    <button
      type="button"
      class="btn preset-tonal h-9 px-3 text-xs"
      aria-expanded={showFilters}
      aria-controls="search-filter-group"
      onclick={() => (showFilters = !showFilters)}
      >{showFilters
        ? 'Hide filters'
        : 'Show filters'}{#if activeFilter !== 'all'}
        <span class="ml-1 text-primary-300"
          >· {FILTERS.find((filter) => filter.value === activeFilter)
            ?.label}</span
        >{/if}</button
    >
    {#snippet actions()}
      {#if searched}
        <span class="text-xs text-surface-400"
          >{total}
          {offlineResults
            ? total === 1
              ? 'cached match'
              : 'cached matches'
            : total === 1
              ? 'match'
              : 'matches'}</span
        >
        {#if buildSearchQuery()}
          <button
            id="save-search-toggle"
            bind:this={saveSearchToggleEl}
            type="button"
            class="btn preset-tonal h-9 px-3 text-xs"
            aria-expanded={showSaveSearch}
            aria-controls="save-search-form"
            onclick={() => void toggleSaveSearchForm()}
            use:escapeDismiss={{
              enabled: showSaveSearch,
              onEscape: (node) => void dismissSaveSearchForm(node),
            }}>Save search</button
          >
        {/if}
      {/if}
    {/snippet}
    {#snippet filters()}
      <div
        id="search-filter-group"
        class={showFilters ? 'flex flex-wrap items-center gap-2' : 'hidden'}
        role="group"
        aria-label="Search filters"
        hidden={!showFilters}
      >
        {#each FILTERS as filter (filter.value)}
          <button
            type="button"
            class="rounded-full border px-3 py-1.5 text-xs font-semibold transition {activeFilter ===
            filter.value
              ? 'border-primary-400/40 bg-primary-500/15 text-primary-200'
              : 'border-white/10 bg-white/5 text-surface-300 hover:border-white/20 hover:text-surface-200'}"
            aria-pressed={activeFilter === filter.value}
            onclick={() => applyFilter(filter.value)}>{filter.label}</button
          >
        {/each}
      </div>
    {/snippet}
  </FeedToolbar>

  {#if savedSearches.length > 0 || showSaveSearch || showSavedSearchDetails}
    <details
      class="mb-8 rounded-sm border border-white/10 bg-white/[0.03] p-4"
      aria-label="Saved searches"
      bind:open={showSavedSearchDetails}
    >
      <summary class="cursor-pointer text-sm font-semibold text-surface-100">
        Saved searches{#if savedSearches.length > 0}
          <span class="ml-1 text-xs font-normal text-surface-300"
            >({savedSearches.length})</span
          >{/if}
      </summary>
      <div class="mt-3 flex flex-wrap items-center justify-between gap-3">
        <form
          id="save-search-form"
          bind:this={saveSearchFormEl}
          class="flex w-full gap-2 sm:w-auto"
          hidden={!showSaveSearch}
          use:escapeDismiss={{
            enabled: showSaveSearch,
            onEscape: (node) => void dismissSaveSearchForm(node),
          }}
          onsubmit={(event) => {
            event.preventDefault();
            void saveCurrentSearch();
          }}
        >
          <label class="sr-only" for="saved-search-name"
            >Saved search name</label
          >
          <input
            id="saved-search-name"
            bind:this={saveSearchNameInputEl}
            class="input glass-input h-9 w-full sm:w-48"
            bind:value={saveSearchName}
            oninput={() => {
              if (savedSearchError && savedSearchErrorId === null) {
                clearSavedSearchError();
              }
            }}
            placeholder="Name this search"
            maxlength="120"
            required
            aria-invalid={savedSearchError && savedSearchErrorId === null
              ? 'true'
              : undefined}
            aria-describedby={savedSearchError && savedSearchErrorId === null
              ? 'saved-search-error'
              : undefined}
          />
          <button
            type="submit"
            class="btn preset-filled-secondary-500 h-9 {savingSearch
              ? 'cursor-not-allowed'
              : ''}"
            disabled={!saveSearchName.trim()}
            aria-busy={savingSearch}
            aria-disabled={savingSearch || !saveSearchName.trim()}
            onclick={(event) => {
              guardAriaDisabledClick(
                event,
                savingSearch || !saveSearchName.trim(),
              );
            }}>Save</button
          >
          <button
            type="button"
            class="btn preset-tonal h-9"
            onclick={(event) => void dismissSaveSearchForm(event.currentTarget)}
            >Cancel</button
          >
        </form>
      </div>
      {#if savedSearchError && savedSearchErrorId === null}
        <p
          id="saved-search-error"
          class="mt-2 text-sm text-error-300"
          role="alert"
        >
          {savedSearchError}
        </p>
      {/if}
      {#if savedSearches.length > 0}
        <div class="mt-3 space-y-2">
          {#each savedSearches as savedSearch (savedSearch.id)}
            <div
              class="rounded-sm border border-white/10 bg-white/[0.03] p-3"
              data-saved-search-row={savedSearch.id}
            >
              {#if editingSavedSearchId === savedSearch.id}
                {@const hasRowError =
                  Boolean(savedSearchError) &&
                  savedSearchErrorId === savedSearch.id}
                <form
                  class="space-y-3"
                  aria-describedby={hasRowError &&
                  savedSearchErrorField === 'form'
                    ? `saved-search-error-${savedSearch.id}`
                    : undefined}
                  use:escapeDismiss={(node) =>
                    void cancelEditSavedSearch(savedSearch.id, node)}
                  onsubmit={(event) =>
                    void saveEditedSavedSearch(event, savedSearch)}
                >
                  <div class="grid gap-3 sm:grid-cols-2">
                    <label class="block text-xs text-surface-200">
                      <span class="mb-1 block font-medium">Name</span>
                      <input
                        id="saved-search-name-{savedSearch.id}"
                        class="input glass-input h-9 w-full"
                        bind:value={editingSavedSearchName}
                        oninput={() => {
                          if (
                            savedSearchErrorId === savedSearch.id &&
                            (savedSearchErrorField === 'name' ||
                              savedSearchErrorField === 'form')
                          ) {
                            clearSavedSearchError();
                          }
                        }}
                        maxlength="120"
                        required
                        aria-invalid={hasRowError &&
                        savedSearchErrorField === 'name'
                          ? 'true'
                          : undefined}
                        aria-describedby={hasRowError &&
                        savedSearchErrorField === 'name'
                          ? `saved-search-error-${savedSearch.id}`
                          : undefined}
                      />
                    </label>
                    <label class="block text-xs text-surface-200">
                      <span class="mb-1 block font-medium">Query</span>
                      <input
                        id="saved-search-query-{savedSearch.id}"
                        class="input glass-input h-9 w-full font-mono text-xs"
                        bind:value={editingSavedSearchQuery}
                        oninput={() => {
                          if (
                            savedSearchErrorId === savedSearch.id &&
                            (savedSearchErrorField === 'query' ||
                              savedSearchErrorField === 'form')
                          ) {
                            clearSavedSearchError();
                          }
                        }}
                        maxlength="500"
                        required
                        aria-invalid={hasRowError &&
                        savedSearchErrorField === 'query'
                          ? 'true'
                          : undefined}
                        aria-describedby={hasRowError &&
                        savedSearchErrorField === 'query'
                          ? `saved-search-error-${savedSearch.id}`
                          : undefined}
                      />
                    </label>
                  </div>
                  <div class="flex flex-wrap items-center gap-3">
                    <label
                      class="inline-flex items-center gap-2 text-xs text-surface-200"
                      for="saved-search-sort-{savedSearch.id}"
                    >
                      <span class="font-medium">Sort</span>
                      <select
                        id="saved-search-sort-{savedSearch.id}"
                        class="select glass-input h-9 px-2.5 text-xs"
                        bind:value={editingSavedSearchSort}
                        onchange={() => {
                          if (
                            savedSearchErrorId === savedSearch.id &&
                            (savedSearchErrorField === 'sort' ||
                              savedSearchErrorField === 'form')
                          ) {
                            clearSavedSearchError();
                          }
                        }}
                        aria-invalid={hasRowError &&
                        savedSearchErrorField === 'sort'
                          ? 'true'
                          : undefined}
                        aria-describedby={hasRowError &&
                        savedSearchErrorField === 'sort'
                          ? `saved-search-error-${savedSearch.id}`
                          : undefined}
                      >
                        {#each SORT_OPTIONS as option (option.value)}
                          <option value={option.value}>{option.label}</option>
                        {/each}
                      </select>
                    </label>
                    <label
                      class="inline-flex cursor-pointer items-center gap-2 text-xs text-surface-200"
                    >
                      <input
                        id="saved-search-pinned-{savedSearch.id}"
                        type="checkbox"
                        class="checkbox"
                        bind:checked={editingSavedSearchPinned}
                      />
                      <span>Pin to sidebar</span>
                    </label>
                    <div class="ml-auto flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        class="btn preset-filled-secondary-500 h-9 px-3 text-xs"
                        disabled={!editingSavedSearchName.trim() ||
                          !editingSavedSearchQuery.trim()}>Save changes</button
                      >
                      <button
                        type="button"
                        class="btn preset-tonal h-9 px-3 text-xs"
                        onclick={(event) =>
                          void cancelEditSavedSearch(
                            savedSearch.id,
                            event.currentTarget,
                          )}>Cancel</button
                      >
                    </div>
                  </div>
                </form>
              {:else}
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      data-saved-search-open={savedSearch.id}
                      class="rounded-full border px-3 py-1.5 text-left text-xs font-semibold transition {isSavedSearchCurrentlyLoaded(
                        savedSearch,
                      )
                        ? 'border-primary-400/40 bg-primary-500/15 text-primary-200'
                        : 'border-white/10 bg-white/5 text-surface-100 hover:border-secondary-400/40 hover:text-secondary-200'}"
                      onclick={() => loadSavedSearch(savedSearch)}
                      >{savedSearch.name}</button
                    >
                    <code
                      class="rounded bg-white/5 px-2 py-0.5 font-mono text-xs text-primary-200"
                      >{savedSearch.query}</code
                    >
                    <span
                      class="rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-surface-200"
                      >{sortLabel(savedSearch.sort)}</span
                    >
                    <span
                      class={savedSearch.unreadCount > 0
                        ? 'rounded-full bg-primary-500/15 px-2.5 py-0.5 text-[11px] font-bold text-primary-300'
                        : 'rounded-full bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-surface-300'}
                      >{savedSearch.unreadCount} unread</span
                    >
                    <span class="text-xs text-surface-300"
                      >{savedSearch.totalCount}
                      {savedSearch.totalCount === 1 ? 'match' : 'matches'}</span
                    >
                  </div>
                  <div class="flex flex-wrap items-center gap-2">
                    <ToggleButton
                      id="saved-search-pin-{savedSearch.id}"
                      class="btn h-8 px-3 text-xs {pinningSavedSearchIds[
                        savedSearch.id
                      ]
                        ? 'cursor-not-allowed'
                        : ''}"
                      pressedClass="border border-primary-400/40 bg-primary-500/15 text-primary-200"
                      unpressedClass="preset-tonal"
                      data-saved-search-pin={savedSearch.id}
                      pressed={savedSearch.pinned}
                      label="Pin"
                      accessibleLabel={`Pin saved search ${savedSearch.name}`}
                      contextKey={savedSearch.name}
                      title={savedSearch.pinned
                        ? 'Unpin saved search'
                        : 'Pin saved search'}
                      aria-busy={Boolean(pinningSavedSearchIds[savedSearch.id])}
                      aria-disabled={Boolean(
                        pinningSavedSearchIds[savedSearch.id],
                      )}
                      onclick={(event) =>
                        void toggleSavedSearchPin(
                          savedSearch,
                          event.currentTarget,
                        )}
                    />
                    <button
                      id="saved-search-edit-{savedSearch.id}"
                      type="button"
                      class="btn preset-tonal h-8 px-3 text-xs"
                      data-saved-search-edit={savedSearch.id}
                      aria-label={`Edit saved search ${savedSearch.name}`}
                      onclick={() => beginEditSavedSearch(savedSearch)}
                      >Edit</button
                    >
                    <button
                      type="button"
                      class="btn preset-tonal h-8 px-3 text-xs"
                      aria-label={`Delete saved search ${savedSearch.name}`}
                      onclick={() =>
                        void deleteSavedSearch(
                          savedSearch.id,
                          savedSearch.name,
                        )}>Delete</button
                    >
                  </div>
                </div>
              {/if}
              {#if savedSearchError && savedSearchErrorId === savedSearch.id}
                <p
                  id="saved-search-error-{savedSearch.id}"
                  class="mt-2 text-sm text-error-300"
                  role="alert"
                >
                  {savedSearchError}
                </p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </details>
  {/if}

  {#if errorMessage}
    <div class="glass-card p-8 text-center">
      <p class="text-lg font-semibold text-error-300" role="alert">
        {errorMessage}
      </p>
      <button
        class="btn preset-tonal mt-4"
        type="button"
        onclick={() => void runSearch()}>Try again</button
      >
    </div>
  {:else if loading}
    <div
      class="glass-card flex min-h-56 items-center justify-center p-8 text-center"
      aria-busy="true"
    >
      <div>
        <div
          class="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-2 border-primary-400 border-t-transparent"
        ></div>
        <p class="text-sm text-surface-300">Searching your library…</p>
      </div>
    </div>
  {:else if !searched}
    <div
      class="glass-card flex min-h-56 items-center justify-center p-8 text-center"
    >
      <div>
        <p class="text-lg font-semibold text-surface-100">
          Search your library
        </p>
        <p class="section-subtitle mt-2">
          Enter a word, source, or filter above to search your stories.
        </p>
      </div>
    </div>
  {:else}
    {#if offlineResults}
      <div
        class="mb-4 flex flex-wrap items-center gap-2 rounded-sm border border-warning-400/30 bg-warning-500/10 px-3.5 py-2.5 text-xs text-warning-200"
        role="status"
        data-offline-search-notice
      >
        <span
          class="rounded-full border border-warning-400/40 bg-warning-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-warning-100"
        >
          Cached stories
        </span>
        <span>
          Offline results reflect stories and saved bookmarks cached on this
          device rather than your full archive.
        </span>
      </div>
    {/if}
    {#if matchedFeeds.length > 0}
      <div
        class="mb-4 flex flex-wrap items-center gap-2 text-xs text-surface-300"
        role="group"
        aria-label="Matching feeds"
      >
        <span class="font-semibold text-surface-200">Sources:</span>
        {#each matchedFeeds as feed (feed.id)}
          <a
            href="/feeds/{feed.id}"
            class="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs font-medium text-primary-200 no-underline transition hover:border-primary-400/40 hover:bg-primary-500/15"
          >
            {feed.title}
          </a>
        {/each}
      </div>
    {/if}
    <ArticleList
      bind:articles
      totalPages={1}
      showInfiniteScroll={false}
      allowOfflineFallback={false}
      unreadOnly={Boolean(
        activeParsedFilters?.unread && !activeParsedFilters?.read,
      )}
      savedOnly={activeSearchFilter === 'saved'}
      removeOnUnsave={Boolean(activeParsedFilters?.saved)}
      removeOnRestore={Boolean(
        activeParsedFilters?.hidden || activeParsedFilters?.rejected,
      )}
      keepHiddenCards={Boolean(
        activeParsedFilters?.saved ||
        activeParsedFilters?.hidden ||
        activeParsedFilters?.rejected,
      )}
      onSnapshotCountDelta={handleSnapshotCountDelta}
      queuePagination={searchQueuePagination}
      streamOrigin={activeSearchOrigin}
      emptyTitle={offlineResults
        ? 'No cached stories matched'
        : buildSearchQuery()
          ? 'No stories matched'
          : 'No stories found'}
      emptyMessage={offlineResults
        ? 'Only stories and saved bookmarks cached on this device are searchable offline. Reconnect to search your full archive.'
        : buildSearchQuery()
          ? 'Try fewer words, a different source, or a wider date range.'
          : 'Search by title, source, or full text to find a story.'}
      emptyCtaHref="/"
      emptyCtaLabel="Return to the feed"
    />
    {#if nextCursor}
      <PaginationControl
        bind:buttonEl={loadMoreButtonEl}
        label="Load more results"
        busyLabel="Loading…"
        busyAnnouncement="Loading more search results."
        busy={loadingMore}
        error={loadMoreError}
        onActivate={(button) => loadMoreSearch(button)}
      />
    {/if}
  {/if}
</div>
