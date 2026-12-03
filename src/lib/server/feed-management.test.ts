import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('feed management', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feed-mgmt-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('clears feed articles without deleting learned preferences', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { clearFeedArticles } = await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-clear', 'https://example.com/rss', 'Clear Feed', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'article-clear',
      'feed-clear',
      'https://example.com/a',
      'Article',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, saved, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'article-clear-saved',
      'feed-clear',
      'https://example.com/saved',
      'Saved article',
      now,
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('interaction-clear', 'article-clear', 'hide', now, '{}');
    db.prepare(
      'INSERT OR REPLACE INTO user_preference_memory (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'pref-clear',
      'topic:obituary',
      'topic',
      'negative',
      0.8,
      3,
      now,
      '',
      now,
    );

    const result = clearFeedArticles('feed-clear');
    const articles = db
      .prepare(
        'SELECT COUNT(*) as c FROM articles WHERE feed_id = ? AND hidden = 0',
      )
      .get('feed-clear') as {
      c: number;
    };
    const totalArticles = db
      .prepare('SELECT COUNT(*) as c FROM articles WHERE feed_id = ?')
      .get('feed-clear') as {
      c: number;
    };
    const interactions = db
      .prepare(
        'SELECT COUNT(*) as c FROM user_interactions WHERE article_id = ?',
      )
      .get('article-clear') as {
      c: number;
    };
    const pref = db
      .prepare('SELECT COUNT(*) as c FROM user_preference_memory WHERE id = ?')
      .get('pref-clear') as {
      c: number;
    };

    expect(result).toEqual({ cleared: 1, preservedSaved: 1 });
    expect(articles.c).toBe(1); // Saved article remains visible
    expect(totalArticles.c).toBe(2); // Articles remain in DB
    const cleared = db
      .prepare('SELECT hidden, read, cleared_at FROM articles WHERE id = ?')
      .get('article-clear') as {
      hidden: number;
      read: number;
      cleared_at: number | null;
    };
    expect(cleared.hidden).toBe(1);
    expect(cleared.read).toBe(1);
    expect(cleared.cleared_at).toBeTruthy();
    const recovery = await import('./article-state');
    expect(
      recovery
        .listRecoveryArticles({ feedId: 'feed-clear' })
        .articles.map((article) => article.id),
    ).not.toContain('article-clear');
    expect(recovery.getUnreadCounts().totalUnread).toBe(1); // Only saved unread article remains
    expect(interactions.c).toBe(1); // Interactions preserved
    expect(pref.c).toBe(1);
  });

  it('normalizes feed URLs without changing trailing slashes or query strings', async () => {
    const { normalizeFeedInputUrl, normalizeFeedUrl } =
      await import('./feed-management');
    const { validatePublicUrl } = await import('./network');

    expect(
      normalizeFeedUrl('HTTPS://EXAMPLE.COM:443/rss/?b=2&a=1#tracking'),
    ).toBe('https://example.com/rss/?b=2&a=1');
    expect(normalizeFeedUrl('https://example.com/feed/?rss')).toBe(
      'https://example.com/feed/?rss',
    );
    expect(
      normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl('example.com/feed.xml')).href,
      ),
    ).toBe('https://example.com/feed.xml');
    expect(
      normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl('r/sveltejs')).href,
      ),
    ).toBe('https://www.reddit.com/r/sveltejs');
    expect(
      normalizeFeedUrl(
        validatePublicUrl(normalizeFeedInputUrl('/u/sgerner')).href,
      ),
    ).toBe('https://www.reddit.com/u/sgerner');

    for (const unsafe of [
      'ftp://example.com/rss.xml',
      'javascript:alert(1)',
      'localhost:5173/rss',
      '10.0.0.1/rss',
    ]) {
      expect(() => validatePublicUrl(normalizeFeedInputUrl(unsafe))).toThrow();
    }
  });

  it('calculates adaptive polling intervals', async () => {
    const { getEffectivePollIntervalMins } = await import('./feed-management');

    expect(getEffectivePollIntervalMins(null, 0, 15)).toBe(15);
    expect(getEffectivePollIntervalMins(5, 11, 15)).toBe(10);
    expect(getEffectivePollIntervalMins(5, 51, 15)).toBe(20);
    expect(getEffectivePollIntervalMins(null, 0, 15, 2)).toBe(60);
  });

  it('reports healthy, stale, and error feed states with next due time', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getFeedHealth } = await import('./feed-management');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `
        INSERT OR REPLACE INTO feeds (
          id, url, enabled, poll_interval_mins, fetch_count_since_change,
          error_count, last_fetch_status, last_fetch_at, last_error,
          created_at, updated_at
        ) VALUES (?, ?, 1, ?, 0, 0, 'success', ?, '', ?, ?)
      `,
    ).run(
      'feed-health',
      'https://example.com/health',
      15,
      now - 5 * 60_000,
      now,
      now,
    );

    const healthy = getFeedHealth('feed-health', now);
    expect(healthy?.status).toBe('healthy');
    expect(healthy?.stale).toBe(false);
    expect(healthy?.ageMins).toBe(5);
    expect(healthy?.nextDueAt).toBe(now + 10 * 60_000);

    db.prepare('UPDATE feeds SET last_fetch_at = ? WHERE id = ?').run(
      now - 31 * 60_000,
      'feed-health',
    );
    const stale = getFeedHealth('feed-health', now);
    expect(stale?.status).toBe('stale');
    expect(stale?.stale).toBe(true);

    db.prepare(
      "UPDATE feeds SET last_fetch_status = 'error', error_count = 2, last_error = ? WHERE id = ?",
    ).run('HTTP error 503', 'feed-health');
    const errorState = getFeedHealth('feed-health', now);
    expect(errorState?.status).toBe('error');
    expect(errorState?.errorCount).toBe(2);
    expect(errorState?.lastError).toBe('HTTP error 503');
  });

  it('normalizes multi-feed discovery candidates while preserving descriptive link titles and formats', async () => {
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { vi } = await import('vitest');
    const spy = vi.spyOn(fetcher, 'fetchFeed').mockResolvedValueOnce({
      success: true,
      subscriptionUrl: 'https://EXAMPLE.com:443/posts.xml#top',
      title: 'Example Site',
      format: 'rss',
      items: [],
      discoveredFeeds: [
        {
          url: 'https://EXAMPLE.com:443/posts.xml#top',
          linkTitle: 'RSS',
          mimeType: 'application/rss+xml',
          format: 'rss',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://EXAMPLE.com:443/posts.xml#top',
            title: 'Example Site',
            format: 'rss',
            items: [],
          },
        },
        {
          url: 'https://example.com/comments.atom',
          linkTitle: 'Comments Feed',
          mimeType: 'application/atom+xml',
          format: 'atom',
          fetchResult: {
            success: true,
            subscriptionUrl: 'https://example.com/comments.atom',
            title: 'Example Site',
            format: 'atom',
            items: [],
          },
        },
      ],
    });

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const discovered = await discoverAndValidateFeedSource({
        url: 'https://example.com',
      });
      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(discovered.candidates).toHaveLength(2);
        expect(discovered.candidates[0]).toMatchObject({
          url: 'https://example.com/posts.xml',
          title: 'Example Site',
          format: 'rss',
          type: 'rss',
          hasStreamTitle: false,
        });
        expect(discovered.candidates[1]).toMatchObject({
          url: 'https://example.com/comments.atom',
          title: 'Comments Feed',
          format: 'atom',
          type: 'atom',
          hasStreamTitle: true,
        });
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('skips external proxy fallback when Authorization or Cookie headers exist while allowing proxy with User-Agent only', async () => {
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { vi } = await import('vitest');
    const spy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockResolvedValue({ success: false, items: [], error: 'HTTP 401' });

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const basicHeader = `Basic ${Buffer.from(['user', 'pass'].join(':')).toString('base64')}`;

      // Sensitive Authorization header skips proxy fallback (only 1 direct call)
      const withAuth = await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        authorization: basicHeader,
        userAgent: 'CustomUA/1.0',
      });
      expect(withAuth.ok).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenLastCalledWith(
        'https://members.example.com/feed.xml',
        expect.objectContaining({
          proxyBaseUrl: undefined,
          authorization: basicHeader,
          userAgent: 'CustomUA/1.0',
        }),
      );

      // Cross-origin permanent redirect failing 401 after stripping credentials prompts explicit reauthorization
      spy.mockResolvedValueOnce({
        success: false,
        items: [],
        httpStatus: 401,
        permanentRedirect: true,
        subscriptionUrl: 'https://new-origin.example.org/private.xml',
        error: 'HTTP error 401',
      });
      const redirectedAuthFailure = await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        authorization: basicHeader,
      });
      expect(redirectedAuthFailure).toMatchObject({
        ok: false,
        error:
          'Feed permanently redirects to a new origin (https://new-origin.example.org/private.xml); enter that URL directly to authorize credentials for the new origin.',
      });

      spy.mockClear();

      // Sensitive Cookie header skips proxy fallback (only 1 direct call)
      await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        cookie: 'sid=abc',
      });
      expect(spy).toHaveBeenCalledTimes(1);

      spy.mockClear();

      // User-Agent alone still falls back to proxy on direct failure (2 calls)
      await discoverAndValidateFeedSource({
        url: 'https://members.example.com/feed.xml',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        userAgent: 'CustomUA/1.0',
      });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenLastCalledWith(
        'https://members.example.com/feed.xml',
        expect.objectContaining({
          proxyBaseUrl: 'https://proxy.example.workers.dev',
          userAgent: 'CustomUA/1.0',
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('returns an empty object from parseRedditSourceMetadata for JSON "null" and non-string originalUrl values', async () => {
    const { parseRedditSourceMetadata } = await import('./feed-management');

    expect(parseRedditSourceMetadata('null')).toEqual({});
    expect(parseRedditSourceMetadata(null)).toEqual({});
    expect(parseRedditSourceMetadata(undefined)).toEqual({});
    expect(parseRedditSourceMetadata('')).toEqual({});
    expect(parseRedditSourceMetadata('[]')).toEqual({});
    expect(parseRedditSourceMetadata('{"originalUrl":123}')).toEqual({});
    expect(parseRedditSourceMetadata('{invalid')).toEqual({});
    expect(
      parseRedditSourceMetadata(
        '{"originalUrl":"https://old.reddit.com/r/sveltejs"}',
      ),
    ).toEqual({ originalUrl: 'https://old.reddit.com/r/sveltejs' });
  });

  it('fetches directly without HTML autodiscovery when discover is false and retries via proxy with a fresh attempt deadline', async () => {
    const fetcher = await import('#lib/server/feed/fetcher.ts');
    const { vi } = await import('vitest');
    const calls: Array<{
      url: string;
      discover?: boolean;
      proxyBaseUrl?: string;
      fallbackProxyBaseUrl?: string;
      abortedAtStart: boolean;
    }> = [];

    const spy = vi
      .spyOn(fetcher, 'fetchFeed')
      .mockImplementationOnce(async (url, opts) => {
        calls.push({
          url,
          discover: opts?.discover,
          proxyBaseUrl: opts?.proxyBaseUrl,
          fallbackProxyBaseUrl: opts?.fallbackProxyBaseUrl,
          abortedAtStart: Boolean(opts?.deadline?.aborted),
        });
        return {
          success: false,
          items: [],
          httpStatus: 403,
          error: 'Direct fetch blocked',
        };
      })
      .mockImplementationOnce(async (url, opts) => {
        calls.push({
          url,
          discover: opts?.discover,
          proxyBaseUrl: opts?.proxyBaseUrl,
          fallbackProxyBaseUrl: opts?.fallbackProxyBaseUrl,
          abortedAtStart: Boolean(opts?.deadline?.aborted),
        });
        return {
          success: true,
          subscriptionUrl: 'https://dual.example.com/feed',
          title: 'Direct JSON Stream',
          format: 'json',
          items: [],
        };
      });

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const discovered = await discoverAndValidateFeedSource({
        url: 'https://dual.example.com/feed',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
        discover: false,
      });

      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(discovered).toMatchObject({
          normalizedUrl: 'https://dual.example.com/feed',
          format: 'json',
          useProxy: true,
          autoEnabledProxy: true,
          defaultTitle: 'Direct JSON Stream',
        });
      }
      expect(calls).toEqual([
        {
          url: 'https://dual.example.com/feed',
          discover: false,
          proxyBaseUrl: undefined,
          fallbackProxyBaseUrl: undefined,
          abortedAtStart: false,
        },
        {
          url: 'https://dual.example.com/feed',
          discover: false,
          proxyBaseUrl: 'https://proxy.example.workers.dev',
          fallbackProxyBaseUrl: undefined,
          abortedAtStart: false,
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});
