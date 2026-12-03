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

const pollerMocks = vi.hoisted(() => ({
  wakePoller: vi.fn(),
  scheduleNextPoll: vi.fn(),
}));
const fetcherMocks = vi.hoisted(() => ({
  fetchFeed: vi.fn(),
}));
const archiveMocks = vi.hoisted(() => ({
  fetchPublisherArticle: vi.fn(),
  validateCssSelector: vi.fn((selector: string) => ({
    valid: true,
    normalized: selector.trim(),
  })),
}));
const aiClientMocks = vi.hoisted(() => ({
  analyzeArticleWithMeta: vi.fn(),
}));

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));
vi.mock('#lib/server/poller.ts', () => pollerMocks);
vi.mock('#lib/server/feed/fetcher.ts', () => fetcherMocks);
vi.mock('#lib/server/archive.ts', () => archiveMocks);
vi.mock('#lib/server/ai/runtime.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/ai/runtime.ts')>();
  return {
    ...actual,
    getConfiguredAiClient: vi.fn(async () => ({
      analyzeArticleWithMeta: aiClientMocks.analyzeArticleWithMeta,
      analyzeArticle: vi.fn(),
    })),
  };
});

describe('synchronous feed resume reconciliation', () => {
  let testDb: TestDbHandle;
  const originalJevKey = process.env.JEV_API_KEY;
  const originalTypesafeKey = process.env.TYPESAFE_API_KEY;
  const originalSubqKey = process.env.SUBQ_API_KEY;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-resume-reconcile-');
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    process.env.JEV_API_KEY = 'test-jev-key';
    process.env.TYPESAFE_API_KEY = '';
    process.env.SUBQ_API_KEY = '';
    testDb.reset();
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
    fetcherMocks.fetchFeed.mockReset();
    archiveMocks.fetchPublisherArticle.mockReset();
    aiClientMocks.analyzeArticleWithMeta.mockReset();
    const { clearReaderProfileCache } = await import('#lib/server/ai/jev.ts');
    clearReaderProfileCache();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    testDb.cleanup();
    if (originalJevKey === undefined) delete process.env.JEV_API_KEY;
    else process.env.JEV_API_KEY = originalJevKey;
    if (originalTypesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = originalTypesafeKey;
    if (originalSubqKey === undefined) delete process.env.SUBQ_API_KEY;
    else process.env.SUBQ_API_KEY = originalSubqKey;
  });

  function feedPatchEvent(id: string, body: unknown) {
    return {
      request: new Request(`http://localhost/api/feeds/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      locals: { sessionId: 'sess-1' },
      params: { id },
      url: new URL(`http://localhost/api/feeds/${id}`),
    } as never;
  }

  function feedBatchEvent(body: unknown) {
    return {
      request: new Request('http://localhost/api/feeds/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      locals: { sessionId: 'sess-1' },
      params: {},
      url: new URL('http://localhost/api/feeds/batch'),
    } as never;
  }

  async function configureAiProvider(now: number) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-test-resume-ai' }));
    db.prepare(
      `INSERT INTO provider_configs
        (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('cfg-resume', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?)
       ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`,
    ).run(now);
  }

  it('hides disliked unread articles synchronously on single and batch resume before the home stream loads while preserving read items, bookmarks, and explicit overrides', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const { POST: batchPost } =
      await import('../../../routes/api/feeds/batch/+server');
    const { load: loadHomeStream } =
      await import('../../../routes/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('active-feed', 'https://active.example/rss', 'Active Feed', 1, ?, ?),
              ('single-paused', 'https://single.example/rss', 'Single Paused', 0, ?, ?),
              ('batch-paused', 'https://batch.example/rss', 'Batch Paused', 0, ?, ?)`,
    ).run(now, now, now, now, now, now);

    // Seed articles on active-feed to train strong negative preferences against crypto/nft hype
    for (let i = 1; i <= 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, 'active-feed', ?, ?, 'Speculative token launch coverage', '["cryptocurrency","nft"]', 50, ?, ?, ?)`,
      ).run(
        `train-neg-${i}`,
        `https://active.example/neg-${i}`,
        `Crypto NFT Token Mania Part ${i}`,
        now - i * 1000,
        now,
        now,
      );
      recordInteraction(`train-neg-${i}`, 'thumbs_down');
    }

    // Also train positive preference for compilers
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, categories, heuristic_score, fetched_at, created_at, updated_at)
       VALUES ('train-pos-1', 'active-feed', 'https://active.example/pos-1', 'Rust Compiler Optimizations', 'Deep technical dive', '["compilers"]', 50, ?, ?, ?)`,
    ).run(now - 5000, now, now);
    recordInteraction('train-pos-1', 'boost');

    // Seed articles inside the two paused feeds
    const insertPausedArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, categories, read, saved, hidden, heuristic_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 50, ?, ?, ?)`,
    );
    // Single-paused feed articles
    insertPausedArticle.run(
      'single-disliked-unread',
      'single-paused',
      'https://single.example/1',
      'Crypto NFT Token Mania Returns',
      'Another token launch',
      '["cryptocurrency","nft"]',
      0,
      0,
      now - 500,
      now,
      now,
    );
    insertPausedArticle.run(
      'single-saved-disliked',
      'single-paused',
      'https://single.example/2',
      'Crypto NFT Token Mania Bookmark',
      'Saved for reference',
      '["cryptocurrency","nft"]',
      0,
      1,
      now - 600,
      now,
      now,
    );
    insertPausedArticle.run(
      'single-read-disliked',
      'single-paused',
      'https://single.example/3',
      'Crypto NFT Token Mania Already Read',
      'Already read earlier',
      '["cryptocurrency","nft"]',
      1,
      0,
      now - 700,
      now,
      now,
    );
    insertPausedArticle.run(
      'single-liked-unread',
      'single-paused',
      'https://single.example/4',
      'Compiler Backend Architecture',
      'Register allocation details',
      '["compilers"]',
      0,
      0,
      now - 800,
      now,
      now,
    );

    // Batch-paused feed articles, including an explicit reader restore override
    insertPausedArticle.run(
      'batch-disliked-unread',
      'batch-paused',
      'https://batch.example/1',
      'Crypto NFT Token Mania Digest',
      'Token drop news',
      '["cryptocurrency","nft"]',
      0,
      0,
      now - 900,
      now,
      now,
    );
    insertPausedArticle.run(
      'batch-restored-override',
      'batch-paused',
      'https://batch.example/2',
      'Crypto NFT Token Mania Restored',
      'Reader explicitly unhid this item',
      '["cryptocurrency","nft"]',
      0,
      0,
      now - 1000,
      now,
      now,
    );
    applyArticleState({
      articleIds: ['batch-restored-override'],
      action: 'hide',
      idempotencyKey: 'setup-hide-override',
    });
    applyArticleState({
      articleIds: ['batch-restored-override'],
      action: 'restore',
      idempotencyKey: 'setup-restore-override',
    });

    // Resume single feed and batch feed synchronously (poller is mocked so no background jobs run)
    const singleRes = await PATCH(
      feedPatchEvent('single-paused', { enabled: true }),
    );
    expect(singleRes.status).toBe(200);

    const batchRes = await batchPost(
      feedBatchEvent({ feedIds: ['batch-paused'], action: 'enable' }),
    );
    expect(batchRes.status).toBe(200);

    // Disliked unread items are hidden immediately
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('single-disliked-unread'),
    ).toEqual({ hidden: 1 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('batch-disliked-unread'),
    ).toEqual({ hidden: 1 });

    // Saved bookmark, already-read item, and explicit restore override stay visible
    expect(
      db
        .prepare('SELECT saved, hidden FROM articles WHERE id = ?')
        .get('single-saved-disliked'),
    ).toEqual({ saved: 1, hidden: 0 });
    expect(
      db
        .prepare('SELECT read, hidden FROM articles WHERE id = ?')
        .get('single-read-disliked'),
    ).toEqual({ read: 1, hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('batch-restored-override'),
    ).toEqual({ hidden: 0 });

    // Liked item received positive heuristic adjustment synchronously
    const likedRow = db
      .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
      .get('single-liked-unread') as { heuristic_score: number };
    expect(likedRow.heuristic_score).toBeGreaterThan(50);

    // Home stream load immediately excludes auto-hidden disliked items and serves valid ones
    const homeData = (await loadHomeStream({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/'),
    } as never)) as { articles: Array<{ id: string }> };
    const homeIds = homeData.articles.map((a) => a.id);
    expect(homeIds).not.toContain('single-disliked-unread');
    expect(homeIds).not.toContain('batch-disliked-unread');
    expect(homeIds).toContain('single-saved-disliked');
    expect(homeIds).toContain('single-read-disliked');
    expect(homeIds).toContain('single-liked-unread');
    expect(homeIds).toContain('batch-restored-override');
  });

  it('clears stale personalized scores, preserves post-feedback scores, and refreshes backfill-tombstoned articles on resume', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { runDueJobs, JEV_PROCESS_JOB_TYPE } =
      await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const t0 = Date.now() - 60_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feedback-feed', 'https://fb.example/rss', 'Feedback Feed', 1, ?, ?),
              ('resumed-jev-feed', 'https://jev.example/rss', 'Resumed Jev Feed', 0, ?, ?),
              ('fresh-jev-feed', 'https://fresh-jev.example/rss', 'Fresh Jev Feed', 0, ?, ?)`,
    ).run(t0, t0, t0, t0, t0, t0);

    // 1. Article scored BEFORE feedback -> stale on resume
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, jev_score, jev_processed_at, ranking_refreshed_at, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-stale-score', 'resumed-jev-feed', 'https://jev.example/1', 'Systems Programming Guide', 'Memory layout', 'Detailed systems content', 0.91, ?, ?, 50, 79, ?, ?, ?)`,
    ).run(t0, t0, t0, t0, t0);

    // 2. Unscored article whose prior backfill jev_process job completed (tombstone!) and lost its refresh row during pause
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, jev_score, jev_processed_at, ranking_refreshed_at, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-backfill-tombstone', 'resumed-jev-feed', 'https://jev.example/2', 'Kernel Scheduling Notes', 'Scheduler fairness', 'Detailed scheduler notes', NULL, NULL, ?, 50, NULL, ?, ?, ?)`,
    ).run(t0, t0, t0, t0);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('done-backfill-1', ?, 'completed', ?, '{"processed":true}', 1, 4, ?, ?)`,
    ).run(
      JEV_PROCESS_JOB_TYPE,
      JSON.stringify({
        articleId: 'art-backfill-tombstone',
        feedId: 'resumed-jev-feed',
        backfill: true,
      }),
      t0,
      t0,
    );

    // Record feedback while resumed-jev-feed is paused
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, fetched_at, created_at, updated_at)
       VALUES ('fb-source', 'feedback-feed', 'https://fb.example/1', 'Systems Kernel Paper', '["systems"]', ?, ?, ?)`,
    ).run(t0, t0, t0);
    recordInteraction('fb-source', 'thumbs_up');

    // 3. Article on fresh-jev-feed scored AFTER feedback -> must remain intact when paused & resumed
    const afterFeedback = Date.now() + 5_000;
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, jev_score, jev_processed_at, ranking_refreshed_at, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES ('art-fresh-score', 'fresh-jev-feed', 'https://fresh-jev.example/1', 'Already Fresh Article', 'Fresh summary', 'Fresh body', 0.84, ?, ?, 50, 74, ?, ?, ?)`,
    ).run(
      afterFeedback,
      afterFeedback,
      afterFeedback,
      afterFeedback,
      afterFeedback,
    );

    const resStale = await PATCH(
      feedPatchEvent('resumed-jev-feed', { enabled: true }),
    );
    expect(resStale.status).toBe(200);

    const resFresh = await PATCH(
      feedPatchEvent('fresh-jev-feed', { enabled: true }),
    );
    expect(resFresh.status).toBe(200);

    // Stale score cleared synchronously; fresh score preserved
    expect(
      db
        .prepare('SELECT jev_score, combined_score FROM articles WHERE id = ?')
        .get('art-stale-score'),
    ).toEqual({ jev_score: null, combined_score: null });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-fresh-score'),
    ).toEqual({ jev_score: 0.84 });

    // Both stale and backfill-tombstoned articles are in ranking_refresh_queue; fresh article is not
    const queuedRefreshIds = (
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id',
        )
        .all() as Array<{ article_id: string }>
    ).map((r) => r.article_id);
    expect(queuedRefreshIds).toContain('art-stale-score');
    expect(queuedRefreshIds).toContain('art-backfill-tombstone');
    expect(queuedRefreshIds).not.toContain('art-fresh-score');

    // Run worker with unchanged upstream feed XML and mocked Jev API -> both receive fresh Jev scores without tombstone block
    fetcherMocks.fetchFeed.mockResolvedValue({
      success: true,
      items: [],
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({ answers: { would_open: { noul: 0.77 } } }),
            { status: 200 },
          ),
      );

    await runDueJobs({ now: afterFeedback + 20_000, maxJobs: 10 });

    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-stale-score'),
    ).toEqual({ jev_score: 0.77 });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-backfill-tombstone'),
    ).toEqual({ jev_score: 0.77 });
    // Fresh article was not rescored unnecessarily (only fb-source + art-stale-score + art-backfill-tombstone = 3 calls)
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-fresh-score'),
    ).toEqual({ jev_score: 0.84 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('restores missing crawl and AI jobs on resume even when upstream feed XML stays unchanged', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);
    // Keep ranking provider off to isolate crawl + AI pipeline verification
    process.env.JEV_API_KEY = '';

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at)
       VALUES ('crawl-ai-feed', 'https://crawl-ai.example/rss', 'Crawl AI Feed', 1, 1, 'article.main', ?, ?)`,
    ).run(now, now);

    const unchangedSummary =
      'Unchanged teaser summary with enough prose for AI analysis when full text is extracted.';
    const unchangedContent = `<p>${unchangedSummary}</p>`;
    db.prepare(
      `INSERT INTO articles
        (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
        ('art-needs-both', 'crawl-ai-feed', 'g-1', 'https://crawl-ai.example/1', 'Unchanged Upstream Item', ?, ?, ?, ?, ?),
        ('art-retry-ai', 'crawl-ai-feed', 'g-2', 'https://crawl-ai.example/2', 'Transient Retry Item', ?, ?, ?, ?, ?)`,
    ).run(
      unchangedSummary,
      unchangedContent,
      now,
      now,
      now,
      unchangedSummary,
      unchangedContent,
      now - 1000,
      now,
      now,
    );

    // Simulate art-needs-both having queued crawl + AI jobs, and art-retry-ai having a transient retry AI job (attempts = 1, status = 'queued', metadata = 'failed') and completed crawl
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, scheduled_at, created_at)
       VALUES
        ('q-crawl-1', 'article_crawl', 'queued', ?, 0, 2, ?, ?),
        ('q-ai-1', 'ai_process', 'queued', ?, 0, 3, ?, ?),
        ('done-crawl-2', 'article_crawl', 'completed', ?, 1, 2, NULL, ?),
        ('q-ai-retry-2', 'ai_process', 'queued', ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-needs-both', feedId: 'crawl-ai-feed' }),
      now,
      now,
      JSON.stringify({ articleId: 'art-needs-both', feedId: 'crawl-ai-feed' }),
      now,
      now,
      JSON.stringify({ articleId: 'art-retry-ai', feedId: 'crawl-ai-feed' }),
      now,
      JSON.stringify({ articleId: 'art-retry-ai', feedId: 'crawl-ai-feed' }),
      now + 30_000,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-retry-2', 'art-retry-ai', 'failed', 'Temporary 502', ?, ?)`,
    ).run(now, now);

    // Disable feed -> cancels queued crawl and AI jobs
    const disableRes = await PATCH(
      feedPatchEvent('crawl-ai-feed', { enabled: false }),
    );
    expect(disableRes.status).toBe(200);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE status = 'queued'")
        .pluck()
        .get(),
    ).toBe(0);

    // Re-enable feed -> restores missing crawl and AI jobs synchronously
    const enableRes = await PATCH(
      feedPatchEvent('crawl-ai-feed', { enabled: true }),
    );
    expect(enableRes.status).toBe(200);

    const queuedCrawl = (
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') AS id FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(queuedCrawl).toEqual(['art-needs-both']);

    const queuedAi = (
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') AS id FROM jobs WHERE type = 'ai_process' AND status = 'queued' ORDER BY id",
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(new Set(queuedAi)).toEqual(
      new Set(['art-needs-both', 'art-retry-ai']),
    );

    // Upstream returns IDENTICAL unchanged XML items when feed_fetch runs
    fetcherMocks.fetchFeed.mockResolvedValue({
      success: true,
      title: 'Crawl AI Feed',
      items: [
        {
          guid: 'g-1',
          url: 'https://crawl-ai.example/1',
          title: 'Unchanged Upstream Item',
          summary: unchangedSummary,
          content: unchangedContent,
          categories: [],
        },
        {
          guid: 'g-2',
          url: 'https://crawl-ai.example/2',
          title: 'Transient Retry Item',
          summary: unchangedSummary,
          content: unchangedContent,
          categories: [],
        },
      ],
    });
    archiveMocks.fetchPublisherArticle.mockResolvedValue({
      content:
        '<article><p>Extracted full publisher article text with comprehensive details that is much longer than the RSS teaser summary.</p></article>',
      imageUrl: 'https://crawl-ai.example/hero.jpg',
    });
    aiClientMocks.analyzeArticleWithMeta.mockResolvedValue({
      model: 'gpt-4o-mini',
      analysis: {
        summary: 'Concise AI summary',
        topics: ['distributed_systems'],
        entities: ['sqlite'],
        contentType: 'analysis',
        relevanceScore: 0.85,
        noveltyScore: 0.75,
        qualityScore: 0.9,
        likelyUserInterest: 'high',
        signals: ['technical_depth'],
        explanation: 'Detailed technical article',
      },
    });

    await runDueJobs({ now: now + 1000, maxJobs: 10 });

    const readyCount = db
      .prepare(
        "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id IN ('art-needs-both', 'art-retry-ai') AND analysis_status = 'ready'",
      )
      .pluck()
      .get();
    expect(readyCount).toBe(2);
    const upgradedContent = db
      .prepare('SELECT content FROM articles WHERE id = ?')
      .pluck()
      .get('art-needs-both') as string;
    expect(upgradedContent).toContain('Extracted full publisher article text');
  });

  it('skips cleared, hidden, rejected, downvoted, and terminally failed crawl/AI items and creates zero duplicates across repeated pause/resume cycles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const { POST: batchPost } =
      await import('../../../routes/api/feeds/batch/+server');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('idempotent-feed', 'https://idem.example/rss', 'Idempotent Feed', 0, 1, ?, ?)`,
    ).run(now, now);

    const summary =
      'Readable article summary text that qualifies for AI processing when eligible.';
    const content = `<p>${summary}</p>`;

    const insertArt = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, hidden, rejected, thumbs_down, cleared_at, fetched_at, created_at, updated_at)
       VALUES (?, 'idempotent-feed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertArt.run(
      'art-cleared',
      'https://idem.example/cleared',
      'Cleared',
      summary,
      content,
      1,
      0,
      0,
      now,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-hidden',
      'https://idem.example/hidden',
      'Hidden',
      summary,
      content,
      1,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-rejected',
      'https://idem.example/rejected',
      'Rejected',
      summary,
      content,
      0,
      1,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-downvoted',
      'https://idem.example/downvoted',
      'Downvoted',
      summary,
      content,
      0,
      0,
      1,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-terminal-ai-job',
      'https://idem.example/term-ai-job',
      'Terminal AI Job',
      summary,
      content,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-terminal-ai-meta',
      'https://idem.example/term-ai-meta',
      'Terminal AI Meta Only',
      summary,
      content,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );
    insertArt.run(
      'art-eligible',
      'https://idem.example/eligible',
      'Eligible Article',
      summary,
      content,
      0,
      0,
      0,
      null,
      now,
      now,
      now,
    );

    // Terminal crawl + AI failures on art-terminal-ai-job, and pruned-job terminal AI metadata on art-terminal-ai-meta
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
       VALUES
        ('failed-ai-1', 'ai_process', 'failed', ?, 3, 3, ?, ?),
        ('failed-crawl-1', 'article_crawl', 'failed', ?, 2, 2, ?, ?),
        ('done-crawl-meta', 'article_crawl', 'completed', ?, 1, 2, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-terminal-ai-job',
        feedId: 'idempotent-feed',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-terminal-ai-job',
        feedId: 'idempotent-feed',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-terminal-ai-meta',
        feedId: 'idempotent-feed',
      }),
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-failed-only', 'art-terminal-ai-meta', 'failed', 'Exhausted attempts', ?, ?)`,
    ).run(now, now);

    // Repeat pause/resume cycles across both single and batch endpoints
    await PATCH(feedPatchEvent('idempotent-feed', { enabled: true }));
    // Calling batch enable on an already-enabled feed is a no-op
    await batchPost(
      feedBatchEvent({ feedIds: ['idempotent-feed'], action: 'enable' }),
    );
    await batchPost(
      feedBatchEvent({ feedIds: ['idempotent-feed'], action: 'disable' }),
    );
    await batchPost(
      feedBatchEvent({ feedIds: ['idempotent-feed'], action: 'enable' }),
    );
    await PATCH(feedPatchEvent('idempotent-feed', { enabled: false }));
    await PATCH(feedPatchEvent('idempotent-feed', { enabled: true }));

    const queuedJobs = db
      .prepare(
        `SELECT type,
                COALESCE(json_extract(payload, '$.articleId'), json_extract(payload, '$.feedId')) AS target
         FROM jobs
         WHERE status = 'queued'
         ORDER BY type, target`,
      )
      .all() as Array<{ type: string; target: string }>;

    expect(queuedJobs).toEqual([
      { type: 'ai_process', target: 'art-eligible' },
      { type: 'article_crawl', target: 'art-eligible' },
      { type: 'feed_fetch', target: 'idempotent-feed' },
    ]);

    const refreshRows = db
      .prepare(
        'SELECT article_id FROM ranking_refresh_queue ORDER BY article_id',
      )
      .all() as Array<{ article_id: string }>;
    expect(refreshRows.map((r) => r.article_id)).toEqual([
      'art-eligible',
      'art-terminal-ai-job',
      'art-terminal-ai-meta',
    ]);
  });

  it('bounds article work per request and stays responsive when toggling 500 feeds in batch', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { MAX_RESUME_RECONCILE_ARTICLES } =
      await import('#lib/server/feed/resume.ts');
    const { POST: batchPost } =
      await import('../../../routes/api/feeds/batch/+server');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);

    // Train strong negative preference on a separate active feed
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('seed-pref-feed', 'https://seed-pref.example/rss', 'Seed Pref', 1, ?, ?)`,
    ).run(now, now);
    for (let i = 0; i < 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'seed-pref-feed', ?, ?, 'Sponsored casino promo', '["gambling_promo"]', ?, ?, ?)`,
      ).run(
        `seed-neg-${i}`,
        `https://seed-pref.example/${i}`,
        `Sponsored Casino Promo ${i}`,
        now - i,
        now,
        now,
      );
      recordInteraction(`seed-neg-${i}`, 'thumbs_down');
    }

    const feedIds: string[] = [];
    const summary =
      'Technical engineering summary with enough readable content for AI analysis.';
    db.transaction(() => {
      const insFeed = db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
      );
      const insArt = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let f = 0; f < 500; f += 1) {
        const feedId = `bulk-feed-${f}`;
        feedIds.push(feedId);
        insFeed.run(
          feedId,
          `https://bulk-${f}.example/rss`,
          `Bulk Feed ${f}`,
          now,
          now,
        );
        // 4 articles per feed = 2,000 visible articles total; newest article on first 50 feeds is disliked
        for (let a = 0; a < 4; a += 1) {
          const isDislikedNewest = a === 0 && f < 50;
          insArt.run(
            `bulk-art-${f}-${a}`,
            feedId,
            `https://bulk-${f}.example/${a}`,
            isDislikedNewest
              ? `Sponsored Casino Promo Feed ${f}`
              : `Engineering Note ${f}-${a}`,
            summary,
            `<p>${summary}</p>`,
            isDislikedNewest ? '["gambling_promo"]' : '["engineering"]',
            now - a * 1000 - f,
            now,
            now,
          );
        }
      }
    })();

    const startEnable = performance.now();
    const enableRes = await batchPost(
      feedBatchEvent({ feedIds, action: 'enable' }),
    );
    const enableElapsedMs = performance.now() - startEnable;

    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({
      success: true,
      action: 'enable',
      updated: 500,
    });
    expect(enableElapsedMs).toBeLessThan(1_000);

    // All 50 feeds whose newest item matched the negative preference had that item hidden synchronously
    const hiddenBulkCount = db
      .prepare(
        "SELECT COUNT(*) FROM articles WHERE id LIKE 'bulk-art-%' AND hidden = 1",
      )
      .pluck()
      .get() as number;
    expect(hiddenBulkCount).toBe(50);

    // Immediate AI job creation is capped at MAX_RESUME_AI_JOBS (25) per activation request
    const aiQueuedCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .get() as number;
    expect(aiQueuedCount).toBe(25);
    expect(aiQueuedCount).toBeLessThanOrEqual(MAX_RESUME_RECONCILE_ARTICLES);

    // Disabling all 500 feeds in batch also succeeds cleanly and cancels queued article work
    const disableRes = await batchPost(
      feedBatchEvent({ feedIds, action: 'disable' }),
    );
    expect(disableRes.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type IN ('ai_process', 'article_crawl', 'jev_process') AND status = 'queued'",
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM ranking_refresh_queue WHERE article_id LIKE 'bulk-art-%'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('restores decayed preference auto-hides, hides disliked items beyond rank 500, covers saved bookmarks beyond rank 500, schedules content-upgraded pending AI while skipping truncation tombstones, and rescores post-feedback overflow via enqueueJevBackfill', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { enqueueJevBackfill } =
      await import('#lib/server/feed/job-queue.ts');
    const { MAX_RESUME_AI_JOBS } = await import('./resume');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();
    await configureAiProvider(now);

    // Seed active disliked preference
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'seed-resume-edge',
      'https://seed-edge.example/rss',
      'Seed',
      now,
      now,
    );
    for (let i = 0; i < 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'seed-resume-edge', ?, ?, 'Sponsored casino promo', '["tabloid_gossip","casino_spam"]', ?, ?, ?)`,
      ).run(
        `seed-edge-${i}`,
        `https://seed-edge.example/${i}`,
        `Sponsored Casino Promo ${i}`,
        now - i,
        now,
        now,
      );
      recordInteraction(`seed-edge-${i}`, 'thumbs_down');
    }

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, ?)',
    ).run(
      'paused-deep-feed',
      'https://paused-deep.example/rss',
      'Paused Deep',
      now,
      now,
    );

    const summary =
      'Detailed technical engineering article summary with plenty of readable content.';
    db.transaction(() => {
      const ins = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'paused-deep-feed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // 1. Content-upgraded 'pending' item with a 5-day-old failed ai_process job -> MUST be scheduled on resume
      ins.run(
        'deep-upgraded-pending',
        'https://paused-deep.example/upgraded',
        'Upgraded Pending Story',
        summary,
        `<p>${summary}</p>`,
        '["systems"]',
        0,
        0,
        0,
        now,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, processed_at, created_at)
         VALUES ('meta-upgraded', 'deep-upgraded-pending', 'pending', ?, ?)`,
      ).run(now - 5 * 86_400_000, now - 5 * 86_400_000);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
         VALUES ('old-failed-upgraded', 'ai_process', 'failed', ?, 3, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'deep-upgraded-pending',
          feedId: 'paused-deep-feed',
        }),
        now - 5 * 86_400_000,
        now - 5 * 86_400_000,
      );

      // 2. Permanent truncation tombstone -> MUST be skipped on resume
      ins.run(
        'deep-trunc-tombstone',
        'https://paused-deep.example/trunc',
        'Truncated Story',
        summary,
        `<p>${summary}</p>`,
        '["systems"]',
        0,
        0,
        0,
        now - 1,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
         VALUES ('meta-trunc-deep', 'deep-trunc-tombstone', 'failed', 'Truncated', ?, ?)`,
      ).run(now - 5 * 86_400_000, now - 5 * 86_400_000);
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES ('trunc-job-deep', 'ai_process', 'failed', ?, ?, 1, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'deep-trunc-tombstone',
          feedId: 'paused-deep-feed',
        }),
        JSON.stringify({ truncation: true }),
        now - 5 * 86_400_000,
        now - 5 * 86_400_000,
      );

      // 3. Decayed preference_model auto-hidden item -> MUST be restored to hidden = 0
      ins.run(
        'deep-decayed-autohide',
        'https://paused-deep.example/decayed',
        'Healthy Kernel Essay',
        summary,
        `<p>${summary}</p>`,
        '["systems"]',
        0,
        0,
        1,
        now - 2,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('deep-auto-hide-1', 'deep-decayed-autohide', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
      ).run(now - 10_000);

      // 4. 35 unread items + 550 read-unsaved archive items so rank 580+ exceeds both 100-per-feed and 500-total caps
      for (let i = 0; i < 35; i += 1) {
        ins.run(
          `deep-unread-${i}`,
          `https://paused-deep.example/u/${i}`,
          `Unread Deep ${i}`,
          summary,
          `<p>${summary}</p>`,
          '["systems"]',
          0,
          0,
          0,
          now - 10 - i,
          now,
          now,
        );
      }
      for (let i = 0; i < 550; i += 1) {
        ins.run(
          `deep-read-${i}`,
          `https://paused-deep.example/r/${i}`,
          `Read Archive ${i}`,
          summary,
          `<p>${summary}</p>`,
          '["systems"]',
          1,
          0,
          0,
          now - 100 - i,
          now,
          now,
        );
      }

      // 5. Disliked unread item at rank > 580 -> hidden synchronously by uncapped preference reconciliation
      ins.run(
        'deep-disliked-tail',
        'https://paused-deep.example/disliked-tail',
        'Sponsored Casino Promo Tail',
        'Sponsored casino promo',
        '<p>Sponsored casino promo</p>',
        '["tabloid_gossip","casino_spam"]',
        0,
        0,
        0,
        now - 10_000,
        now,
        now,
      );

      // 6. Saved read bookmark at rank > 580 -> receives ranking_refresh_queue coverage despite read = 1 and deep rank
      ins.run(
        'deep-saved-bookmark',
        'https://paused-deep.example/saved-tail',
        'Saved Deep Bookmark',
        summary,
        `<p>${summary}</p>`,
        '["systems"]',
        1,
        1,
        0,
        now - 20_000,
        now,
        now,
      );
    })();

    const patchRes = await PATCH(
      feedPatchEvent('paused-deep-feed', { enabled: true }),
    );
    expect(patchRes.status).toBe(200);

    // Decayed preference auto-hide restored
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('deep-decayed-autohide'),
    ).toEqual({ hidden: 0 });

    // Disliked item beyond rank 580 hidden synchronously
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('deep-disliked-tail'),
    ).toEqual({ hidden: 1 });

    // Saved bookmark beyond rank 580 queued in ranking_refresh_queue, while read-unsaved unscored archive items were skipped
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM ranking_refresh_queue WHERE article_id = 'deep-saved-bookmark'",
        )
        .pluck()
        .get(),
    ).toBe(1);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM ranking_refresh_queue WHERE article_id LIKE 'deep-read-%'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // Immediate AI queue capped at MAX_RESUME_AI_JOBS (25), includes content-upgraded 'pending', excludes truncation tombstone & read archive
    const queuedAiIds = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .all() as string[];
    expect(queuedAiIds).toHaveLength(MAX_RESUME_AI_JOBS);
    expect(queuedAiIds).toContain('deep-upgraded-pending');
    expect(queuedAiIds).not.toContain('deep-trunc-tombstone');
    expect(queuedAiIds.some((id) => id.startsWith('deep-read-'))).toBe(false);

    // Post-feedback overflow rescoring: invalidated read item whose prior backfill job completed BEFORE feedback
    // outside ranking_refresh_queue is picked up by enqueueJevBackfill once AI/crawl settle
    db.prepare('DELETE FROM jobs').run();
    db.prepare('DELETE FROM ranking_refresh_queue').run();
    db.prepare(
      "UPDATE articles SET jev_score = 0.5 WHERE id != 'deep-read-0'",
    ).run();
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('old-backfill-deep-0', 'jev_process', 'completed', ?, '{"processed":true,"feedbackRevision":0,"feedbackTimestamp":0}', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'deep-read-0',
        feedId: 'paused-deep-feed',
        backfill: true,
      }),
      now - 60_000,
      now - 60_000,
    );
    expect(enqueueJevBackfill({ now: now + 5_000 })).toBeGreaterThan(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'jev_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'deep-read-0'",
        )
        .pluck()
        .get(),
    ).toBe(1);
  });
});
