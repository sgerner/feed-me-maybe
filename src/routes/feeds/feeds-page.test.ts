import fs from 'node:fs';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { load } from './+page.server';
import FeedsPage from './+page.svelte';

describe('/feeds +page.server load', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-feeds-page-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('exposes lifecycle columns, suspended health_status, and MAX(a.published_at) as last_published_at while preserving unread counts on suspended feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const olderPostAt = now - 90 * 86_400_000;
    const latestPostAt = now - 2 * 86_400_000;

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, error_count,
        poll_suspended_reason, last_http_status, redirected_from_url,
        last_fetch_status, last_fetch_at, last_error, created_at, updated_at
      ) VALUES
        ('f-active', 'https://canonical.example/rss', 'Active Migrated', 'Tech', 1, 0, NULL, 200, 'https://old.example/rss', 'success', ?, '', ?, ?),
        ('f-410', 'https://retired.example/rss', 'Retired Blog', 'Essays', 1, 1, 'gone_410', 410, NULL, 'error', ?, 'HTTP error 410 (Gone)', ?, ?),
        ('f-paused', 'https://paused.example/rss', 'User Paused', 'Archive', 0, 0, NULL, NULL, NULL, 'never', NULL, '', ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, read, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at
      ) VALUES
        ('a-1', 'f-active', 'g1', 'https://canonical.example/1', 'Old Post', ?, 1, 0, 0, 0, ?, ?, ?),
        ('a-2', 'f-active', 'g2', 'https://canonical.example/2', 'Recent Post', ?, 0, 0, 0, 0, ?, ?, ?),
        ('a-3', 'f-410', 'g3', 'https://retired.example/farewell', 'Farewell Unread', ?, 0, 0, 0, 0, ?, ?, ?),
        ('a-4', 'f-paused', 'g4', 'https://paused.example/1', 'Paused Unread', ?, 0, 0, 0, 0, ?, ?, ?)`,
    ).run(
      olderPostAt,
      now,
      now,
      now,
      latestPostAt,
      now,
      now,
      now,
      olderPostAt,
      now,
      now,
      now,
      olderPostAt,
      now,
      now,
      now,
    );

    const data = (await load({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof load>[0])) as {
      feeds: Array<{
        id: string;
        enabled: number;
        poll_suspended_reason: string | null;
        last_http_status: number | null;
        redirected_from_url: string | null;
        last_published_at: number | null;
        unread_count: number;
        health_status: string;
      }>;
    };

    const active = data.feeds.find((f) => f.id === 'f-active')!;
    expect(active).toMatchObject({
      enabled: 1,
      poll_suspended_reason: null,
      last_http_status: 200,
      redirected_from_url: 'https://old.example/rss',
      last_published_at: latestPostAt,
      unread_count: 1,
      health_status: 'healthy',
    });

    const retired = data.feeds.find((f) => f.id === 'f-410')!;
    expect(retired).toMatchObject({
      enabled: 1,
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
      redirected_from_url: null,
      last_published_at: olderPostAt,
      unread_count: 1,
      health_status: 'suspended',
    });

    // Suspended feed retains enabled=1 so its unread story counts toward totalUnread, while user-paused (enabled=0) does not
    const totalUnread = data.feeds.reduce(
      (sum, feed) =>
        feed.enabled ? sum + Number(feed.unread_count || 0) : sum,
      0,
    );
    expect(totalUnread).toBe(2);
  });

  it('verifies stored credential decryption at runtime in /feeds load under matching and mismatched APP_SECRET', async () => {
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET =
      'feeds-page-secret-alpha-at-least-thirty-two-chars!';
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret } = await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    try {
      const encPw = protectFeedSecret('top-secret-pw');
      const encCookie = protectFeedSecret('sid=top-secret-cookie');
      db.prepare(
        `INSERT INTO feeds (
          id, url, title, enabled, auth_username, auth_password, cookie_header, created_at, updated_at
        ) VALUES ('f-secret', 'https://private.example/rss', 'Private Feed', 1, 'alice', ?, ?, ?, ?)`,
      ).run(encPw, encCookie, now, now);

      const matchingLoad = (await load({
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof load>[0])) as {
        feeds: Array<Record<string, unknown>>;
      };
      expect(matchingLoad.feeds[0]).toMatchObject({
        id: 'f-secret',
        has_auth_password: true,
        auth_password_unreadable: false,
        has_cookie_header: true,
        cookie_header_unreadable: false,
      });

      process.env.APP_SECRET =
        'feeds-page-secret-bravo-at-least-thirty-two-chars!';
      const mismatchedLoad = (await load({
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof load>[0])) as {
        feeds: Array<Record<string, unknown>>;
      };
      expect(mismatchedLoad.feeds[0]).toMatchObject({
        id: 'f-secret',
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
      });
      expect(JSON.stringify(mismatchedLoad)).not.toContain(encPw);
      expect(JSON.stringify(mismatchedLoad)).not.toContain('top-secret-pw');
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('computes undated fetched_at activity fallback, 30-day cadence/read/hidden metrics, dormancy, quiet-poll backoff, and dormant batch filter actions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { POST: batchPost } = await import('../api/feeds/batch/+server.ts');
    const db = getDb();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, poll_interval_mins, fetch_count_since_change,
        error_count, last_fetch_status, last_fetch_at, last_error, created_at, updated_at
      ) VALUES
        ('f-noisy', 'https://noisy.example/rss', 'Noisy Wire', 'News', 1, 30, 15, 0, 'success', ?, '', ?, ?),
        ('f-undated', 'https://undated.example/rss', 'Undated Digest', 'Tech', 1, 30, 0, 0, 'success', ?, '', ?, ?),
        ('f-dormant-empty', 'https://empty.example/rss', 'Silent Launch', 'Tech', 1, 30, 55, 0, 'success', ?, '', ?, ?),
        ('f-dormant-old', 'https://archive.example/rss', 'Quarterly Notes', 'Essays', 1, 30, 20, 0, 'success', ?, '', ?, ?)`,
    ).run(
      now - 5 * 60_000,
      now - 60 * dayMs,
      now,
      now - 5 * 60_000,
      now - 20 * dayMs,
      now,
      now - 5 * 60_000,
      now - 45 * dayMs,
      now,
      now - 5 * 60_000,
      now - 180 * dayMs,
      now,
    );

    const insertArt = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, read, hidden, rejected, thumbs_down, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );

    // f-noisy: 10 articles in 30d window (6 hidden = 60%, 3 read)
    for (let i = 1; i <= 10; i += 1) {
      const ts = now - i * dayMs;
      insertArt.run(
        `noisy-${i}`,
        'f-noisy',
        `g-noisy-${i}`,
        `https://noisy.example/${i}`,
        `Noisy ${i}`,
        ts,
        i <= 3 ? 1 : 0,
        i <= 6 ? 1 : 0,
        ts,
        ts,
        ts,
      );
    }

    // f-undated: published_at IS NULL, fetched 2 days ago
    const undatedFetchedAt = now - 2 * dayMs;
    insertArt.run(
      'undated-1',
      'f-undated',
      'g-undated-1',
      'https://undated.example/1',
      'Undated Entry',
      null,
      1,
      0,
      undatedFetchedAt,
      undatedFetchedAt,
      undatedFetchedAt,
    );

    // f-dormant-old: last post 120 days ago (> 90 days)
    const dormantOldAt = now - 120 * dayMs;
    insertArt.run(
      'old-1',
      'f-dormant-old',
      'g-old-1',
      'https://archive.example/1',
      'Old Essay',
      dormantOldAt,
      1,
      0,
      dormantOldAt,
      dormantOldAt,
      dormantOldAt,
    );

    const data = (await load({
      locals: { sessionId: 'sess-hygiene' },
    } as Parameters<typeof load>[0])) as {
      feeds: Array<Record<string, unknown>>;
    };

    const byId = new Map(data.feeds.map((f) => [f.id as string, f]));
    expect(byId.get('f-noisy')).toMatchObject({
      health_status: 'healthy',
      is_dormant: false,
      posts_30d: 10,
      tracked_30d: 10,
      posts_per_week: 2.3,
      read_count_30d: 3,
      read_rate_30d: 30,
      hidden_count_30d: 6,
      hidden_rate_30d: 60,
      effective_poll_interval_mins: 60,
      quiet_backoff_multiplier: 2,
    });
    expect(byId.get('f-undated')).toMatchObject({
      health_status: 'healthy',
      is_dormant: false,
      last_published_at: null,
      last_activity_at: undatedFetchedAt,
      last_activity_undated: true,
      posts_30d: 1,
      tracked_30d: 1,
      read_count_30d: 1,
      read_rate_30d: 100,
    });
    expect(byId.get('f-dormant-empty')).toMatchObject({
      health_status: 'dormant',
      is_dormant: true,
      unread_count: 0,
      visible_count: 0,
      total_items: 0,
      tracked_30d: 0,
      read_rate_30d: null,
      last_activity_at: null,
      effective_poll_interval_mins: 120,
      quiet_backoff_multiplier: 4,
    });
    expect(byId.get('f-dormant-old')).toMatchObject({
      health_status: 'dormant',
      is_dormant: true,
      total_items: 1,
      tracked_30d: 0,
      read_rate_30d: null,
      last_activity_at: dormantOldAt,
      last_activity_undated: false,
    });

    // Server-side batch endpoint supports statusFilter: 'dormant'
    const batchRes = await batchPost({
      locals: { sessionId: 'sess-hygiene' },
      request: new Request('http://localhost/api/feeds/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'disable',
          statusFilter: 'dormant',
        }),
      }),
    } as unknown as Parameters<typeof batchPost>[0]);
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as { updated: number };
    expect(batchJson.updated).toBe(2);

    const enabledRows = db
      .prepare('SELECT id, enabled FROM feeds ORDER BY id ASC')
      .all() as Array<{ id: string; enabled: number }>;
    expect(enabledRows).toEqual([
      { id: 'f-dormant-empty', enabled: 0 },
      { id: 'f-dormant-old', enabled: 0 },
      { id: 'f-noisy', enabled: 1 },
      { id: 'f-undated', enabled: 1 },
    ]);
  });

  it('computes read_rate_30d with rounding, excludes cleared articles via tracked_30d, and returns null when tracked_30d is zero', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, category, enabled, error_count, last_fetch_status, last_fetch_at, last_error, created_at, updated_at
      ) VALUES
        ('f-partial', 'https://partial.example/rss', 'Partial Read', 'Tech', 1, 0, 'success', ?, '', ?, ?),
        ('f-cleared-only', 'https://cleared.example/rss', 'Cleared Only', 'News', 1, 0, 'success', ?, '', ?, ?)`,
    ).run(now, now, now, now, now, now);

    const insertArt = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, published_at, read, hidden, rejected, thumbs_down, cleared_at, fetched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
    );

    // f-partial: 3 tracked (2 read => 67%) + 2 cleared (should not count in tracked_30d or read_count_30d)
    insertArt.run(
      'p-1',
      'f-partial',
      'gp-1',
      'https://partial.example/1',
      'Tracked Read 1',
      now - dayMs,
      1,
      null,
      now - dayMs,
      now - dayMs,
      now - dayMs,
    );
    insertArt.run(
      'p-2',
      'f-partial',
      'gp-2',
      'https://partial.example/2',
      'Tracked Read 2',
      now - 2 * dayMs,
      1,
      null,
      now - 2 * dayMs,
      now - 2 * dayMs,
      now - 2 * dayMs,
    );
    insertArt.run(
      'p-3',
      'f-partial',
      'gp-3',
      'https://partial.example/3',
      'Tracked Unread',
      now - 3 * dayMs,
      0,
      null,
      now - 3 * dayMs,
      now - 3 * dayMs,
      now - 3 * dayMs,
    );
    insertArt.run(
      'p-4',
      'f-partial',
      'gp-4',
      'https://partial.example/4',
      'Cleared Unread',
      now - 4 * dayMs,
      0,
      now - dayMs,
      now - 4 * dayMs,
      now - 4 * dayMs,
      now - 4 * dayMs,
    );
    insertArt.run(
      'p-5',
      'f-partial',
      'gp-5',
      'https://partial.example/5',
      'Cleared Read',
      now - 5 * dayMs,
      1,
      now - dayMs,
      now - 5 * dayMs,
      now - 5 * dayMs,
      now - 5 * dayMs,
    );

    // f-cleared-only: posts exist in 30d, but all are cleared => tracked_30d = 0, read_rate_30d = null
    insertArt.run(
      'c-1',
      'f-cleared-only',
      'gc-1',
      'https://cleared.example/1',
      'Cleared Item',
      now - dayMs,
      1,
      now - 1000,
      now - dayMs,
      now - dayMs,
      now - dayMs,
    );

    const data = (await load({
      locals: { sessionId: 'sess-read-rate' },
    } as Parameters<typeof load>[0])) as {
      feeds: Array<Record<string, unknown>>;
    };

    const byId = new Map(data.feeds.map((f) => [f.id as string, f]));
    expect(byId.get('f-partial')).toMatchObject({
      posts_30d: 5,
      tracked_30d: 3,
      read_count_30d: 2,
      read_rate_30d: 67,
    });
    expect(byId.get('f-cleared-only')).toMatchObject({
      posts_30d: 1,
      tracked_30d: 0,
      read_count_30d: 0,
      read_rate_30d: null,
    });
  });

  it('trims and bounds the subscribe query parameter into initialSubscribeUrl and preserves it across login returnTo', async () => {
    const { buildLoginHref, safeReturnTo } = await import('#lib/redirect.ts');

    const withSubscribe = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/feeds?subscribe=%20https%3A%2F%2Fexample.com%2Ffeed.xml%20',
      ),
    } as Parameters<typeof load>[0])) as {
      initialSubscribeUrl: string;
    };
    expect(withSubscribe.initialSubscribeUrl).toBe(
      'https://example.com/feed.xml',
    );

    const withWebFeed = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/feeds?subscribe=web%2Bfeed%3A%2F%2Fexample.com%2Frss.xml',
      ),
    } as Parameters<typeof load>[0])) as {
      initialSubscribeUrl: string;
    };
    expect(withWebFeed.initialSubscribeUrl).toBe(
      'web+feed://example.com/rss.xml',
    );

    const withBlank = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/feeds?subscribe=%20%20%20'),
    } as Parameters<typeof load>[0])) as {
      initialSubscribeUrl: string;
    };
    expect(withBlank.initialSubscribeUrl).toBe('');

    const tooLong = `https://example.com/${'a'.repeat(2050)}`;
    const withOversized = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/feeds?subscribe=${encodeURIComponent(tooLong)}`,
      ),
    } as Parameters<typeof load>[0])) as {
      initialSubscribeUrl: string;
    };
    expect(withOversized.initialSubscribeUrl).toBe('');

    const withoutSubscribe = (await load({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/feeds'),
    } as Parameters<typeof load>[0])) as {
      initialSubscribeUrl: string;
    };
    expect(withoutSubscribe.initialSubscribeUrl).toBe('');

    const handoffPath = '/feeds?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml';
    const loginHref = buildLoginHref(handoffPath);
    const parsedLogin = new URL(loginHref, 'http://localhost');
    expect(parsedLogin.pathname).toBe('/login');
    expect(safeReturnTo(parsedLogin.searchParams.get('returnTo'))).toBe(
      handoffPath,
    );
  });

  it('extracts Web Share Target URLs and handles into initialSubscribeUrl with precedence, safety, and login returnTo preservation', async () => {
    const { buildLoginHref, safeReturnTo } = await import('#lib/redirect.ts');

    const loadInitialUrl = async (query: string) =>
      (
        (await load({
          locals: { sessionId: 'sess-1' },
          url: new URL(`http://localhost/feeds${query}`),
        } as Parameters<typeof load>[0])) as {
          initialSubscribeUrl: string;
        }
      ).initialSubscribeUrl;

    // Direct share_url
    expect(
      await loadInitialUrl(
        `?share_url=${encodeURIComponent('https://example.com/rss.xml')}`,
      ),
    ).toBe('https://example.com/rss.xml');

    // Android-style share_text prose with embedded URL, newlines, quotes, and trailing punctuation
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Great article!\nRead it at (https://blog.example.com/feed.xml).')}&share_title=Blog`,
      ),
    ).toBe('https://blog.example.com/feed.xml');

    // Balanced parentheses in URLs are preserved while outer punctuation is trimmed
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('See (https://en.wikipedia.org/wiki/RSS_(file_format)), thanks!')}`,
      ),
    ).toBe('https://en.wikipedia.org/wiki/RSS_(file_format)');

    // share_title fallback when share_url and share_text have no URL
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Worth following')}&share_title=${encodeURIComponent('https://title.example.com/atom.xml')}`,
      ),
    ).toBe('https://title.example.com/atom.xml');

    // Precedence: subscribe > share_url > share_text > share_title
    expect(
      await loadInitialUrl(
        `?subscribe=${encodeURIComponent('https://subscribe.example.com/rss.xml')}&share_url=${encodeURIComponent('https://share-url.example.com/rss.xml')}&share_text=${encodeURIComponent('https://share-text.example.com/rss.xml')}`,
      ),
    ).toBe('https://subscribe.example.com/rss.xml');
    expect(
      await loadInitialUrl(
        `?share_url=${encodeURIComponent('https://share-url.example.com/rss.xml')}&share_text=${encodeURIComponent('https://share-text.example.com/rss.xml')}&share_title=${encodeURIComponent('https://share-title.example.com/rss.xml')}`,
      ),
    ).toBe('https://share-url.example.com/rss.xml');
    expect(
      await loadInitialUrl(
        `?share_url=not-a-url&share_text=${encodeURIComponent('Follow https://share-text.example.com/rss.xml')}&share_title=${encodeURIComponent('https://share-title.example.com/rss.xml')}`,
      ),
    ).toBe('https://share-text.example.com/rss.xml');

    // web+feed: and feed:// links inside share_text
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Subscribe via web+feed://example.com/feed.xml!')}`,
      ),
    ).toBe('web+feed://example.com/feed.xml');
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Try feed:https://example.com/atom.xml,')}`,
      ),
    ).toBe('feed:https://example.com/atom.xml');

    // Supported Mastodon and Bluesky @handles
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Follow @alice@mastodon.social!')}`,
      ),
    ).toBe('@alice@mastodon.social');
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Check out (@alice.bsky.social).')}`,
      ),
    ).toBe('@alice.bsky.social');

    // Plain text, unsafe schemes, invalid URLs, and oversized payloads are rejected
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('Just plain text without any link or handle')}&share_title=Note`,
      ),
    ).toBe('');
    expect(
      await loadInitialUrl(
        `?share_url=${encodeURIComponent('javascript:alert(1)')}`,
      ),
    ).toBe('');
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('data:text/html,<script>alert(1)</script>')}`,
      ),
    ).toBe('');
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent('web+feed://javascript:alert(1)')}`,
      ),
    ).toBe('');
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent(`https://example.com/${'a'.repeat(2050)}`)}`,
      ),
    ).toBe('');
    expect(
      await loadInitialUrl(
        `?share_text=${encodeURIComponent(`${'x'.repeat(2050)} https://example.com/feed.xml`)}`,
      ),
    ).toBe('');

    // Login redirect preserves Web Share Target query string in returnTo
    const shareHandoffPath =
      '/feeds?share_text=Check+out+https%3A%2F%2Fexample.com%2Ffeed.xml&share_title=Example';
    const loginHref = buildLoginHref(shareHandoffPath);
    const parsedLogin = new URL(loginHref, 'http://localhost');
    expect(parsedLogin.pathname).toBe('/login');
    expect(safeReturnTo(parsedLogin.searchParams.get('returnTo'))).toBe(
      shareHandoffPath,
    );
  });
});

