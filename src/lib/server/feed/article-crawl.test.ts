import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

vi.mock('#lib/server/archive.ts', () => ({
  fetchPublisherArticle: vi.fn(),
}));
vi.mock('#lib/server/ai/runtime.ts', () => ({
  isAiProcessingConfigured: vi.fn(() => false),
}));
vi.mock('#lib/server/proxy.ts', () => ({
  getConfiguredProxyBaseUrl: vi.fn(() => 'https://proxy.example.workers.dev'),
}));

describe('processArticleCrawlJob origin-scoped feed auth and headers', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-article-crawl-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    vi.mocked(fetchPublisherArticle).mockReset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('attaches User-Agent, Authorization, and Cookie for matching publisher origins and strips credentials on cross-origin links', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { protectFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, site_url, title, enabled, use_proxy, fetch_full_text,
        css_selector, auth_username, auth_password, cookie_header, user_agent,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-private',
      'https://members.example.com/rss.xml',
      // Untrusted site_url pointing elsewhere must never authorize credential forwarding
      'https://external-link.example.org',
      'Members Feed',
      'article .body',
      'subscriber',
      protectFeedSecret('sub-pass'),
      protectFeedSecret('tier=gold'),
      'MembersReader/1.0',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Short teaser', '<p>Short teaser</p>', ?, ?, ?),
              (?, ?, ?, ?, 'Short teaser', '<p>Short teaser</p>', ?, ?, ?)`,
    ).run(
      'art-same-origin',
      'feed-private',
      'https://members.example.com/posts/deep-dive',
      'Same Origin Post',
      now,
      now,
      now,
      'art-cross-origin',
      'feed-private',
      'https://external-link.example.org/posts/outbound',
      'Cross Origin Post',
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValue({
      title: 'Extracted',
      content:
        '<p>Substantial full-text article body extracted from the publisher page with complete details.</p>',
      imageUrl: undefined,
    });

    const sameRes = await crawlAndSaveArticleFullText('art-same-origin');
    expect(sameRes).toMatchObject({ status: 'upgraded', upgraded: true });
    expect(fetchPublisherArticle).toHaveBeenLastCalledWith(
      'https://members.example.com/posts/deep-dive',
      undefined,
      'article .body',
      {
        authorization: buildBasicAuthorizationHeader('subscriber', 'sub-pass'),
        cookie: 'tier=gold',
        userAgent: 'MembersReader/1.0',
        feedOrigin: 'https://members.example.com',
      },
    );

    const crossRes = await crawlAndSaveArticleFullText('art-cross-origin');
    expect(crossRes).toMatchObject({ status: 'upgraded', upgraded: true });
    expect(fetchPublisherArticle).toHaveBeenLastCalledWith(
      'https://external-link.example.org/posts/outbound',
      'https://proxy.example.workers.dev',
      'article .body',
      {
        userAgent: 'MembersReader/1.0',
        feedOrigin: 'https://members.example.com',
      },
    );
  });

  it('stores archiveUrl in settled jobs.result for archive upgrades and retains latest completed archive crawl job during pruneOperationalHistory', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const { applyArticleContentUpgrade, findVerifiedArchiveCrawl } =
      await import('./article-crawl');
    const db = getDb();
    const now = Date.now();
    const thirtyFiveDaysAgo = now - 35 * 86_400_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-prune-arch',
      'https://example.com/rss',
      'Archive Prune Feed',
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Short summary', '<p>Short summary</p>', ?, ?, ?)`,
    ).run(
      'art-keep-arch',
      'feed-prune-arch',
      'https://example.com/stories/keep',
      'Keep Archive Story',
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
    );

    const outcome = applyArticleContentUpgrade('art-keep-arch', {
      title: 'Keep Archive Story',
      content:
        '<p>Complete archived article body captured from mirror snapshot with full narrative paragraphs.</p>',
      source: 'archive',
      archiveUrl:
        'https://archive.is/20260101/https://example.com/stories/keep',
      now: thirtyFiveDaysAgo + 1_000,
    });
    expect(outcome.status).toBe('upgraded');

    const settledArchiveJob = db
      .prepare(
        "SELECT id, result FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
      )
      .get('art-keep-arch') as { id: string; result: string };
    expect(JSON.parse(settledArchiveJob.result)).toEqual({
      upgraded: true,
      status: 'upgraded',
      source: 'archive',
      archiveUrl:
        'https://archive.is/20260101/https://example.com/stories/keep',
    });
    expect(findVerifiedArchiveCrawl('art-keep-arch', db)).toEqual({
      archiveUrl:
        'https://archive.is/20260101/https://example.com/stories/keep',
    });

    // Backdate completed_at/created_at beyond 30-day retention window and add:
    // - an older duplicate completed archive job for the same article (should be pruned)
    // - a newer completed background_crawl job on art-keep-arch (supersedes archive verification until pruned)
    // - a completed background_crawl job on an unread summary-origin article (retained by summary guard)
    // - an old completed archive job for a deleted article (should be pruned)
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Summary stub', '<p>Summary stub</p>', 'summary', ?, ?, ?)`,
    ).run(
      'art-summary-unread',
      'feed-prune-arch',
      'https://example.com/stories/summary-unread',
      'Unread Summary Story',
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
    );

    db.prepare(
      'UPDATE jobs SET created_at = ?, completed_at = ? WHERE id = ?',
    ).run(
      thirtyFiveDaysAgo + 2_000,
      thirtyFiveDaysAgo + 2_000,
      settledArchiveJob.id,
    );

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, created_at, completed_at)
       VALUES
         ('arch-older-dup', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?),
         ('crawl-latest-pub', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?),
         ('crawl-summary-keep', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?),
         ('arch-deleted-article', 'article_crawl', 'completed', ?, ?, 1, 1, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-keep-arch', feedId: 'feed-prune-arch' }),
      JSON.stringify({
        upgraded: true,
        status: 'upgraded',
        source: 'archive',
        archiveUrl:
          'https://web.archive.org/web/2025/https://example.com/stories/keep',
      }),
      thirtyFiveDaysAgo + 500,
      thirtyFiveDaysAgo + 500,
      JSON.stringify({ articleId: 'art-keep-arch', feedId: 'feed-prune-arch' }),
      JSON.stringify({
        upgraded: true,
        status: 'upgraded',
        source: 'background_crawl',
      }),
      thirtyFiveDaysAgo + 3_000,
      thirtyFiveDaysAgo + 3_000,
      JSON.stringify({
        articleId: 'art-summary-unread',
        feedId: 'feed-prune-arch',
      }),
      JSON.stringify({
        upgraded: false,
        status: 'unchanged',
        source: 'background_crawl',
      }),
      thirtyFiveDaysAgo + 3_500,
      thirtyFiveDaysAgo + 3_500,
      JSON.stringify({ articleId: 'art-missing', feedId: 'feed-prune-arch' }),
      JSON.stringify({
        upgraded: true,
        status: 'upgraded',
        source: 'archive',
        archiveUrl:
          'https://archive.is/2025/https://example.com/stories/missing',
      }),
      thirtyFiveDaysAgo + 4_000,
      thirtyFiveDaysAgo + 4_000,
    );

    // Because crawl-latest-pub (completed_at +3000) is newer than settledArchiveJob (+2000),
    // findVerifiedArchiveCrawl sees it was superseded by a non-archive upgrade until pruned/refreshed,
    // while pruneOperationalHistory preserves settledArchiveJob for existing art-keep-arch!
    expect(findVerifiedArchiveCrawl('art-keep-arch', db)).toBeNull();

    pruneOperationalHistory(now);

    const remainingIds = db
      .prepare("SELECT id FROM jobs WHERE type = 'article_crawl' ORDER BY id")
      .pluck()
      .all() as string[];
    expect(remainingIds).toEqual(
      [settledArchiveJob.id, 'crawl-summary-keep'].sort(),
    );
    expect(findVerifiedArchiveCrawl('art-keep-arch', db)).toEqual({
      archiveUrl:
        'https://archive.is/20260101/https://example.com/stories/keep',
    });
  });
});
