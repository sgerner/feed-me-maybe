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
    const { normalizeFeedUrl } = await import('./feed-management');

    expect(
      normalizeFeedUrl('HTTPS://EXAMPLE.COM:443/rss/?b=2&a=1#tracking'),
    ).toBe('https://example.com/rss/?b=2&a=1');
    expect(normalizeFeedUrl('https://example.com/feed/?rss')).toBe(
      'https://example.com/feed/?rss',
    );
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

  it('caches discovered candidates per session with 5-minute TTL, strict max entry bounds, and untouched lazy sanitization getters', async () => {
    const { vi } = await import('vitest');
    const {
      DISCOVERY_CACHE_TTL_MS,
      MAX_DISCOVERY_CACHE_ENTRIES,
      cacheDiscoveredFeedCandidates,
      clearDiscoveryCache,
      deleteCachedDiscovery,
      getCachedDiscoveryCandidate,
      getDiscoveryCacheSize,
    } = await import('./feed-management');
    const { attachLazySanitizedBodies, getRawFetchedItemBodies } =
      await import('#lib/server/feed/fetcher.ts');
    const formatMod = await import('#lib/utils/format.ts');

    clearDiscoveryCache();
    const sanitizeSpy = vi.spyOn(formatMod, 'sanitizeHtml');
    try {
      const lazyItem = attachLazySanitizedBodies(
        {
          guid: 'lazy-cached-1',
          url: 'https://example.com/posts/1',
          title: 'Lazy Cached Post',
          categories: [],
        },
        {
          rawSummary: '<p>Lazy summary</p>',
          summaryBase: 'https://example.com/posts/1',
          rawContent: '<p><strong>Lazy content</strong></p>',
          contentBase: 'https://example.com/posts/1',
        },
      );
      const baseTime = 1_700_000_000_000;
      const candidate = {
        url: 'https://example.com/posts.xml',
        title: 'Articles Stream',
        format: 'rss' as const,
        type: 'rss' as const,
        useProxy: true,
        autoEnabledProxy: true,
        hasStreamTitle: true,
        fetchResult: {
          success: true,
          subscriptionUrl: 'https://example.com/posts.xml',
          title: 'Example Site',
          items: [lazyItem],
        },
      };

      const token = cacheDiscoveredFeedCandidates({
        sessionId: 'session-a',
        sourceUrl: 'https://example.com',
        candidates: [candidate],
        now: baseTime,
      });

      // Caching and reading must not trigger sanitizeHtml or strip raw bodies symbol
      expect(sanitizeSpy).not.toHaveBeenCalled();

      // Wrong session cannot read or delete session-a's cached entry
      expect(
        getCachedDiscoveryCandidate({
          token,
          sessionId: 'session-b',
          url: 'https://example.com/posts.xml',
          now: baseTime + 1_000,
        }),
      ).toBeNull();
      deleteCachedDiscovery(token, 'session-b');

      const hit = getCachedDiscoveryCandidate({
        token,
        sessionId: 'session-a',
        url: 'HTTPS://EXAMPLE.COM:443/posts.xml#frag',
        now: baseTime + DISCOVERY_CACHE_TTL_MS - 1,
      });
      expect(hit).not.toBeNull();
      expect(hit?.useProxy).toBe(true);
      expect(hit?.hasStreamTitle).toBe(true);
      expect(sanitizeSpy).not.toHaveBeenCalled();
      expect(getRawFetchedItemBodies(hit!.fetchResult.items[0])).toMatchObject({
        rawSummary: '<p>Lazy summary</p>',
        rawContent: '<p><strong>Lazy content</strong></p>',
      });

      // Expires strictly at 5 minutes
      expect(
        getCachedDiscoveryCandidate({
          token,
          sessionId: 'session-a',
          url: 'https://example.com/posts.xml',
          now: baseTime + DISCOVERY_CACHE_TTL_MS,
        }),
      ).toBeNull();

      // Strictly enforces MAX_DISCOVERY_CACHE_ENTRIES by evicting oldest entries
      const tokens: string[] = [];
      for (let i = 0; i < MAX_DISCOVERY_CACHE_ENTRIES + 5; i += 1) {
        tokens.push(
          cacheDiscoveredFeedCandidates({
            sessionId: 'session-a',
            sourceUrl: `https://example.com/${i}`,
            candidates: [candidate],
            now: baseTime + i,
          }),
        );
      }
      expect(getDiscoveryCacheSize(baseTime + 100)).toBe(
        MAX_DISCOVERY_CACHE_ENTRIES,
      );
      expect(
        getCachedDiscoveryCandidate({
          token: tokens[0],
          sessionId: 'session-a',
          url: 'https://example.com/posts.xml',
          now: baseTime + 100,
        }),
      ).toBeNull();
      expect(
        getCachedDiscoveryCandidate({
          token: tokens.at(-1)!,
          sessionId: 'session-a',
          url: 'https://example.com/posts.xml',
          now: baseTime + 100,
        }),
      ).not.toBeNull();
    } finally {
      sanitizeSpy.mockRestore();
      clearDiscoveryCache();
    }
  });

  it('retries blocked primary candidate via proxyBaseUrl while preserving unproxied sibling candidates', async () => {
    const { vi } = await import('vitest');
    const dns = await import('node:dns/promises');
    const dnsSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const fetchMock = vi.fn(async (input: string | URL) => {
      const target = String(input);
      if (target === 'https://multi.example.com/') {
        return new Response(
          `<!doctype html><html><head>
            <link rel="alternate" type="application/rss+xml" title="Articles" href="/posts.xml">
            <link rel="alternate" type="application/rss+xml" title="Comments" href="/comments.xml">
          </head></html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      }
      if (target === 'https://multi.example.com/posts.xml') {
        return new Response('Blocked', {
          status: 403,
          headers: { 'content-type': 'text/plain' },
        });
      }
      if (
        target ===
        'https://proxy.example.workers.dev/?url=https%3A%2F%2Fmulti.example.com%2Fposts.xml'
      ) {
        return new Response(
          '<rss version="2.0"><channel><title>Multi Site</title></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      if (target === 'https://multi.example.com/comments.xml') {
        return new Response(
          '<rss version="2.0"><channel><title>Multi Site</title></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml' } },
        );
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const { discoverAndValidateFeedSource } =
        await import('./feed-management');
      const discovered = await discoverAndValidateFeedSource({
        url: 'https://multi.example.com/',
        proxyBaseUrl: 'https://proxy.example.workers.dev',
      });
      expect(discovered.ok).toBe(true);
      if (discovered.ok) {
        expect(discovered.candidates).toHaveLength(2);
        expect(discovered.candidates[0]).toMatchObject({
          url: 'https://multi.example.com/posts.xml',
          title: 'Articles',
          useProxy: true,
          autoEnabledProxy: true,
          hasStreamTitle: true,
        });
        expect(discovered.candidates[1]).toMatchObject({
          url: 'https://multi.example.com/comments.xml',
          title: 'Comments',
          useProxy: false,
          autoEnabledProxy: false,
          hasStreamTitle: true,
        });
      }
    } finally {
      dnsSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
