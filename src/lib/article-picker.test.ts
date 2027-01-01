import { describe, expect, it } from 'vitest';
import {
  buildRandomArticleApiUrl,
  formatEmptyPickMessage,
} from '#lib/article-picker.ts';
import { pickOfflineRandomArticle } from '#lib/client/article-picker.ts';
import type { OfflineArticle } from '#lib/offline/index.ts';

function makeArticle(
  overrides: Partial<OfflineArticle> & { id: string },
): OfflineArticle {
  return {
    feed_id: 'feed-1',
    title: `Article ${overrides.id}`,
    url: `https://example.com/${overrides.id}`,
    summary: '',
    published_at: 1000,
    fetched_at: 1000,
    read: false,
    saved: false,
    hidden: false,
    rejected: false,
    thumbs_down: false,
    cleared_at: null,
    snoozed_until: null,
    feed_enabled: true,
    feed_hide_globally: false,
    reading_time_minutes: null,
    reading_progress_ratio: null,
    user_tags: [],
    ...overrides,
  };
}

describe('buildRandomArticleApiUrl', () => {
  it('builds query parameters cleanly for saved and unread scopes', () => {
    expect(buildRandomArticleApiUrl()).toBe('/api/articles/random?scope=saved');
    expect(
      buildRandomArticleApiUrl({
        scope: 'saved',
        maxMinutes: 5,
        excludeId: 'art-1',
        tag: 'Systems',
        unread: true,
        inProgress: true,
      }),
    ).toBe(
      '/api/articles/random?scope=saved&maxMinutes=5&excludeId=art-1&tag=systems&unread=1&inProgress=1',
    );
    expect(buildRandomArticleApiUrl({ scope: 'unread', maxMinutes: 0 })).toBe(
      '/api/articles/random?scope=unread',
    );
  });
});

describe('pickOfflineRandomArticle', () => {
  const now = 10_000;
  const corpus: OfflineArticle[] = [
    makeArticle({
      id: 'saved-3m',
      saved: true,
      read: false,
      reading_time_minutes: 3,
      user_tags: ['systems'],
    }),
    makeArticle({
      id: 'saved-5m',
      saved: true,
      read: true,
      reading_time_minutes: 5,
      reading_progress_ratio: 0.4,
      user_tags: ['design'],
    }),
    makeArticle({
      id: 'saved-15m',
      saved: true,
      read: false,
      reading_time_minutes: 15,
      cleared_at: 5000,
    }),
    makeArticle({
      id: 'saved-hidden',
      saved: true,
      hidden: true,
      reading_time_minutes: 2,
    }),
    makeArticle({
      id: 'saved-snoozed',
      saved: true,
      snoozed_until: now + 5000,
      reading_time_minutes: 2,
    }),
    makeArticle({
      id: 'unread-4m',
      saved: false,
      read: false,
      reading_time_minutes: 4,
    }),
    makeArticle({
      id: 'unread-cleared',
      saved: false,
      read: false,
      cleared_at: 5000,
      reading_time_minutes: 2,
    }),
    makeArticle({
      id: 'unread-paused',
      saved: false,
      read: false,
      feed_enabled: false,
      reading_time_minutes: 2,
    }),
  ];

  it('filters saved articles by maxMinutes, excludeId, unread, inProgress, and tag', () => {
    const shortPick = pickOfflineRandomArticle(corpus, {
      scope: 'saved',
      maxMinutes: 5,
      excludeId: 'saved-3m',
      now,
      random: () => 0,
    });
    expect(shortPick.totalMatching).toBe(1);
    expect(shortPick.article?.id).toBe('saved-5m');

    const unreadTagPick = pickOfflineRandomArticle(corpus, {
      scope: 'saved',
      unread: true,
      tag: 'Systems',
      now,
      random: () => 0,
    });
    expect(unreadTagPick.totalMatching).toBe(1);
    expect(unreadTagPick.article?.id).toBe('saved-3m');

    const inProgressPick = pickOfflineRandomArticle(corpus, {
      scope: 'saved',
      inProgress: true,
      now,
      random: () => 0,
    });
    expect(inProgressPick.totalMatching).toBe(1);
    expect(inProgressPick.article?.id).toBe('saved-5m');
  });

  it('filters unread scope by global visibility rules and returns null when empty', () => {
    const first = pickOfflineRandomArticle(corpus, {
      scope: 'unread',
      maxMinutes: 5,
      now,
      random: () => 0,
    });
    expect(first.totalMatching).toBe(2);
    expect(first.article?.id).toBe('saved-3m');

    const second = pickOfflineRandomArticle(corpus, {
      scope: 'unread',
      maxMinutes: 5,
      now,
      random: () => 0.99,
    });
    expect(second.totalMatching).toBe(2);
    expect(second.article?.id).toBe('unread-4m');

    const empty = pickOfflineRandomArticle(corpus, {
      scope: 'unread',
      maxMinutes: 1,
      now,
    });
    expect(empty).toEqual({ article: null, totalMatching: 0 });
  });
});

describe('formatEmptyPickMessage', () => {
  it('formats clear messages for time budgets and active filters', () => {
    expect(formatEmptyPickMessage({ scope: 'saved', maxMinutes: 5 })).toBe(
      'No saved articles of 5 min or less found.',
    );
    expect(
      formatEmptyPickMessage({ scope: 'saved', maxMinutes: 15, tag: 'design' }),
    ).toBe('No saved articles of 15 min or less match the active filters.');
    expect(formatEmptyPickMessage({ scope: 'unread' })).toBe(
      'No matching unread articles found.',
    );
  });
});
