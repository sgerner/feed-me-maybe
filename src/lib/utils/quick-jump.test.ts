import { describe, expect, it } from 'vitest';
import { buildQuickJumpItems, filterQuickJumpItems } from './quick-jump';

describe('quick-jump utilities', () => {
  const feeds = [
    { id: 'f-ai', title: 'ArXiv AI', category: 'AI', unread_count: 5 },
    {
      id: 'f-quiet',
      title: 'Zero Unread Blog',
      category: 'Tech',
      unread_count: 0,
    },
    { id: 'f-root', title: 'Indie Notes', category: null, unread_count: 1 },
  ];
  const savedSearches = [
    {
      id: 's1',
      name: 'Rust Releases',
      query: 'rust is:unread',
      sort: 'recent' as const,
      unreadCount: 3,
    },
  ];

  it('includes categories, zero-unread feeds, saved searches, and views while preserving sort', () => {
    const items = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech', 'PausedOnly'],
      savedSearches,
      currentUrl: new URL('http://localhost/inbox?sort=newest'),
    });

    const aiCat = items.find((item) => item.id === 'category:AI');
    expect(aiCat).toMatchObject({
      kind: 'category',
      label: 'AI',
      badge: '5 unread',
      href: '/inbox?category=AI&sort=newest',
    });

    const pausedCat = items.find((item) => item.id === 'category:PausedOnly');
    expect(pausedCat).toMatchObject({
      kind: 'category',
      label: 'PausedOnly',
      badge: '0 unread',
    });

    const quietFeed = items.find((item) => item.id === 'feed:f-quiet');
    expect(quietFeed).toMatchObject({
      kind: 'feed',
      label: 'Zero Unread Blog',
      badge: '0 unread',
      href: '/feeds/f-quiet?sort=newest',
    });

    const saved = items.find((item) => item.id === 'search:s1');
    expect(saved).toMatchObject({
      kind: 'search',
      label: 'Rust Releases',
      href: '/search?q=rust+is%3Aunread&sort=recent',
    });
  });

  it('ranks exact and prefix matches ahead of substring matches across zero-unread feeds', () => {
    const items = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      savedSearches,
      currentUrl: new URL('http://localhost/'),
    });

    const aiMatches = filterQuickJumpItems(items, 'ai');
    expect(aiMatches[0]?.id).toBe('category:AI');
    expect(aiMatches.some((item) => item.id === 'feed:f-ai')).toBe(true);

    const quietMatches = filterQuickJumpItems(items, 'zero unread');
    expect(quietMatches[0]?.id).toBe('feed:f-quiet');

    const searchMatches = filterQuickJumpItems(items, 'rust');
    expect(searchMatches[0]?.id).toBe('search:s1');

    const viewMatches = filterQuickJumpItems(items, 'briefing');
    expect(viewMatches[0]?.id).toBe('view:digest');
  });

  it('highlights active unread categories first on open and ranks paused categories and paused feeds last', () => {
    const mixedFeeds = [
      {
        id: 'f-paused-archive',
        title: 'Alpha Paused Archive',
        category: 'AlphaPaused',
        enabled: 0,
        unread_count: 9,
      },
      {
        id: 'f-quiet-tech',
        title: 'Beta Quiet Blog',
        category: 'BetaQuiet',
        enabled: 1,
        unread_count: 0,
      },
      {
        id: 'f-active-systems',
        title: 'Systems Weekly',
        category: 'Systems',
        enabled: 1,
        unread_count: 4,
      },
    ];

    const items = buildQuickJumpItems({
      feeds: mixedFeeds,
      feedCategories: ['AlphaPaused', 'BetaQuiet', 'Systems'],
      savedSearches: [
        {
          id: 's-unpinned-unread',
          name: 'Unread Compilers',
          query: 'compilers',
          sort: 'relevance',
          unreadCount: 2,
        },
        {
          id: 's-unpinned-read',
          name: 'Read Compilers',
          query: 'compilers is:read',
          sort: 'recent',
          totalCount: 7,
        },
      ],
      currentUrl: new URL('http://localhost/'),
    });

    // First highlighted item on open is the active unread category, not AlphaPaused or BetaQuiet
    expect(items[0]).toMatchObject({
      id: 'category:Systems',
      badge: '4 unread',
      paused: false,
      href: '/?category=Systems',
    });

    // Active unread saved search also precedes zero-unread and paused items
    const systemsIdx = items.findIndex((i) => i.id === 'category:Systems');
    const unreadSearchIdx = items.findIndex(
      (i) => i.id === 'search:s-unpinned-unread',
    );
    const quietCategoryIdx = items.findIndex(
      (i) => i.id === 'category:BetaQuiet',
    );
    const readSearchIdx = items.findIndex(
      (i) => i.id === 'search:s-unpinned-read',
    );
    const pausedCategoryIdx = items.findIndex(
      (i) => i.id === 'category:AlphaPaused',
    );
    const pausedFeedIdx = items.findIndex(
      (i) => i.id === 'feed:f-paused-archive',
    );

    expect(systemsIdx).toBe(0);
    expect(unreadSearchIdx).toBeGreaterThan(systemsIdx);
    expect(quietCategoryIdx).toBeGreaterThan(unreadSearchIdx);
    expect(pausedCategoryIdx).toBeGreaterThan(quietCategoryIdx);
    expect(pausedCategoryIdx).toBeGreaterThan(readSearchIdx);
    expect(pausedFeedIdx).toBeGreaterThan(quietCategoryIdx);

    // Paused feed renders with Paused badge and navigates to /feeds/[id]
    expect(items[pausedFeedIdx]).toMatchObject({
      id: 'feed:f-paused-archive',
      label: 'Alpha Paused Archive',
      badge: 'Paused',
      paused: true,
      href: '/feeds/f-paused-archive',
    });

    // Unpinned saved searches display accurate unread and read badges
    expect(items[unreadSearchIdx]?.badge).toBe('2 unread');
    expect(items[readSearchIdx]?.badge).toBe('7 read');

    // Typing the title of a paused feed matches it with Paused badge
    const pausedMatches = filterQuickJumpItems(items, 'alpha paused archive');
    expect(pausedMatches[0]).toMatchObject({
      id: 'feed:f-paused-archive',
      badge: 'Paused',
      href: '/feeds/f-paused-archive',
    });
  });

  it('never defaults to a paused category when every category contains only paused feeds', () => {
    const items = buildQuickJumpItems({
      feeds: [
        {
          id: 'f-only-paused',
          title: 'Dormant Feed',
          category: 'Archive',
          enabled: false,
          unread_count: 3,
        },
      ],
      feedCategories: ['Archive'],
      savedSearches: [],
      currentUrl: new URL('http://localhost/'),
    });

    expect(items[0]?.paused).toBe(false);
    expect(items[0]?.id).toBe('view:all');
    expect(items.find((i) => i.id === 'category:Archive')).toMatchObject({
      paused: true,
      badge: '0 unread',
    });
  });
});
