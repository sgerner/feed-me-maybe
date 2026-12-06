import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSearchQuery } from '#lib/server/search.ts';
import {
  applyFeedStateMutationToCategories,
  applyFeedStateMutationToFeeds,
  applyFeedStateMutationToSearches,
  buildCategorySearchUnreadHref,
  buildCategoryStreamHref,
  completeFeedStateMutation,
  emitFeedStateMutation,
  FEED_STATE_SYNC_EVENT,
  filterSidebarFeedGroups,
  getBrowseSourcesOpen,
  getOpenSidebarCategories,
  getSidebarUnreadOnly,
  getUnreadToggleHref,
  previewClearCategorySavedSearches,
  removeSidebarCategory,
  renameSidebarCategory,
  resetSidebarSessionStateForTests,
  resolveAutoExpandedSidebarTargets,
  setBrowseSourcesOpen,
  setOpenSidebarCategories,
  setSidebarUnreadOnly,
  SIDEBAR_STATE_CHANGE_EVENT,
  toggleSidebarCategoryOpen,
  withPreservedArticleSort,
} from './sidebar-state';

describe('sidebar-state utilities', () => {
  let storageMap: Map<string, string>;
  let dispatchEventMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    storageMap = new Map<string, string>();
    dispatchEventMock = vi.fn();
    resetSidebarSessionStateForTests();

    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => storageMap.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        storageMap.set(key, value);
      }),
    });
    vi.stubGlobal('window', {
      dispatchEvent: dispatchEventMock,
    });
  });

  afterEach(() => {
    resetSidebarSessionStateForTests();
    vi.unstubAllGlobals();
  });

  it('persists Browse sources open state, open categories, and unread toggle in localStorage', () => {
    expect(getBrowseSourcesOpen()).toBe(false);
    expect(getOpenSidebarCategories()).toEqual([]);
    expect(getSidebarUnreadOnly()).toBe(false);

    setBrowseSourcesOpen(true);
    expect(getBrowseSourcesOpen()).toBe(true);

    toggleSidebarCategoryOpen('Tech', true);
    toggleSidebarCategoryOpen('AI', true);
    expect(getOpenSidebarCategories()).toEqual(['AI', 'Tech']);

    renameSidebarCategory('Tech', 'Engineering');
    expect(getOpenSidebarCategories()).toEqual(['AI', 'Engineering']);

    removeSidebarCategory('AI');
    expect(getOpenSidebarCategories()).toEqual(['Engineering']);

    setSidebarUnreadOnly(true);
    expect(getSidebarUnreadOnly()).toBe(true);

    expect(dispatchEventMock).toHaveBeenCalled();
    const lastEvent = dispatchEventMock.mock.calls.at(-1)?.[0] as CustomEvent;
    expect(lastEvent.type).toBe(SIDEBAR_STATE_CHANGE_EVENT);
  });

  it('falls back to in-memory session state when localStorage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('Blocked');
      },
      setItem: () => {
        throw new Error('Blocked');
      },
    });

    setBrowseSourcesOpen(true);
    setOpenSidebarCategories(['Design', 'AI']);
    setSidebarUnreadOnly(true);

    expect(getBrowseSourcesOpen()).toBe(true);
    expect(getOpenSidebarCategories()).toEqual(['AI', 'Design']);
    expect(getSidebarUnreadOnly()).toBe(true);
  });

  it('hides zero-unread feeds and empty category folders when unreadOnly is enabled while keeping unread counts accurate', () => {
    const feeds = [
      {
        id: 'f1',
        title: 'AI Lab',
        icon_url: null,
        category: 'AI',
        unread_count: 4,
      },
      {
        id: 'f2',
        title: 'Quiet AI',
        icon_url: null,
        category: 'AI',
        unread_count: 0,
      },
      {
        id: 'f3',
        title: 'Quiet News',
        icon_url: null,
        category: 'News',
        unread_count: 0,
      },
      {
        id: 'f4',
        title: 'Root Unsorted',
        icon_url: null,
        category: null,
        unread_count: 2,
      },
    ];

    const all = filterSidebarFeedGroups(feeds, false);
    expect(all.visibleFeedCount).toBe(4);
    expect(all.groups.map((g) => [g.category, g.unreadCount])).toEqual([
      ['AI', 4],
      ['News', 0],
      ['', 2],
    ]);

    const unread = filterSidebarFeedGroups(feeds, true);
    expect(unread.visibleFeedCount).toBe(2);
    expect(
      unread.groups.map((g) => ({
        category: g.category,
        feedIds: g.feeds.map((f) => f.id),
        unreadCount: g.unreadCount,
      })),
    ).toEqual([
      { category: 'AI', feedIds: ['f1'], unreadCount: 4 },
      { category: '', feedIds: ['f4'], unreadCount: 2 },
    ]);
  });

  it('resolves auto-expanded targets for direct category and feed navigation', () => {
    const feeds = [
      { id: 'feed-ai', category: 'AI' },
      { id: 'feed-root', category: '' },
    ];

    expect(
      resolveAutoExpandedSidebarTargets(
        '/inbox',
        new URLSearchParams('category=AI&sort=newest'),
        feeds,
      ),
    ).toEqual({
      expandBrowse: true,
      expandCategory: 'AI',
    });

    expect(
      resolveAutoExpandedSidebarTargets(
        '/feeds/feed-ai',
        new URLSearchParams(),
        feeds,
      ),
    ).toEqual({
      expandBrowse: true,
      expandCategory: 'AI',
    });

    expect(
      resolveAutoExpandedSidebarTargets(
        '/feeds/feed-root',
        new URLSearchParams(),
        feeds,
      ),
    ).toEqual({
      expandBrowse: true,
      expandCategory: null,
    });

    expect(
      resolveAutoExpandedSidebarTargets(
        '/articles/art-1',
        new URLSearchParams(),
        feeds,
      ),
    ).toEqual({
      expandBrowse: false,
      expandCategory: null,
    });
  });

  it('preserves sort parameters on sidebar and category stream links and toggles All/Unread', () => {
    const sortedUrl = new URL('http://localhost/inbox?category=AI&sort=newest');
    expect(withPreservedArticleSort('/?category=AI', sortedUrl)).toBe(
      '/?category=AI&sort=newest',
    );
    expect(withPreservedArticleSort('/feeds/f1', sortedUrl)).toBe(
      '/feeds/f1?sort=newest',
    );
    expect(withPreservedArticleSort('/saved', sortedUrl)).toBe('/saved');

    expect(buildCategoryStreamHref('AI', false, 'newest')).toBe(
      '/?category=AI&sort=newest',
    );
    expect(buildCategoryStreamHref('AI', true, 'newest')).toBe(
      '/inbox?category=AI&sort=newest',
    );

    expect(getUnreadToggleHref(sortedUrl)).toBe('/?category=AI&sort=newest');
    expect(
      getUnreadToggleHref(new URL('http://localhost/?category=AI&sort=oldest')),
    ).toBe('/inbox?category=AI&sort=oldest');
    expect(
      getUnreadToggleHref(
        new URL('http://localhost/feeds/f1?sort=newest&page=2'),
      ),
    ).toBe('/feeds/f1?sort=newest&unread=1');
    expect(
      getUnreadToggleHref(new URL('http://localhost/settings')),
    ).toBeNull();
  });

  it('toggles /search between is:unread and all while preserving effective sort and keeping explicit state filters intact', () => {
    expect(
      getUnreadToggleHref(
        new URL('http://localhost/search?q=quantum+is%3Aunread&sort=relevance'),
      ),
    ).toBe('/search?q=quantum&sort=relevance');

    expect(
      getUnreadToggleHref(
        new URL('http://localhost/search?q=quantum&sort=recent'),
      ),
    ).toBe('/search?q=quantum+is%3Aunread&sort=recent');

    expect(
      getUnreadToggleHref(new URL('http://localhost/search?q=quantum')),
    ).toBe('/search?q=quantum+is%3Aunread&sort=relevance');

    expect(
      getUnreadToggleHref(
        new URL(
          'http://localhost/search?q=category%3A%22AI%22+is%3Aunread&sort=recent',
        ),
      ),
    ).toBe('/search?q=category%3A%22AI%22&sort=recent');

    expect(
      getUnreadToggleHref(
        new URL('http://localhost/search?q=quantum+-is%3Aread&sort=relevance'),
      ),
    ).toBe('/search?q=quantum&sort=relevance');

    // Empty queries and bare state-only queries stay intact
    expect(getUnreadToggleHref(new URL('http://localhost/search'))).toBeNull();
    expect(
      getUnreadToggleHref(new URL('http://localhost/search?q=%20%20')),
    ).toBeNull();
    expect(
      getUnreadToggleHref(new URL('http://localhost/search?q=is%3Aunread')),
    ).toBeNull();
    expect(
      getUnreadToggleHref(new URL('http://localhost/search?q=-is%3Ahidden')),
    ).toBeNull();

    // Explicit non-unread state filters and invalid state tokens return null
    for (const query of [
      'quantum is:saved',
      'is:saved',
      'quantum is:hidden',
      'quantum is:rejected',
      'quantum is:read',
      'quantum -is:unread',
      'quantum NOT is:unread',
      'quantum is:invalid',
    ]) {
      const url = new URL('http://localhost/search');
      url.searchParams.set('q', query);
      url.searchParams.set('sort', 'relevance');
      expect(getUnreadToggleHref(url)).toBeNull();
    }
  });

  it('scopes Search unread links to active category with valid search query syntax', () => {
    expect(buildCategorySearchUnreadHref('')).toBe('/search?q=is%3Aunread');

    const aiHref = buildCategorySearchUnreadHref('AI');
    const aiUrl = new URL(aiHref, 'http://localhost');
    expect(aiUrl.pathname).toBe('/search');
    expect(aiUrl.searchParams.get('q')).toBe('category:"AI" is:unread');

    const parsed = parseSearchQuery(aiUrl.searchParams.get('q') || '');
    expect(parsed.filters).toMatchObject({
      category: 'AI',
      unread: true,
    });

    const quotedHref = buildCategorySearchUnreadHref('R&D "Labs"');
    const quotedUrl = new URL(quotedHref, 'http://localhost');
    expect(
      parseSearchQuery(quotedUrl.searchParams.get('q') || '').filters,
    ).toMatchObject({
      category: 'R&D "Labs"',
      unread: true,
    });
  });

  it('synchronizes feed-state mutations across shell feeds, categories, and saved searches', () => {
    const mutationId = emitFeedStateMutation({
      type: 'rename_category',
      category: 'Tech',
      nextCategory: 'Engineering & Infra',
      feedIds: ['f1'],
    });
    completeFeedStateMutation(mutationId, { refreshSucceeded: false });

    const syncEvents = dispatchEventMock.mock.calls
      .map(([event]) => event as CustomEvent)
      .filter((event) => event.type === FEED_STATE_SYNC_EVENT);
    expect(syncEvents).toHaveLength(2);
    expect(syncEvents[0]?.detail).toMatchObject({
      phase: 'apply',
      id: mutationId,
      mutation: {
        type: 'rename_category',
        category: 'Tech',
        nextCategory: 'Engineering & Infra',
      },
    });
    expect(syncEvents[1]?.detail).toEqual({
      phase: 'complete',
      id: mutationId,
      refreshSucceeded: false,
    });

    const feeds = [
      { id: 'f1', title: 'Rust Blog', category: 'Tech', enabled: true },
      { id: 'f2', title: 'Design Weekly', category: 'Design', enabled: true },
    ];
    const renamedFeeds = applyFeedStateMutationToFeeds(feeds, {
      type: 'rename_category',
      category: 'Tech',
      nextCategory: 'Engineering & Infra',
    });
    expect(renamedFeeds).toEqual([
      {
        id: 'f1',
        title: 'Rust Blog',
        category: 'Engineering & Infra',
        enabled: true,
      },
      { id: 'f2', title: 'Design Weekly', category: 'Design', enabled: true },
    ]);

    expect(
      applyFeedStateMutationToCategories(['Design', 'Tech', 'PausedOnly'], {
        type: 'rename_category',
        category: 'Tech',
        nextCategory: 'Engineering & Infra',
      }),
    ).toEqual(['Design', 'Engineering & Infra', 'PausedOnly']);

    const searches = [
      { id: 's1', name: 'Tech Monitor', query: 'category:Tech is:unread' },
      { id: 's2', name: 'Design', query: 'category:Design' },
    ];
    expect(
      applyFeedStateMutationToSearches(searches, {
        type: 'rename_category',
        category: 'Tech',
        nextCategory: 'Engineering & Infra',
      }),
    ).toEqual([
      {
        id: 's1',
        name: 'Tech Monitor',
        query: 'category:"Engineering & Infra" is:unread',
      },
      { id: 's2', name: 'Design', query: 'category:Design' },
    ]);

    const clearCandidates = [
      {
        id: 's-multi',
        name: 'Engineering Unread',
        query: 'category:"Engineering & Infra" is:unread',
        sort: 'relevance' as const,
      },
      {
        id: 's-pure',
        name: 'Pure Engineering',
        query: 'category:"Engineering & Infra"',
        sort: 'recent' as const,
      },
      {
        id: 's-other',
        name: 'Design',
        query: 'category:Design',
        sort: 'recent' as const,
      },
    ];

    const preview = previewClearCategorySavedSearches(
      clearCandidates,
      'Engineering & Infra',
    );
    expect(preview.updated).toEqual([
      {
        search: clearCandidates[0],
        nextQuery: 'is:unread',
      },
    ]);
    expect(preview.deleted).toEqual([clearCandidates[1]]);

    expect(
      applyFeedStateMutationToSearches(clearCandidates, {
        type: 'clear_category',
        category: 'Engineering & Infra',
      }),
    ).toEqual([
      {
        id: 's-multi',
        name: 'Engineering Unread',
        query: 'is:unread',
        sort: 'relevance',
      },
      {
        id: 's-other',
        name: 'Design',
        query: 'category:Design',
        sort: 'recent',
      },
    ]);
  });
});
