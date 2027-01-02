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
    expect(unreadable.secrets).toEqual(['tier=gold']);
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

  it('coalesces concurrent reader open, manual POST /api/articles/[id]/content, and worker crawls into one publisher fetch and settles upgraded: true', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { enqueueArticleCrawl, runDueJobs } = await import('./job-queue');
    const { load: loadReaderPage } =
      await import('../../../routes/articles/[id]/+page.server');
    const { POST: postManualContent } =
      await import('../../../routes/api/articles/[id]/content/+server');

    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, use_proxy, fetch_full_text, created_at, updated_at)
       VALUES ('feed-coalesce', 'https://pub.example.com/rss.xml', 'Coalesce Feed', 1, 0, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin,
        read, saved, hidden, state_version, fetched_at, created_at, updated_at
      ) VALUES (
        'art-coalesce-3way', 'feed-coalesce', 'https://pub.example.com/posts/1',
        'Coalesced Story', 'Short teaser…', '<p>Short teaser…</p>', 'summary',
        0, 0, 0, 0, ?, ?, ?
      )`,
    ).run(now, now, now);

    const crawlJob = enqueueArticleCrawl('art-coalesce-3way', {
      feedId: 'feed-coalesce',
      now,
    });
    expect(crawlJob?.status).toBe('queued');

    let markFetchEntered!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      markFetchEntered = resolve;
    });
    let releaseFetch!: (value: {
      title: string;
      content: string;
      imageUrl?: string;
    }) => void;
    const fetchGate = new Promise<{
      title: string;
      content: string;
      imageUrl?: string;
    }>((resolve) => {
      releaseFetch = resolve;
    });

    vi.mocked(fetchPublisherArticle).mockImplementation(async () => {
      markFetchEntered();
      return await fetchGate;
    });

    const fullExtractedHtml =
      '<p>Complete coalesced publisher article paragraph one with rich architectural details.</p>' +
      '<p>Complete coalesced publisher article paragraph two shared across worker, reader, and manual API.</p>';

    // 1. Start background worker crawl first so job transitions to 'processing' and enters publisher fetch
    const workerPromise = runDueJobs({ now: now + 10, maxJobs: 1 });
    await fetchEntered;
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);

    // 2. While worker fetch is in-flight, concurrently open reader page AND fire manual POST /content
    const readerPromise = loadReaderPage({
      params: { id: 'art-coalesce-3way' },
      locals: { sessionId: 'sess-coalesce' },
      url: new URL('http://localhost/articles/art-coalesce-3way'),
    } as never) as Promise<{
      article: { content: string; body_origin: string };
      crawlStatus: string;
    }>;

    const manualPromise = postManualContent({
      params: { id: 'art-coalesce-3way' },
      locals: { sessionId: 'sess-coalesce' },
      request: new Request(
        'http://localhost/api/articles/art-coalesce-3way/content',
        { method: 'POST' },
      ),
      url: new URL('http://localhost/api/articles/art-coalesce-3way/content'),
    } as never);

    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);

    releaseFetch({
      title: 'Coalesced Story',
      content: fullExtractedHtml,
      imageUrl: 'https://pub.example.com/hero.jpg',
    });

    const [workerRes, readerData, manualRes] = await Promise.all([
      workerPromise,
      readerPromise,
      manualPromise,
    ]);

    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);
    expect(workerRes.completed).toBe(1);
    expect(readerData.article.content).toContain(
      'Complete coalesced publisher article paragraph two',
    );
    expect(manualRes.status).toBe(200);
    const manualBody = (await manualRes.json()) as { content: string };
    expect(manualBody.content).toContain(
      'Complete coalesced publisher article paragraph two',
    );

    const storedArticle = db
      .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
      .get('art-coalesce-3way') as { content: string; body_origin: string };
    expect(storedArticle.body_origin).toBe('crawled');
    expect(storedArticle.content).toContain(
      'Complete coalesced publisher article paragraph one',
    );

    const settledJob = db
      .prepare(
        `SELECT status, result FROM jobs
         WHERE type = 'article_crawl'
           AND json_extract(payload, '$.articleId') = 'art-coalesce-3way'`,
      )
      .get() as { status: string; result: string };
    expect(settledJob.status).toBe('completed');
    expect(JSON.parse(settledJob.result)).toMatchObject({ upgraded: true });
  });

  it('evicts failed singleflight promises in finally without leaking memory so subsequent retries issue a fresh publisher fetch', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, use_proxy, fetch_full_text, created_at, updated_at)
       VALUES ('feed-evict', 'https://evict.example.com/rss.xml', 'Evict Feed', 1, 0, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin,
        read, saved, hidden, fetched_at, created_at, updated_at
      ) VALUES (
        'art-evict', 'feed-evict', 'https://evict.example.com/posts/fail-then-ok',
        'Transient Failure Post', 'Short teaser…', '<p>Short teaser…</p>', 'summary',
        0, 0, 0, ?, ?, ?
      )`,
    ).run(now, now, now);

    let rejectFlight!: (err: Error) => void;
    const failingPromise = new Promise<never>((_resolve, reject) => {
      rejectFlight = reject;
    });
    vi.mocked(fetchPublisherArticle).mockImplementationOnce(
      () => failingPromise,
    );

    const attemptA = crawlAndSaveArticleFullText('art-evict', {
      interactive: true,
      now,
    });
    const attemptB = crawlAndSaveArticleFullText('art-evict', {
      interactive: false,
      now,
    });
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);

    rejectFlight(
      Object.assign(new Error('HTTP 503 Service Unavailable'), {
        httpStatus: 503,
        retryable: true,
      }),
    );

    const [resA, resB] = await Promise.all([attemptA, attemptB]);
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);
    expect(resA).toMatchObject({ status: 'failed', upgraded: false });
    expect(resB).toMatchObject({ status: 'failed', upgraded: false });

    // Because finally evicted the failed flight, a fresh crawl invokes fetchPublisherArticle again and succeeds
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Recovered Post',
      content:
        '<p>Recovered full article body fetched cleanly on the next attempt after finally eviction.</p>',
    });

    const retryRes = await crawlAndSaveArticleFullText('art-evict', {
      interactive: true,
      now: now + 1_000,
    });
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(2);
    expect(retryRes).toMatchObject({ status: 'upgraded', upgraded: true });
  });

  it('monotonically retains upgraded: true and longest Retry-After across both interactive-first and worker-first settlement orders', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { enqueueArticleCrawl, getJob, runDueJobs, settleArticleCrawlJob } =
      await import('./job-queue');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, use_proxy, fetch_full_text, created_at, updated_at)
       VALUES ('feed-monotonic', 'https://mono.example.com/rss.xml', 'Monotonic Feed', 1, 0, 1, ?, ?)`,
    ).run(now, now);

    const insertStub = (id: string) => {
      db.prepare(
        `INSERT INTO articles (
          id, feed_id, url, title, summary, content, body_origin,
          read, saved, hidden, fetched_at, created_at, updated_at
        ) VALUES (?, 'feed-monotonic', ?, 'Stub', 'Teaser…', '<p>Teaser…</p>', 'summary', 0, 0, 0, ?, ?, ?)`,
      ).run(id, `https://mono.example.com/${id}`, now, now, now);
    };

    // Case 1: Interactive settles upgraded: true while worker is 'processing', then worker errors -> stays completed + upgraded: true
    insertStub('art-upgrade-interactive-first');
    const job1 = enqueueArticleCrawl('art-upgrade-interactive-first', {
      feedId: 'feed-monotonic',
      now,
    })!;
    let markJob1Entered!: () => void;
    const job1Entered = new Promise<void>((r) => {
      markJob1Entered = r;
    });
    let rejectJob1!: (err: Error) => void;
    vi.mocked(fetchPublisherArticle).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          markJob1Entered();
          rejectJob1 = reject;
        }),
    );
    const run1 = runDueJobs({ now: now + 10, maxJobs: 1 });
    await job1Entered;
    settleArticleCrawlJob('art-upgrade-interactive-first', 'completed', {
      feedId: 'feed-monotonic',
      now: now + 20,
      result: { upgraded: true, status: 'upgraded', source: 'manual' },
    });
    rejectJob1(
      Object.assign(new Error('HTTP 502 Bad Gateway'), {
        httpStatus: 502,
        retryable: true,
      }),
    );
    await run1;
    expect(getJob(job1.id)).toMatchObject({
      status: 'completed',
      errorMessage: '',
      result: { upgraded: true },
    });

    // Case 2: Worker settles upgraded: true first, then late interactive settles upgraded: false / failed -> stays completed + upgraded: true
    insertStub('art-upgrade-worker-first');
    const job2 = enqueueArticleCrawl('art-upgrade-worker-first', {
      feedId: 'feed-monotonic',
      now,
    })!;
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Upgraded by Worker',
      content:
        '<p>Full text extracted by background worker before late interactive settlement runs.</p>',
    });
    await runDueJobs({ now: now + 50, maxJobs: 1 });
    expect(getJob(job2.id)).toMatchObject({
      status: 'completed',
      result: { upgraded: true },
    });
    settleArticleCrawlJob('art-upgrade-worker-first', 'completed', {
      feedId: 'feed-monotonic',
      recordIfMissing: true,
      now: now + 60,
      result: { upgraded: false, status: 'unchanged', source: 'app_open' },
    });
    settleArticleCrawlJob('art-upgrade-worker-first', 'failed', {
      feedId: 'feed-monotonic',
      recordIfMissing: true,
      now: now + 70,
      errorMessage: 'HTTP 503',
      result: { upgraded: false, status: 'failed', retryable: true },
    });
    expect(getJob(job2.id)).toMatchObject({
      status: 'completed',
      errorMessage: '',
      result: { upgraded: true },
    });

    // Case 3: Interactive records Retry-After: 3600s while worker is 'processing', then worker fails with shorter 60s Retry-After -> retains 3600s
    const retryAfter3600 = now + 3_600_000;
    const retryAfter60 = now + 60_000;
    insertStub('art-retry-interactive-first');
    const job3 = enqueueArticleCrawl('art-retry-interactive-first', {
      feedId: 'feed-monotonic',
      now,
    })!;
    let markJob3Entered!: () => void;
    const job3Entered = new Promise<void>((r) => {
      markJob3Entered = r;
    });
    let rejectJob3!: (err: Error) => void;
    vi.mocked(fetchPublisherArticle).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          markJob3Entered();
          rejectJob3 = reject;
        }),
    );
    const run3 = runDueJobs({ now: now + 100, maxJobs: 1 });
    await job3Entered;
    settleArticleCrawlJob('art-retry-interactive-first', 'failed', {
      feedId: 'feed-monotonic',
      recordIfMissing: true,
      now: now + 110,
      errorMessage: 'HTTP 429 Too Many Requests',
      result: {
        upgraded: false,
        status: 'failed',
        retryable: true,
        permanent: false,
        httpStatus: 429,
        retryAt: retryAfter3600,
        cooldownUntil: retryAfter3600,
      },
    });
    rejectJob3(
      Object.assign(new Error('HTTP 429 Short Window'), {
        httpStatus: 429,
        retryable: true,
        retryAt: retryAfter60,
      }),
    );
    await run3;
    expect(getJob(job3.id)).toMatchObject({
      status: 'queued',
      scheduledAt: retryAfter3600,
      result: {
        retryAt: retryAfter3600,
        cooldownUntil: retryAfter3600,
      },
    });

    // Case 4: Worker requeues with Retry-After: 3600s first, then late interactive fails with shorter 60s Retry-After -> retains 3600s
    insertStub('art-retry-worker-first');
    const job4 = enqueueArticleCrawl('art-retry-worker-first', {
      feedId: 'feed-monotonic',
      now,
    })!;
    vi.mocked(fetchPublisherArticle).mockRejectedValueOnce(
      Object.assign(new Error('HTTP 429 Publisher Rate Limit'), {
        httpStatus: 429,
        retryable: true,
        retryAt: retryAfter3600,
      }),
    );
    await runDueJobs({ now: now + 200, maxJobs: 1 });
    expect(getJob(job4.id)).toMatchObject({
      status: 'queued',
      scheduledAt: retryAfter3600,
      result: { retryAt: retryAfter3600 },
    });
    settleArticleCrawlJob('art-retry-worker-first', 'failed', {
      feedId: 'feed-monotonic',
      recordIfMissing: true,
      now: now + 210,
      errorMessage: 'HTTP 429 Short Interactive Window',
      result: {
        upgraded: false,
        status: 'failed',
        retryable: true,
        permanent: false,
        httpStatus: 429,
        retryAt: retryAfter60,
        cooldownUntil: retryAfter60,
      },
    });
    expect(getJob(job4.id)).toMatchObject({
      status: 'queued',
      scheduledAt: retryAfter3600,
      result: {
        retryAt: retryAfter3600,
        cooldownUntil: retryAfter3600,
      },
    });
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

  it('gives explicit hides precedence while allowing non-explicit saved-summary upgrades', async () => {
    const { isArticleBlockedForBackgroundCrawl } =
      await import('./article-crawl');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-block-check', 'https://example.com/rss', 'Block Check', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, content, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-explicit-hide-saved', 'feed-block-check', 'https://example.com/1', 'Saved Stub', '', 1, 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES
         ('art-saved-summary-no-explicit-hide', 'feed-block-check', 'https://example.com/2', 'Saved Summary', 'A short teaser.', '<p>A short teaser.</p>', 'summary', 0, 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-explicit-hide', 'art-explicit-hide-saved', 'hide', ?, '{"auto":false}')`,
    ).run(now);

    // Saved empty-body stubs retain their existing recovery exception.
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-explicit-hide-saved',
        read: 1,
        saved: 1,
        hidden: 1,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    // An explicit hide blocks a saved summary from being upgraded in the background.
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-explicit-hide-saved',
        read: 1,
        saved: 1,
        hidden: 1,
        summary: 'A short teaser.',
        content: '<p>A short teaser.</p>',
        body_origin: 'summary',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);

    // A saved summary without an explicit hide remains eligible for a background upgrade.
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-saved-summary-no-explicit-hide',
        read: 0,
        saved: 1,
        hidden: 1,
        summary: 'A short teaser.',
        content: '<p>A short teaser.</p>',
        body_origin: 'summary',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    // Hidden saved full snapshots remain blocked.
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-explicit-hide-saved',
        read: 1,
        saved: 1,
        hidden: 1,
        content: '<p>Preserved saved snapshot prose.</p>',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);

    // Unread hidden unsaved stub remains blocked
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-unread-hidden-unsaved',
        read: 0,
        saved: 0,
        hidden: 1,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);

    // Cleared saved stub remains blocked
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-explicit-hide-saved',
        read: 1,
        saved: 1,
        hidden: 1,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: now,
      }),
    ).toBe(true);
  });

  it('blocks automated mark_read unsaved rows in isArticleBlockedForBackgroundCrawl while preserving hide_on_open reader-open crawls and saved rows', async () => {
    const { isArticleBlockedForBackgroundCrawl } =
      await import('./article-crawl');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-auto-read-check', 'https://example.com/auto-read.xml', 'Auto Read Check', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, content, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES
         ('art-auto-mark-read', 'feed-auto-read-check', 'https://example.com/auto-read', 'Auto Read', '', 1, 0, 0, ?, ?, ?),
         ('art-hide-on-open', 'feed-auto-read-check', 'https://example.com/hoo', 'Hide On Open', '', 1, 0, 1, ?, ?, ?)`,
    ).run(now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-auto-read', 'art-auto-mark-read', 'read', ?, '{"auto":true,"reason":"filter_rule","rule_type":"mark_read"}'),
         ('ui-hoo-open', 'art-hide-on-open', 'open', ?, '{}')`,
    ).run(now, now);

    // Automated mark_read unsaved row is blocked
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-auto-mark-read',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);

    // Saved row is not blocked even if an automated read interaction exists
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-auto-mark-read',
        read: 1,
        saved: 1,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    // Non-automated hide_on_open reader-open row remains unblocked
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-hide-on-open',
        read: 1,
        saved: 0,
        hidden: 1,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    // If the user later opens an auto-marked-read article, it is no longer blocked
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-manual-open-after-auto', 'art-auto-mark-read', 'open', ?, '{}')`,
    ).run(now + 1000);
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-auto-mark-read',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);
  });

  it('rewrites matching publisher URLs during full-text crawling without mutating stored article URLs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const {
      crawlAndSaveArticleFullText,
      getArticleCrawlRow,
      getArticlePublisherTargetUrl,
    } = await import('./article-crawl');
    const db = getDb();
    const now = Date.now();
    const rewriteRule =
      'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")';
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, url_rewrite_rules, created_at, updated_at)
       VALUES ('feed-rewrite', 'https://www.npr.org/rss/rss.php', 'NPR', 1, 1, ?, ?, ?)`,
    ).run(rewriteRule, now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-rewrite-1', 'feed-rewrite', 'g-rewrite-1', 'https://www.npr.org/2026/12/28/story', 'NPR Story', 'Short summary.', '', ?, ?, ?, ?)`,
    ).run(now, now, now, now);

    const crawlRow = getArticleCrawlRow('art-rewrite-1', db)!;
    expect(getArticlePublisherTargetUrl(crawlRow)).toBe(
      'https://text.npr.org/2026/12/28/story',
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValue({
      title: 'NPR Story',
      content: `<p>${'Full text from NPR text edition. '.repeat(20)}</p>`,
    });

    const outcome = await crawlAndSaveArticleFullText('art-rewrite-1');
    expect(outcome.status).toBe('upgraded');
    expect(fetchPublisherArticle).toHaveBeenCalledWith(
      'https://text.npr.org/2026/12/28/story',
      undefined,
      undefined,
    );

    // Stored article URL remains unchanged
    const stored = db
      .prepare('SELECT url, external_url FROM articles WHERE id = ?')
      .get('art-rewrite-1') as { url: string; external_url: string };
    expect(stored.url).toBe('https://www.npr.org/2026/12/28/story');
    expect(stored.external_url).toBe('');
  });

  it('fails permanently and blocks SSRF when a URL rewrite rule produces a private network or non-HTTP URL', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const {
      crawlAndSaveArticleFullText,
      getArticleCrawlRow,
      getArticlePublisherTargetUrl,
    } = await import('./article-crawl');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, url_rewrite_rules, created_at, updated_at)
       VALUES ('feed-rewrite-ssrf', 'https://pub.example.com/rss.xml', 'Pub', 1, 1, ?, ?, ?)`,
    ).run(
      'rewrite("^https://pub\\\\.example\\\\.com/(.+)$"|"http://127.0.0.1/$1")',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-rewrite-ssrf', 'feed-rewrite-ssrf', 'g-ssrf', 'https://pub.example.com/secret', 'Secret', 'Short.', '', ?, ?, ?, ?)`,
    ).run(now, now, now, now);

    const crawlRow = getArticleCrawlRow('art-rewrite-ssrf', db)!;
    expect(getArticlePublisherTargetUrl(crawlRow)).toBe('');

    const outcome = await crawlAndSaveArticleFullText('art-rewrite-ssrf');
    expect(outcome.status).toBe('failed');
    if (outcome.status === 'failed') {
      expect(outcome.retryable).toBe(false);
      expect(outcome.ssrfBlocked).toBe(true);
    }
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
  });

  it('lets forced crawls bypass the disabled-feed guard only for internal Saved Pages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      `INSERT INTO feeds (
         id, url, title, enabled, fetch_full_text, source_type, created_at, updated_at
       ) VALUES
         ('disabled-regular-crawl', 'https://disabled-crawl.example/rss', 'Disabled', 0, 1, 'rss', ?, ?),
         ('internal-saved-pages-crawl', 'internal://saved-pages', 'Saved Pages', 0, 0, 'saved_pages', ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, summary, content, published_at,
         fetched_at, created_at, updated_at
       ) VALUES
         ('disabled-regular-crawl-article', 'disabled-regular-crawl', 'regular-guid', 'https://disabled-crawl.example/1', 'Regular', 'Teaser', '', ?, ?, ?, ?),
         ('internal-saved-pages-crawl-article', 'internal-saved-pages-crawl', 'saved-guid', 'https://saved-crawl.example/1', 'Saved Page', 'Teaser', '', ?, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);
    vi.mocked(fetchPublisherArticle).mockResolvedValue({
      title: 'Saved Page',
      content: `<p>${'Extracted saved page article content. '.repeat(20)}</p>`,
    });

    const regularOutcome = await crawlAndSaveArticleFullText(
      'disabled-regular-crawl-article',
      { force: true },
    );
    const savedPageOutcome = await crawlAndSaveArticleFullText(
      'internal-saved-pages-crawl-article',
      { force: true },
    );

    expect(regularOutcome).toMatchObject({
      status: 'skipped',
      reason: 'feed_inactive',
    });
    expect(savedPageOutcome.status).toBe('upgraded');
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);
    expect(fetchPublisherArticle).toHaveBeenCalledWith(
      'https://saved-crawl.example/1',
      undefined,
      undefined,
    );
  });

  it('blocks background crawls for unread-cap and auto-expire history reads while preserving interactive crawls, saved rows, undo restore, and newer open/unread interactions', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { crawlAndSaveArticleFullText, isArticleBlockedForBackgroundCrawl } =
      await import('./article-crawl');
    const {
      enforceFeedUnreadCap,
      expireAgingUnreadArticles,
      undoArticleState,
    } = await import('#lib/server/article-state.ts');
    const db = getDb();
    const now = 1_760_000_000_000;
    const dayMs = 86_400_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, auto_mark_read_days, created_at, updated_at)
       VALUES
         ('feed-uc-crawl', 'https://auto-expire.example/uc-rss', 'Unread Cap Crawl', 1, 1, 1, NULL, ?, ?),
         ('feed-ae-crawl', 'https://auto-expire.example/ae-rss', 'Auto Expire Crawl', 1, 1, NULL, 7, ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, summary, content, read, saved, hidden,
         published_at, fetched_at, created_at, updated_at
       ) VALUES
         ('art-uc-keep', 'feed-uc-crawl', 'g-uc-keep', 'https://auto-expire.example/uc-keep', 'Keep', 'Short teaser.', '', 0, 0, 0, ?, ?, ?, ?),
         ('art-unread-cap', 'feed-uc-crawl', 'g-uc', 'https://auto-expire.example/uc', 'Unread Cap', 'Short teaser.', '', 0, 0, 0, ?, ?, ?, ?),
         ('art-auto-expire', 'feed-ae-crawl', 'g-ae', 'https://auto-expire.example/ae', 'Auto Expire', 'Short teaser.', '', 0, 0, 0, ?, ?, ?, ?)`,
    ).run(
      now,
      now,
      now,
      now,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10_000,
      now - 10 * dayMs,
      now - 10 * dayMs,
      now - 10 * dayMs,
      now - 10 * dayMs,
    );

    expect(
      enforceFeedUnreadCap('feed-uc-crawl', now, db).affectedArticleIds,
    ).toEqual(['art-unread-cap']);
    expect(expireAgingUnreadArticles(now, db).affectedArticleIds).toEqual([
      'art-auto-expire',
    ]);
    const ucOp = db
      .prepare(
        `SELECT operation_id FROM article_state_history
         WHERE article_id = 'art-unread-cap' AND idempotency_key LIKE 'unread-cap:%' LIMIT 1`,
      )
      .get() as { operation_id: string };

    vi.mocked(fetchPublisherArticle).mockResolvedValue({
      title: 'Full Publisher Body',
      content: `<p>${'Extracted publisher body content. '.repeat(25)}</p>`,
    });

    // Both unread-cap and auto-expire rows are blocked for background crawl without touching publisher
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-unread-cap',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-auto-expire',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);

    const bgCapOutcome = await crawlAndSaveArticleFullText('art-unread-cap');
    const bgAgeOutcome = await crawlAndSaveArticleFullText('art-auto-expire');
    expect(bgCapOutcome).toMatchObject({
      status: 'skipped',
      reason: 'article_hidden',
    });
    expect(bgAgeOutcome).toMatchObject({
      status: 'skipped',
      reason: 'article_hidden',
    });
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    // Saved rows remain unblocked even with an unread-cap history entry
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-unread-cap',
        read: 1,
        saved: 1,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    // Interactive/manual crawls bypass background block and fetch publisher content
    const interactiveOutcome = await crawlAndSaveArticleFullText(
      'art-unread-cap',
      { interactive: true, force: true },
    );
    expect(interactiveOutcome.status).toBe('upgraded');
    expect(fetchPublisherArticle).toHaveBeenCalledTimes(1);

    // Older open interaction before auto-expire does not unblock background crawl
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-old-open', 'art-auto-expire', 'open', ?, '{}')`,
    ).run(now - 5_000);
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-auto-expire',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(true);

    // Newer user open/unread interaction unblocks background crawl (even if followed by a manual read)
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-new-unread', 'art-auto-expire', 'unread', ?, '{}'),
         ('ui-manual-read', 'art-auto-expire', 'read', ?, '{"auto":false}')`,
    ).run(now + 1_000, now + 2_000);
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-auto-expire',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);

    // Undoing the unread-cap operation marks undone_at and unblocks background crawl
    const undoRes = undoArticleState(ucOp.operation_id);
    expect(undoRes.alreadyUndone).toBe(false);
    expect(
      isArticleBlockedForBackgroundCrawl({
        id: 'art-unread-cap',
        read: 1,
        saved: 0,
        hidden: 0,
        content: '',
        rejected: 0,
        thumbs_down: 0,
        cleared_at: null,
      }),
    ).toBe(false);
  });

  it('lets a requested re-extraction crawl auto-expired articles but not automatic force', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { crawlAndSaveArticleFullText } = await import('./article-crawl');
    const { enforceFeedUnreadCap } =
      await import('#lib/server/article-state.ts');
    const db = getDb();
    const now = 1_760_000_000_000;
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, max_unread_items, created_at, updated_at)
       VALUES ('feed-forced', 'https://forced.example/rss', 'Forced', 1, 1, 1, ?, ?)`,
    ).run(now, now);
    for (const [index, id] of ['keep', 'force', 'overwrite'].entries()) {
      const at = now - index * 1_000;
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-forced', ?, ?, ?, 'Short teaser.', '', ?, ?, ?, ?)`,
      ).run(
        `forced-${id}`,
        id,
        `https://forced.example/${id}`,
        id,
        at,
        at,
        now,
        now,
      );
    }
    enforceFeedUnreadCap('feed-forced', now, db);
    vi.mocked(fetchPublisherArticle).mockResolvedValue({
      title: 'Full Publisher Body',
      content: `<p>${'Extracted publisher body content. '.repeat(25)}</p>`,
    });

    expect(
      await crawlAndSaveArticleFullText('forced-force', { force: true }),
    ).toMatchObject({ status: 'skipped' });
    expect(
      await crawlAndSaveArticleFullText('forced-overwrite', {
        forceOverwrite: true,
      }),
    ).toMatchObject({ status: 'upgraded' });
  });
});
