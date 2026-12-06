import * as devalue from 'devalue';
import { describe, expect, it } from 'vitest';
import {
  applyMutationToArticle,
  buildOfflineDataEnvelope,
  hasSyntheticOfflineFallback,
  matchesOfflineVisibility,
  mutationDedupeKey,
  shouldIgnoreStaleOfflineFallback,
  supersedesMutationType,
} from './state';

describe('offline article visibility', () => {
  it('builds offlineFallback envelopes for all nine offline routes and returns null for online-only routes', () => {
    const digestEnvelope = buildOfflineDataEnvelope(
      new URL(
        'https://reader.example.com/digest/__data.json?days=3&feedId=feed-eng&x-sveltekit-invalidated=11',
      ),
      { userId: 'reader', articleOpenMode: 'reader', hideOnOpen: false },
    );
    expect(digestEnvelope).not.toBeNull();
    expect(
      devalue.unflatten(digestEnvelope!.nodes[0]!.data as unknown[]),
    ).toMatchObject({
      sessionId: 'offline',
      userId: 'reader',
      globalSettings: { articleOpenMode: 'reader', hideOnOpen: false },
      offlineFallback: true,
    });
    expect(
      devalue.unflatten(digestEnvelope!.nodes[1].data as unknown[]),
    ).toEqual({
      windowDays: 3,
      category: null,
      feedId: 'feed-eng',
      offlineFallback: true,
    });

    const recoveryEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/recovery/__data.json'),
      { userId: 'reader' },
    );
    expect(
      devalue.unflatten(recoveryEnvelope!.nodes[1].data as unknown[]),
    ).toEqual({
      offlineFallback: true,
    });

    const searchEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/search/__data.json'),
      { userId: 'reader' },
    );
    expect(
      devalue.unflatten(searchEnvelope!.nodes[1].data as unknown[]),
    ).toEqual({
      savedSearches: [],
      offlineFallback: true,
    });

    const feedsEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/feeds/__data.json'),
      { userId: 'reader' },
    );
    expect(
      devalue.unflatten(feedsEnvelope!.nodes[1].data as unknown[]),
    ).toEqual({
      feeds: [],
      userId: 'reader',
      offlineFallback: true,
    });

    const feedDetailEnvelope = buildOfflineDataEnvelope(
      new URL('https://reader.example.com/feeds/feed-1/__data.json?unread=1'),
      { userId: 'reader' },
    );
    expect(
      devalue.unflatten(feedDetailEnvelope!.nodes[1].data as unknown[]),
    ).toMatchObject({
      feedId: 'feed-1',
      unreadOnly: true,
      snapshotAt: 0,
      offlineFallback: true,
    });

    expect(
      buildOfflineDataEnvelope(
        new URL('https://reader.example.com/settings/__data.json'),
      ),
    ).toBeNull();
    expect(
      buildOfflineDataEnvelope(
        new URL('https://reader.example.com/articles/art-1/__data.json'),
      ),
    ).toBeNull();
  });
  it('ignores same-view synthetic fallback payloads when a live snapshot or recovered shelf is active', () => {
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: true,
        recoveredCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: false,
        recoveredCount: 2,
      }),
    ).toBe(true);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: true,
        hasLiveSnapshot: true,
        recoveredCount: 2,
      }),
    ).toBe(false);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: true,
        viewChanged: false,
        hasLiveSnapshot: false,
        recoveredCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldIgnoreStaleOfflineFallback({
        isFallback: false,
        viewChanged: false,
        hasLiveSnapshot: true,
        recoveredCount: 3,
      }),
    ).toBe(false);
    expect(shouldIgnoreStaleOfflineFallback(true, true)).toBe(true);
    expect(shouldIgnoreStaleOfflineFallback(true, false)).toBe(false);
    expect(shouldIgnoreStaleOfflineFallback(false, true)).toBe(false);
  });

  it('supersedes conflicting cross-group reaction and visibility mutations', () => {
    expect(supersedesMutationType('thumbs_down', 'thumbs_up')).toBe(true);
    expect(supersedesMutationType('thumbs_down', 'boost')).toBe(true);
    expect(supersedesMutationType('thumbs_up', 'thumbs_down')).toBe(true);
    expect(supersedesMutationType('boost', 'hide')).toBe(true);
    expect(supersedesMutationType('boost', 'thumbs_down')).toBe(true);
    expect(supersedesMutationType('boost', 'restore')).toBe(true);
    expect(supersedesMutationType('save', 'hide')).toBe(false);
    expect(supersedesMutationType('read', 'thumbs_up')).toBe(false);
  });

  it('distinguishes synthetic fallback payloads from real server responses', () => {
    expect(hasSyntheticOfflineFallback({ offlineFallback: true })).toBe(true);
    expect(hasSyntheticOfflineFallback({ sessionId: 'offline' })).toBe(true);
    expect(
      hasSyntheticOfflineFallback(
        { articles: [], snapshotAt: 0 },
        { sessionId: 'real-session' },
      ),
    ).toBe(true);
    expect(
      hasSyntheticOfflineFallback(
        { articles: [], snapshotAt: 1_700_000_000_000 },
        { sessionId: 'real-session', totalFeeds: 3 },
      ),
    ).toBe(false);
    expect(hasSyntheticOfflineFallback(null, undefined)).toBe(false);
  });

  it('hides rejected and hidden articles from ordinary views', () => {
    expect(
      matchesOfflineVisibility({ hidden: false, thumbs_down: false }),
    ).toBe(true);
    expect(matchesOfflineVisibility({ hidden: true, thumbs_down: false })).toBe(
      false,
    );
    expect(matchesOfflineVisibility({ hidden: false, thumbs_down: true })).toBe(
      false,
    );
  });

  it('keeps explicit hidden and rejected views available', () => {
    expect(
      matchesOfflineVisibility({ hidden: true, thumbs_down: false }, 'hidden'),
    ).toBe(true);
    expect(
      matchesOfflineVisibility({ hidden: true, thumbs_down: true }, 'rejected'),
    ).toBe(true);
  });

  it('filters cached articles by category option case-insensitively while excluding paused and cleared unsaved items', () => {
    const engineeringArticle = {
      hidden: false,
      thumbs_down: false,
      feed_enabled: true,
      feed_category: 'Engineering',
      saved: false,
    };
    expect(
      matchesOfflineVisibility(engineeringArticle, { category: 'Engineering' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(engineeringArticle, { category: 'engineering' }),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(engineeringArticle, { category: 'Tech' }),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { hidden: false, thumbs_down: false, feed_category: null },
        { category: 'Engineering' },
      ),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { hidden: false, thumbs_down: false },
        { category: 'Engineering' },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, feed_enabled: false },
        { category: 'Engineering' },
      ),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, cleared_at: 1000, saved: false },
        { category: 'Engineering' },
      ),
    ).toBe(false);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, cleared_at: 1000, saved: true },
        { category: 'Engineering' },
      ),
    ).toBe(true);
    expect(
      matchesOfflineVisibility(
        { ...engineeringArticle, hidden: true },
        { filter: 'hidden', category: 'Engineering' },
      ),
    ).toBe(true);
  });

  it('restores hidden and rejected cached articles and coalesces rejection intent', () => {
    const restored = applyMutationToArticle(
      {
        id: 'article-1',
        url: 'https://example.com/story',
        title: 'Story',
        hidden: true,
        thumbs_down: true,
      },
      'restore',
    );

    expect(restored).toMatchObject({ hidden: false, thumbs_down: false });
    expect(mutationDedupeKey('article-1', 'restore')).toBe('article-1:hide');
    expect(mutationDedupeKey('article-1', 'restore')).toBe(
      mutationDedupeKey('article-1', 'hide'),
    );
    expect(mutationDedupeKey('article-1', 'restore')).toBe(
      mutationDedupeKey('article-1', 'thumbs_down'),
    );
  });

  it('applies thumbs_up, unthumbs_up, boost, and unread offline mutations and groups dedupe keys', () => {
    const base = {
      id: 'article-1',
      url: 'https://example.com/story',
      title: 'Story',
      read: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: true,
    };

    expect(applyMutationToArticle(base, 'unread')).toMatchObject({
      read: false,
    });
    const liked = applyMutationToArticle(base, 'thumbs_up');
    expect(liked).toMatchObject({ thumbs_up: true, thumbs_down: false });
    expect(applyMutationToArticle(liked, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
    });
    expect(applyMutationToArticle(base, 'boost')).toMatchObject({
      thumbs_up: true,
      thumbs_down: false,
      hidden: false,
    });

    expect(mutationDedupeKey('article-1', 'thumbs_up')).toBe(
      mutationDedupeKey('article-1', 'unthumbs_up'),
    );
    expect(mutationDedupeKey('article-1', 'thumbs_up')).toBe(
      mutationDedupeKey('article-1', 'boost'),
    );
    expect(mutationDedupeKey('article-1', 'read')).toBe(
      mutationDedupeKey('article-1', 'unread'),
    );
  });

  it('clears automatic open hiding on unread while preserving model, manual, rejected, and cleared hides', () => {
    const openHidden = {
      id: 'open-hidden',
      url: 'https://example.com/open-hidden',
      title: 'Open hidden story',
      read: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      cleared_at: null,
      hide_reason: 'hide_on_open' as const,
    };
    const unreadOpen = applyMutationToArticle(openHidden, 'unread');
    expect(unreadOpen).toMatchObject({
      read: false,
      hidden: false,
      hide_reason: null,
    });
    expect(matchesOfflineVisibility(unreadOpen)).toBe(true);

    // Explicit offline hide before unread switches provenance to manual_hide and preserves hidden: true
    const explicitlyHidden = applyMutationToArticle(openHidden, 'hide');
    expect(explicitlyHidden).toMatchObject({
      hidden: true,
      hide_reason: 'manual_hide',
    });
    expect(applyMutationToArticle(explicitlyHidden, 'unread')).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'manual_hide',
    });

    // Model, manual, rejected, and cleared hides stay hidden when marked unread
    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'model-hidden',
          hide_reason: 'preference_model',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      hide_reason: 'preference_model',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'rejected-hidden',
          thumbs_down: true,
          hide_reason: 'rejected',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      thumbs_down: true,
      hide_reason: 'rejected',
    });

    expect(
      applyMutationToArticle(
        {
          ...openHidden,
          id: 'cleared-hidden',
          cleared_at: 12345,
          hide_reason: 'hide_on_open',
        },
        'unread',
      ),
    ).toMatchObject({
      read: false,
      hidden: true,
      cleared_at: 12345,
      hide_reason: 'hide_on_open',
    });
  });

  it('clears hidden on thumbs_up for rejected cached articles while preserving explicit hidden state', () => {
    expect(
      applyMutationToArticle(
        {
          id: 'rejected-cached',
          url: 'https://example.com/rejected',
          title: 'Rejected Story',
          hidden: true,
          thumbs_up: false,
          thumbs_down: true,
          rejected: true,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      hidden: false,
      thumbs_up: true,
      thumbs_down: false,
      rejected: false,
    });

    expect(
      applyMutationToArticle(
        {
          id: 'hidden-cached',
          url: 'https://example.com/hidden',
          title: 'Hidden Story',
          hidden: true,
          thumbs_up: false,
          thumbs_down: false,
        },
        'thumbs_up',
      ),
    ).toMatchObject({
      hidden: true,
      thumbs_up: true,
      thumbs_down: false,
    });
  });

  it('filters cached articles by feed_category when category options are provided', () => {
    const techArticle = {
      hidden: false,
      thumbs_down: false,
      feed_category: 'Tech',
    };
    const newsArticle = {
      hidden: false,
      thumbs_down: false,
      feed_category: 'News',
    };
    const uncategorized = {
      hidden: false,
      thumbs_down: false,
      feed_category: null,
    };

    expect(matchesOfflineVisibility(techArticle, { category: 'Tech' })).toBe(
      true,
    );
    expect(
      matchesOfflineVisibility(techArticle, { category: '\u3000tech\u00A0' }),
    ).toBe(true);
    expect(matchesOfflineVisibility(newsArticle, { category: 'Tech' })).toBe(
      false,
    );
    expect(matchesOfflineVisibility(uncategorized, { category: 'Tech' })).toBe(
      false,
    );
    expect(matchesOfflineVisibility(uncategorized, { category: '' })).toBe(
      true,
    );
    expect(
      matchesOfflineVisibility(
        { hidden: true, thumbs_down: false, feed_category: 'Tech' },
        { filter: 'hidden', category: 'Tech' },
      ),
    ).toBe(true);
  });

  it('preserves preference_model and hide_on_open reasons across non-visibility mutations and updates on explicit hide/reject/restore', () => {
    const autoHidden = {
      id: 'pref-1',
      url: 'https://example.com/pref',
      title: 'Auto-hidden story',
      read: false,
      saved: false,
      hidden: true,
      thumbs_up: false,
      thumbs_down: false,
      hide_reason: 'preference_model' as const,
    };

    expect(applyMutationToArticle(autoHidden, 'read')).toMatchObject({
      read: true,
      hidden: true,
      hide_reason: 'preference_model',
    });
    expect(applyMutationToArticle(autoHidden, 'save')).toMatchObject({
      saved: true,
      hidden: true,
      hide_reason: 'preference_model',
    });

    const explicitlyHidden = applyMutationToArticle(autoHidden, 'hide');
    expect(explicitlyHidden).toMatchObject({
      hidden: true,
      hide_reason: 'manual_hide',
    });

    const rejected = applyMutationToArticle(autoHidden, 'thumbs_down');
    expect(rejected).toMatchObject({
      hidden: true,
      thumbs_down: true,
      rejected: true,
      hide_reason: 'rejected',
    });

    expect(applyMutationToArticle(rejected, 'restore')).toMatchObject({
      hidden: false,
      thumbs_down: false,
      rejected: false,
      hide_reason: null,
    });
  });
  it('includes pure hide_on_open read items in history visibility and clears pure hide_on_open on unread', () => {
    const autoHiddenRead = {
      id: 'auto-1',
      url: 'https://example.com/auto',
      title: 'Auto Hidden',
      read: true,
      hidden: true,
      hide_on_open: true,
      thumbs_down: false,
      cleared_at: null,
    };
    const manualHiddenRead = {
      ...autoHiddenRead,
      id: 'manual-1',
      hide_on_open: false,
    };

    expect(matchesOfflineVisibility(autoHiddenRead)).toBe(false);
    expect(matchesOfflineVisibility(autoHiddenRead, 'history')).toBe(true);
    expect(matchesOfflineVisibility(manualHiddenRead, 'history')).toBe(false);
    expect(
      matchesOfflineVisibility(
        { ...autoHiddenRead, thumbs_down: true },
        'history',
      ),
    ).toBe(false);

    expect(applyMutationToArticle(autoHiddenRead, 'unread')).toMatchObject({
      read: false,
      read_at: null,
      hidden: false,
      hide_on_open: false,
    });
    expect(applyMutationToArticle(manualHiddenRead, 'unread')).toMatchObject({
      read: false,
      hidden: true,
    });
  });
});
