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

  it('trims usernames, blocks auth_redirect credentials while keeping proxy suppression, and surfaces unreadable secrets in readSchemaTolerantFeedPublisherAuth', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { protectFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const { readSchemaTolerantFeedPublisherAuth } =
      await import('./article-crawl');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, use_proxy, fetch_full_text,
        auth_username, auth_password, cookie_header, user_agent,
        poll_suspended_reason, created_at, updated_at
      ) VALUES (?, ?, ?, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-trimmed',
      '  https://members.example.com/rss.xml  ',
      'Trimmed Feed',
      '  subscriber  ',
      protectFeedSecret('sub-pass'),
      protectFeedSecret('  tier=gold  '),
      '  MembersReader/1.0  ',
      null,
      now,
      now,
    );

    expect(
      readSchemaTolerantFeedPublisherAuth(
        db,
        'feed-trimmed',
        'https://members.example.com/posts/1',
      ),
    ).toEqual({
      options: {
        authorization: buildBasicAuthorizationHeader('subscriber', 'sub-pass'),
        cookie: 'tier=gold',
        userAgent: 'MembersReader/1.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      secrets: ['sub-pass', 'tier=gold'],
    });

    // auth_redirect strips outbound Authorization and Cookie headers while preserving hasSensitiveHeaders on matching origins
    db.prepare('UPDATE feeds SET poll_suspended_reason = ? WHERE id = ?').run(
      'auth_redirect',
      'feed-trimmed',
    );
    expect(
      readSchemaTolerantFeedPublisherAuth(
        db,
        'feed-trimmed',
        'https://members.example.com/posts/1',
      ),
    ).toEqual({
      options: {
        userAgent: 'MembersReader/1.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      secrets: ['sub-pass', 'tier=gold'],
    });

    // Unreadable encrypted credentials return unreadableError without exposing partial secrets
    db.prepare(
      'UPDATE feeds SET poll_suspended_reason = NULL, auth_password = ? WHERE id = ?',
    ).run('v1:corrupted:ciphertext', 'feed-trimmed');
    const unreadable = readSchemaTolerantFeedPublisherAuth(
      db,
      'feed-trimmed',
      'https://members.example.com/posts/1',
    );
    expect(unreadable.hasSensitiveHeaders).toBe(true);
    expect(unreadable.hasStoredCredentials).toBe(true);
    expect(unreadable.unreadableError).toMatch(/unreadable/i);
    expect(unreadable.secrets).toEqual([]);
    expect(unreadable.options).toBeUndefined();

    expect(
      readSchemaTolerantFeedPublisherAuth(
        db,
        null,
        'https://members.example.com/posts/1',
      ),
    ).toEqual({
      hasSensitiveHeaders: false,
      hasStoredCredentials: false,
      secrets: [],
    });
  });
});
