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
      href: '/feeds/f-quiet?unread=1&sort=newest',
    });

    const saved = items.find((item) => item.id === 'search:s1');
    expect(saved).toMatchObject({
      kind: 'search',
      label: 'Rust Releases',
      href: '/search?q=rust+is%3Aunread&sort=recent',
    });
  });

  it('opens feeds in Unread mode when sidebarUnreadOnly or global Unread default is active', () => {
    const onAllItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/?sort=oldest'),
      sidebarUnreadOnly: false,
      defaultSort: 'ranked',
      defaultFeedFilter: 'all',
    });
    expect(onAllItems.find((item) => item.id === 'feed:f-ai')?.href).toBe(
      '/feeds/f-ai?sort=oldest',
    );

    const sidebarUnreadItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/?sort=oldest'),
      sidebarUnreadOnly: true,
      defaultSort: 'ranked',
      defaultFeedFilter: 'all',
    });
    expect(
      sidebarUnreadItems.find((item) => item.id === 'feed:f-ai')?.href,
    ).toBe('/feeds/f-ai?unread=1&sort=oldest');
    expect(
      sidebarUnreadItems.find((item) => item.id === 'category:AI')?.href,
    ).toBe('/inbox?category=AI&sort=oldest');

    const globalDefaultItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/'),
      sidebarUnreadOnly: false,
      defaultSort: 'newest',
      defaultFeedFilter: 'unread',
    });
    expect(
      globalDefaultItems.find((item) => item.id === 'feed:f-ai')?.href,
    ).toBe('/feeds/f-ai');

    const rankedOverrideItems = buildQuickJumpItems({
      feeds,
      feedCategories: ['AI', 'Tech'],
      currentUrl: new URL('http://localhost/inbox?sort=ranked'),
      sidebarUnreadOnly: false,
      defaultSort: 'newest',
      defaultFeedFilter: 'unread',
    });
    expect(
      rankedOverrideItems.find((item) => item.id === 'feed:f-ai')?.href,
    ).toBe('/feeds/f-ai?sort=ranked');
    expect(
      rankedOverrideItems.find((item) => item.id === 'view:inbox')?.href,
    ).toBe('/inbox?sort=ranked');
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

  it('includes paused feeds with Paused badge while keeping category unread counts active-only', () => {
    const items = buildQuickJumpItems({
      feeds: [
        {
          id: 'f-active',
          title: 'Active News',
          category: 'News',
          unread_count: 4,
          enabled: 1,
        },
        {
          id: 'f-paused',
          title: 'Archived Dispatch',
          category: 'News',
          unread_count: 9,
          enabled: 0,
        },
      ],
      feedCategories: ['News'],
      savedSearches: [],
      currentUrl: new URL('http://localhost/'),
    });

    const newsCategory = items.find((item) => item.id === 'category:News');
    expect(newsCategory).toMatchObject({
      kind: 'category',
      label: 'News',
      badge: '4 unread',
    });

    const pausedFeed = items.find((item) => item.id === 'feed:f-paused');
    expect(pausedFeed).toMatchObject({
      kind: 'feed',
      label: 'Archived Dispatch',
      subtitle: 'Feed · News · Paused',
      badge: 'Paused',
      href: '/feeds/f-paused',
    });
  });
});