const repoRoot = process.cwd();

function makeFeedsFixture() {
  const now = Date.now();
  return [
    {
      id: 'feed-healthy',
      url: 'https://healthy.example.com/rss.xml',
      title: 'Healthy Engineering Weekly',
      category: 'Distributed Systems & Infrastructure Architecture',
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: 'success',
      last_fetch_at: now - 5 * 60_000,
      last_error: null,
      health_status: 'healthy',
      health_stale: false,
      unread_count: 12,
      saved_count: 4,
      visible_count: 28,
    },
    {
      id: 'feed-never-synced',
      url: 'https://neversynced.example.com/atom.xml',
      title: 'Pending First Sync Feed',
      category: null,
      icon_url: null,
      enabled: 1,
      error_count: 0,
      last_fetch_status: null,
      last_fetch_at: null,
      last_error: null,
      health_status: 'never',
      health_stale: false,
      unread_count: 0,
      saved_count: 0,
      visible_count: 0,
    },
    {
      id: 'feed-errored',
      url: 'https://broken.example.com/feed.xml',
      title: 'Broken Upstream Feed',
      category: 'Operations',
      icon_url: null,
      enabled: 1,
      error_count: 3,
      last_fetch_status: 'error',
      last_fetch_at: now - 45 * 60_000,
      last_error:
        'Upstream HTTP 503 Service Unavailable while fetching XML feed payload from origin server',
      health_status: 'error',
      health_stale: false,
      unread_count: 2,
      saved_count: 1,
      visible_count: 9,
    },
  ];
}

