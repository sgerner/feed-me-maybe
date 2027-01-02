import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRandomArticleApiUrl,
  formatEmptyPickMessage,
} from '#lib/article-picker.ts';
import {
  pickOfflineRandomArticle,
  pickRandomArticle,
} from '#lib/client/article-picker.ts';
import {
  clearSessionExpired,
  isSessionExpired,
} from '#lib/client/session-auth.ts';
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

describe('pickRandomArticle', () => {
  const cachedSaved = [
    makeArticle({
      id: 'cached-saved-3m',
      saved: true,
      read: false,
      reading_time_minutes: 3,
    }),
  ];

  beforeEach(() => {
    clearSessionExpired();
  });

  afterEach(() => {
    clearSessionExpired();
  });

  it('passes an AbortSignal in RequestInit to fetchImpl', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          article: makeArticle({ id: 'remote-1', saved: true }),
          totalMatching: 1,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const outcome = await pickRandomArticle({
      userScope: 'reader',
      scope: 'saved',
      maxMinutes: 5,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/articles/random?scope=saved&maxMinutes=5',
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
    expect(outcome.article?.id).toBe('remote-1');
    expect(outcome.offlineFallback).toBe(false);
  });

  it('falls back to cached articles on TimeoutError', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('Request timed out', 'TimeoutError');
    });

    const outcome = await pickRandomArticle({
      userScope: 'reader',
      scope: 'saved',
      maxMinutes: 5,
      cachedArticles: cachedSaved,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(outcome.offlineFallback).toBe(true);
    expect(outcome.article?.id).toBe('cached-saved-3m');
    expect(outcome.error).toBeUndefined();
  });

  it('falls back to cached articles on transient 503 when a cached article matches', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response('Service Unavailable', { status: 503 });
    });

    const outcome = await pickRandomArticle({
      userScope: 'reader',
      scope: 'saved',
      maxMinutes: 5,
      cachedArticles: cachedSaved,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(outcome.offlineFallback).toBe(true);
    expect(outcome.article?.id).toBe('cached-saved-3m');
    expect(outcome.error).toBeUndefined();
  });

  it('returns the generic picker error on transient 503 when no cached article matches', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response('Service Unavailable', { status: 503 });
    });

    const outcome = await pickRandomArticle({
      userScope: 'reader',
      scope: 'saved',
      maxMinutes: 1,
      cachedArticles: cachedSaved,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(outcome.article).toBeNull();
    expect(outcome.totalMatching).toBe(0);
    expect(outcome.offlineFallback).toBe(false);
    expect(outcome.error).toBe(
      'Could not pick an article right now. Please try again.',
    );
  });

  it('keeps 401 strict by marking session expired without offline fallback', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response('Unauthorized', { status: 401 });
    });

    const outcome = await pickRandomArticle({
      userScope: 'reader',
      scope: 'saved',
      cachedArticles: cachedSaved,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(isSessionExpired()).toBe(true);
    expect(outcome.article).toBeNull();
    expect(outcome.offlineFallback).toBe(false);
    expect(outcome.error).toBe(
      'Your session expired. Sign in again to pick an article.',
    );
  });

  it('returns generic error without offline fallback on non-transient 400', async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response('Bad Request', { status: 400 });
    });

    const outcome = await pickRandomArticle({
      userScope: 'reader',
      scope: 'saved',
      cachedArticles: cachedSaved,
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(isSessionExpired()).toBe(false);
    expect(outcome.article).toBeNull();
    expect(outcome.offlineFallback).toBe(false);
    expect(outcome.error).toBe(
      'Could not pick an article right now. Please try again.',
    );
  });

  it('falls back to cache when a timed-out body read rejects with AbortError', async () => {
    // Firefox: headers arrive, the body stalls, and json() rejects with AbortError.
    const timeout = new AbortController();
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(timeout.signal);
    const fetchImpl = vi.fn(async () => {
      const response = new Response('{}', { status: 200 });
      vi.spyOn(response, 'json').mockImplementation(async () => {
        timeout.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      return response;
    });

    try {
      const outcome = await pickRandomArticle({
        userScope: 'reader',
        scope: 'saved',
        cachedArticles: cachedSaved,
        fetchImpl: fetchImpl as typeof fetch,
      });

      expect(outcome.article?.id).toBe('cached-saved-3m');
      expect(outcome.offlineFallback).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    new DOMException('Request timed out', 'TimeoutError'),
    new TypeError('Failed to fetch'),
  ])(
    'reports an error, not an empty result, when $name has no cached match',
    async (failure) => {
      const outcome = await pickRandomArticle({
        userScope: 'reader',
        scope: 'saved',
        cachedArticles: [],
        fetchImpl: vi.fn(async () => {
          throw failure;
        }) as typeof fetch,
      });

      expect(outcome.article).toBeNull();
      expect(outcome.offlineFallback).toBe(false);
      expect(outcome.error).toBe(
        'Could not pick an article right now. Please try again.',
      );
    },
  );
});
