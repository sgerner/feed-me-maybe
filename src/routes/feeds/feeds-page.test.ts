import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { load } from './+page.server';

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
        poll_suspended_reason: string | null;
        last_http_status: number | null;
        redirected_from_url: string | null;
        last_published_at: number | null;
        unread_count: number;
        health_status: string;
      }>;
      totalUnread: number;
    };

    const active = data.feeds.find((f) => f.id === 'f-active')!;
    expect(active).toMatchObject({
      poll_suspended_reason: null,
      last_http_status: 200,
      redirected_from_url: 'https://old.example/rss',
      last_published_at: latestPostAt,
      unread_count: 1,
      health_status: 'healthy',
    });

    const retired = data.feeds.find((f) => f.id === 'f-410')!;
    expect(retired).toMatchObject({
      poll_suspended_reason: 'gone_410',
      last_http_status: 410,
      redirected_from_url: null,
      last_published_at: olderPostAt,
      unread_count: 1,
      health_status: 'suspended',
    });

    // Suspended feed retains enabled=1 so its unread story counts toward totalUnread, while user-paused (enabled=0) does not
    expect(data.totalUnread).toBe(2);
  });
});