describe('/feeds +page.svelte category button target sizing and spacing', () => {
  it('renders Edit category with .btn and 24x24px minimum target utilities across healthy, Never synced, and last_error cards', () => {
    const feeds = makeFeedsFixture();
    const { body } = render(FeedsPage, {
      props: {
        data: {
          feeds,
        },
      },
      context: new Map([['openAddFeed', () => undefined]]),
    });

    const { document } = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    );

    expect(document.body.textContent).toContain('Healthy');
    expect(document.body.textContent).toContain('Never synced');
    expect(document.body.textContent).toContain(
      'Upstream HTTP 503 Service Unavailable',
    );

    const editButtons = Array.from(document.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.trim() === 'Edit category',
    );
    expect(editButtons).toHaveLength(3);

    for (const button of editButtons) {
      expect(button.getAttribute('type')).toBe('button');
      const classes = new Set(
        (button.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      for (const expectedClass of [
        'btn',
        'preset-tonal',
        'inline-flex',
        'min-h-6',
        'min-w-6',
        'shrink-0',
        'items-center',
        'justify-center',
        'px-2.5',
        'py-1',
        'text-xs',
      ]) {
        expect(classes.has(expectedClass)).toBe(true);
      }
      expect(classes.has('hover:underline')).toBe(false);

      const row = button.parentElement;
      expect(row).not.toBeNull();
      const rowClasses = new Set(
        (row?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(rowClasses.has('flex')).toBe(true);
      expect(rowClasses.has('items-center')).toBe(true);
      expect(rowClasses.has('justify-between')).toBe(true);
      expect(rowClasses.has('gap-2')).toBe(true);

      const labelSpan = row?.querySelector('span');
      expect(labelSpan).not.toBeNull();
      const labelClasses = new Set(
        (labelSpan?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(labelClasses.has('min-w-0')).toBe(true);
      expect(labelClasses.has('truncate')).toBe(true);

      const wrapper = row?.parentElement;
      expect(wrapper).not.toBeNull();
      const wrapperClasses = new Set(
        (wrapper?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(wrapperClasses.has('my-3')).toBe(true);
      expect(wrapperClasses.has('mt-3')).toBe(false);

      const card = wrapper?.parentElement;
      expect(card).not.toBeNull();
      const cardClasses = new Set(
        (card?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(cardClasses.has('min-w-0')).toBe(true);

      const statsLink = wrapper?.nextElementSibling;
      expect(statsLink?.tagName.toLowerCase()).toBe('a');
      expect(statsLink?.getAttribute('href')).toMatch(/^\/feeds\/feed-/);
      const statsClasses = new Set(
        (statsLink?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean),
      );
      expect(statsClasses.has('mt-auto')).toBe(true);
    }
  });

  it('keeps min-h-6 and min-w-6 on inline category Save and Cancel buttons', () => {
    const template = fs.readFileSync(
      path.join(repoRoot, 'src/routes/feeds/+page.svelte'),
      'utf8',
    );
    const saveMatch = template.match(
      /<button\s+type="submit"\s+class="([^"]+)"\s+aria-disabled=\{savingCategory\}[\s\S]*?>\s*Save\s*<\/button>/,
    );
    const cancelMatch = template.match(
      /<button\s+type="button"\s+class="([^"]+)"\s+aria-disabled=\{savingCategory\}[\s\S]*?cancelCategoryEdit\(\)[\s\S]*?>\s*Cancel\s*<\/button>/,
    );

    expect(saveMatch).not.toBeNull();
    expect(cancelMatch).not.toBeNull();

    const saveClasses = new Set(saveMatch![1].split(/\s+/).filter(Boolean));
    expect(saveClasses.has('btn')).toBe(true);
    expect(saveClasses.has('min-h-6')).toBe(true);
    expect(saveClasses.has('min-w-6')).toBe(true);

    const cancelClasses = new Set(cancelMatch![1].split(/\s+/).filter(Boolean));
    expect(cancelClasses.has('btn')).toBe(true);
    expect(cancelClasses.has('min-h-6')).toBe(true);
    expect(cancelClasses.has('min-w-6')).toBe(true);
  });
});
