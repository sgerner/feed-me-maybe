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
vi.mock('#lib/server/feed/fetcher.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/feed/fetcher.ts')>();
  return {
    ...actual,
    ...fetcherMocks,
  };
});
vi.mock('#lib/server/archive.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/archive.ts')>();
  return {
    ...actual,
    ...archiveMocks,
  };
});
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

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-resume-reconcile-');
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    testDb.reset();
    pollerMocks.wakePoller.mockReset();
    pollerMocks.scheduleNextPoll.mockReset();
    fetcherMocks.fetchFeed.mockReset();
    archiveMocks.fetchPublisherArticle.mockReset();
    aiClientMocks.analyzeArticleWithMeta.mockReset();
    const { clearPersistedPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    clearPersistedPromptSnapshots(testDb.db);
    testDb.db
      .prepare(
        `DELETE FROM app_settings
         WHERE key IN (
           'ai_enabled',
           'ai_config_revision',
           'ai_last_configured_model',
           'provider_cooldown_ai_process'
         )`,
      )
      .run();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    testDb.cleanup();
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

  it('restores missing crawl and AI jobs on resume even when upstream feed XML stays unchanged', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);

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
  });

  it('bounds article work per request and stays responsive when toggling 500 feeds in batch', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { MAX_RESUME_AI_JOBS, MAX_RESUME_RECONCILE_ARTICLES } =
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
      const insJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, completed_at, created_at)
         VALUES (?, ?, ?, ?, 1, 3, ?, ?)`,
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
        // Seed retained completed/failed jobs across feeds so article lookups run against retained job history
        insJob.run(
          `hist-fetch-${f}`,
          'feed_fetch',
          'completed',
          JSON.stringify({ feedId }),
          now - 60_000,
          now - 60_000,
        );
        insJob.run(
          `hist-crawl-${f}`,
          'article_crawl',
          f % 2 === 0 ? 'completed' : 'failed',
          JSON.stringify({ articleId: `hist-art-${f}`, feedId }),
          now - 60_000,
          now - 60_000,
        );
        insJob.run(
          `hist-ai-${f}`,
          'ai_process',
          f % 3 === 0 ? 'failed' : 'completed',
          JSON.stringify({ articleId: `hist-art-${f}`, feedId }),
          now - 60_000,
          now - 60_000,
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

    const executedStatements: Array<{ sql: string; args: unknown[] }> = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              executedStatements.push({ sql, args });
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const startEnable = performance.now();
    const enableRes = await batchPost(
      feedBatchEvent({ feedIds, action: 'enable' }),
    );
    const enableElapsedMs = performance.now() - startEnable;
    prepareSpy.mockRestore();

    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({
      success: true,
      action: 'enable',
      updated: 500,
    });
    expect(executedStatements.length).toBeLessThan(80);
    expect(enableElapsedMs).toBeLessThan(1_000);

    const candidateStatement = executedStatements.find((entry) =>
      entry.sql.includes('has_any_crawl_job'),
    );
    expect(candidateStatement).toBeDefined();
    const planDetails = (
      db
        .prepare(`EXPLAIN QUERY PLAN ${candidateStatement!.sql}`)
        .all(...candidateStatement!.args) as Array<{ detail: string }>
    ).map((row) => row.detail);
    expect(planDetails).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'SEARCH crawl USING COVERING INDEX idx_jobs_article_lookup',
        ),
        expect.stringContaining(
          'SEARCH ai USING COVERING INDEX idx_jobs_article_lookup',
        ),
      ]),
    );
    expect(
      planDetails.some(
        (detail) =>
          detail.includes('SCAN crawl') ||
          detail.includes('SCAN ai') ||
          detail.includes('idx_jobs_feed_latest'),
      ),
    ).toBe(false);

    // All 50 feeds whose newest item matched the negative preference had that item hidden synchronously
    const hiddenBulkCount = db
      .prepare(
        "SELECT COUNT(*) FROM articles WHERE id LIKE 'bulk-art-%' AND hidden = 1",
      )
      .pluck()
      .get() as number;
    expect(hiddenBulkCount).toBe(50);

    // AI job creation is strictly bounded by MAX_RESUME_RECONCILE_ARTICLES (not all 1,950 remaining articles)
    const aiQueuedCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .get() as number;
    expect(aiQueuedCount).toBe(MAX_RESUME_AI_JOBS);
    expect(aiQueuedCount).toBeLessThanOrEqual(MAX_RESUME_RECONCILE_ARTICLES);

    // Disabling all 500 feeds in batch also succeeds cleanly and cancels queued article work
    const disableRes = await batchPost(
      feedBatchEvent({ feedIds, action: 'disable' }),
    );
    expect(disableRes.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type IN ('ai_process', 'article_crawl') AND status = 'queued'",
        )
        .pluck()
        .get(),
    ).toBe(0);
  });

  it('updates heuristics across all items on a 105-article feed while bounding immediate crawl and AI wave sizes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { MAX_RESUME_AI_JOBS } = await import('./resume');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();
    const t0 = now - 60_000;

    await configureAiProvider(now);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('train-deep', 'https://train-deep.example/rss', 'Train Deep', 1, 0, ?, ?),
              ('deep-105-feed', 'https://deep-105.example/rss', 'Deep 105 Feed', 0, 1, ?, ?)`,
    ).run(t0, t0, t0, t0);

    const prose =
      'Deep systems compiler optimization writeup with ample prose for enrichment.';
    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, content, categories, saved, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'deep-105-feed', ?, ?, ?, ?, '["compilers"]', ?, 50, 76, ?, ?, ?)`,
    );
    // 100 newer non-saved items (ranks 1..100) + 5 older saved bookmarks (ranks 101..105)
    for (let i = 1; i <= 105; i += 1) {
      const isBookmark = i > 100;
      insertArticle.run(
        `deep-art-${i}`,
        `https://deep-105.example/${i}`,
        `Compiler Optimization Study ${i}`,
        prose,
        `<p>${prose}</p>`,
        isBookmark ? 1 : 0,
        now - i * 1_000,
        t0,
        t0,
      );
    }

    // Train positive preference on compilers while deep-105-feed is paused
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, categories, fetched_at, created_at, updated_at)
       VALUES ('train-compiler-pos', 'train-deep', 'https://train-deep.example/1', 'Compiler IR Pass', '["compilers"]', ?, ?, ?)`,
    ).run(now, now, now);
    recordInteraction('train-compiler-pos', 'boost');

    let statementCount = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              statementCount += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const res = await PATCH(feedPatchEvent('deep-105-feed', { enabled: true }));
    prepareSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(statementCount).toBeLessThan(60);

    const bookmarkRows = db
      .prepare(
        `SELECT a.id, a.heuristic_score
         FROM articles a
         WHERE a.feed_id = 'deep-105-feed' AND a.saved = 1
         ORDER BY a.id`,
      )
      .all() as Array<{
      id: string;
      heuristic_score: number;
    }>;
    expect(bookmarkRows).toHaveLength(5);
    for (const row of bookmarkRows) {
      expect(row.heuristic_score).toBeGreaterThan(60);
    }

    // Immediate crawl and AI jobs remain bounded to 100 recent non-saved items
    const crawlCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .pluck()
      .get() as number;
    const aiCount = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .get() as number;
    expect(crawlCount).toBe(100);
    expect(aiCount).toBe(MAX_RESUME_AI_JOBS);
  });

  it('hides all 750 disliked unread articles across 25 resumed feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { POST: batchPost } =
      await import('../../../routes/api/feeds/batch/+server');
    const db = getDb();
    const now = Date.now();
    const t0 = now - 120_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('pref-25-seed', 'https://pref-25.example/rss', 'Pref Seed', 1, ?, ?)`,
    ).run(t0, t0);

    const feedIds: string[] = [];
    db.transaction(() => {
      const insFeed = db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`,
      );
      const insDisliked = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, read, hidden, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Celebrity gossip tabloid recap', '["tabloid_gossip","celebrity_drama"]', 0, 0, ?, ?, ?)`,
      );
      const insVisible = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, read, hidden, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Database storage engine internals', '<p>Database storage engine internals</p>', '["databases"]', 0, 0, ?, ?, ?)`,
      );

      for (let f = 0; f < 25; f += 1) {
        const feedId = `batch25-feed-${f}`;
        feedIds.push(feedId);
        insFeed.run(
          feedId,
          `https://batch25-${f}.example/rss`,
          `Batch 25 Feed ${f}`,
          t0,
          t0,
        );
        // 22 visible database articles per feed = 550 visible articles (50+ overflow past 500 cap)
        for (let v = 0; v < 22; v += 1) {
          const artId = `batch25-vis-${f}-${v}`;
          insVisible.run(
            artId,
            feedId,
            `https://batch25-${f}.example/vis-${v}`,
            `Storage B-Tree Notes ${f}-${v}`,
            now - v * 1_000 - f,
            t0,
            t0,
          );
        }
        // 30 disliked unread articles per feed = 750 disliked unread articles total
        for (let d = 0; d < 30; d += 1) {
          insDisliked.run(
            `batch25-dis-${f}-${d}`,
            feedId,
            `https://batch25-${f}.example/dis-${d}`,
            `Tabloid Gossip Drama ${f}-${d}`,
            now - 30_000 - d * 1_000 - f,
            t0,
            t0,
          );
        }
      }
    })();

    // Train strong negative preference against tabloid_gossip + celebrity_drama after t0
    for (let i = 0; i < 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'pref-25-seed', ?, ?, 'Celebrity gossip tabloid recap', '["tabloid_gossip","celebrity_drama"]', ?, ?, ?)`,
      ).run(
        `pref-25-neg-${i}`,
        `https://pref-25.example/${i}`,
        `Tabloid Gossip Drama ${i}`,
        now - i,
        now,
        now,
      );
      recordInteraction(`pref-25-neg-${i}`, 'thumbs_down');
    }

    let statementCount = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              statementCount += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const res = await batchPost(feedBatchEvent({ feedIds, action: 'enable' }));
    prepareSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(statementCount).toBeLessThan(80);

    // All 750 disliked unread articles hidden synchronously (0 unfiltered items)
    const hiddenDisliked = db
      .prepare(
        "SELECT COUNT(*) FROM articles WHERE id LIKE 'batch25-dis-%' AND hidden = 1",
      )
      .pluck()
      .get() as number;
    expect(hiddenDisliked).toBe(750);
  });

  it('unhides decayed preference_model auto-hides on resume while keeping manual hides hidden', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();
    // 180 days > 4 * 45-day half-life -> strength 1.0 decays to 0.0625 (well below auto-hide threshold)
    const decayedPast = now - 180 * 24 * 60 * 60 * 1_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('decay-paused-feed', 'https://decay.example/rss', 'Decay Paused Feed', 0, ?, ?)`,
    ).run(decayedPast, decayedPast);

    db.prepare(
      `INSERT INTO user_preference_memory
        (id, label, type, polarity, strength, evidence_count, last_reinforced, explanation, created_at)
       VALUES ('decayed-neg-pref', 'topic:old_fad', 'topic', 'negative', 0.9, 4, ?, '', ?)`,
    ).run(decayedPast, decayedPast);

    db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, summary, categories, read, hidden, hidden_at, state_version, heuristic_score, fetched_at, created_at, updated_at)
       VALUES
        ('art-decayed-autohide', 'decay-paused-feed', 'https://decay.example/1', 'Old Fad Retrospective', 'Summary', '["old_fad"]', 0, 1, ?, 2, 20, ?, ?, ?),
        ('art-manual-hide', 'decay-paused-feed', 'https://decay.example/2', 'Old Fad Manual Hide', 'Summary', '["old_fad"]', 0, 0, NULL, 1, 50, ?, ?, ?)`,
    ).run(
      decayedPast,
      now - 1_000,
      decayedPast,
      decayedPast,
      now - 2_000,
      decayedPast,
      decayedPast,
    );

    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('decayed-autohide-ui', 'art-decayed-autohide', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
    ).run(decayedPast);

    db.transaction(() => {
      const insArt = db.prepare(
        `INSERT INTO articles
          (id, feed_id, url, title, summary, categories, read, hidden, hidden_at, state_version, heuristic_score, fetched_at, created_at, updated_at)
         VALUES (?, 'decay-paused-feed', ?, ?, 'Summary', '["old_fad"]', 0, 1, ?, 2, 20, ?, ?, ?)`,
      );
      const insUi = db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
      );
      for (let i = 0; i < 120; i += 1) {
        const id = `art-decayed-bulk-${i}`;
        insArt.run(
          id,
          `https://decay.example/bulk-${i}`,
          `Old Fad Bulk ${i}`,
          decayedPast,
          now - 3_000 - i,
          decayedPast,
          decayedPast,
        );
        insUi.run(`decayed-ui-bulk-${i}`, id, decayedPast);
      }
    })();

    applyArticleState({
      articleIds: ['art-manual-hide'],
      action: 'hide',
      idempotencyKey: 'manual-hide-stay-hidden',
    });

    let decayStatements = 0;
    const scoreWriteSqls: string[] = [];
    const origPrepareDecay = db.prepare.bind(db);
    const prepareSpyDecay = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepareDecay(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              decayStatements += 1;
              if (
                /\bUPDATE\s+articles\b/i.test(sql) &&
                /\bheuristic_score\s*=/i.test(sql)
              ) {
                scoreWriteSqls.push(sql);
              }
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const res = await PATCH(
      feedPatchEvent('decay-paused-feed', { enabled: true }),
    );
    prepareSpyDecay.mockRestore();
    expect(res.status).toBe(200);
    expect(decayStatements).toBeLessThan(40);
    // Recovered auto-hidden rows are scored once in reconcileFeedArticlesPreferences without duplicate score writes
    expect(scoreWriteSqls).toHaveLength(1);
    expect(scoreWriteSqls[0]).toContain(
      'WITH scores(id, heuristic_score, combined_score)',
    );

    expect(
      db
        .prepare(
          'SELECT hidden, hidden_at, heuristic_score FROM articles WHERE id = ?',
        )
        .get('art-decayed-autohide'),
    ).toEqual({
      hidden: 0,
      hidden_at: null,
      heuristic_score: expect.any(Number),
    });
    expect(
      (
        db
          .prepare('SELECT heuristic_score FROM articles WHERE id = ?')
          .get('art-decayed-autohide') as { heuristic_score: number }
      ).heuristic_score,
    ).toBeGreaterThan(20);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM articles WHERE id LIKE 'art-decayed-bulk-%' AND hidden = 0 AND heuristic_score > 20",
        )
        .pluck()
        .get(),
    ).toBe(120);
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('art-manual-hide'),
    ).toEqual({ hidden: 1 });
  });

  it('coordinates resumed-feed reconciliation with startup claim refunds, lease-expiry retry backoff, and per-feed cancellation', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      AI_PROCESS_LEASE_MS,
      getJob,
      getRetryDelayMs,
      reclaimInterruptedProcessingJobs,
      recoverAbandonedJobs,
    } = await import('#lib/server/feed/job-queue.ts');
    const { POST: batchPost } =
      await import('../../../routes/api/feeds/batch/+server');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);

    const prose =
      'Detailed distributed consensus protocol analysis with sufficient length for crawl and AI enrichment.';
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('resume-fair-a', 'https://fair-a.example/rss', 'Fair Feed A', 0, 1, ?, ?),
              ('resume-fair-b', 'https://fair-b.example/rss', 'Fair Feed B', 0, 1, ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, saved, fetched_at, created_at, updated_at)
       VALUES ('fair-art-a', 'resume-fair-a', 'https://fair-a.example/1', 'Consensus Paper A', ?, '', 1, ?, ?, ?),
              ('fair-art-b', 'resume-fair-b', 'https://fair-b.example/1', 'Consensus Paper B', ?, ?, 1, ?, ?, ?)`,
    ).run(
      prose,
      now - 1_000,
      now - 10_000,
      now - 10_000,
      prose,
      `<p>${prose}</p>`,
      now - 2_000,
      now - 10_000,
      now - 10_000,
    );

    const enableRes = await batchPost(
      feedBatchEvent({
        feedIds: ['resume-fair-a', 'resume-fair-b'],
        action: 'enable',
      }),
    );
    expect(enableRes.status).toBe(200);

    const crawlA = db
      .prepare(
        "SELECT id FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'fair-art-a'",
      )
      .pluck()
      .get() as string;
    const aiB = db
      .prepare(
        "SELECT id FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'fair-art-b'",
      )
      .pluck()
      .get() as string;

    // Simulate interrupted final-attempt crawl on Feed A across restart -> refunded to queued (1/2)
    db.prepare(
      "UPDATE jobs SET status = 'processing', attempts = 2, max_attempts = 2, started_at = ? WHERE id = ?",
    ).run(now + 100, crawlA);
    expect(reclaimInterruptedProcessingJobs(now + 200)).toMatchObject({
      jobsRequeued: 1,
      jobsFailed: 0,
    });
    expect(getJob(crawlA)).toMatchObject({
      status: 'queued',
      attempts: 1,
      maxAttempts: 2,
      scheduledAt: now + 200,
    });

    // Simulate expired AI lease on Feed B -> requeued with exponential backoff
    const leaseStartedAt = now + 300;
    db.prepare(
      "UPDATE jobs SET status = 'processing', attempts = 1, max_attempts = 3, started_at = ? WHERE id = ?",
    ).run(leaseStartedAt, aiB);
    const atExpiry = leaseStartedAt + AI_PROCESS_LEASE_MS;
    expect(recoverAbandonedJobs(atExpiry)).toMatchObject({
      jobsRequeued: 1,
      jobsFailed: 0,
    });
    expect(getJob(aiB)).toMatchObject({
      status: 'queued',
      attempts: 1,
      scheduledAt: atExpiry + getRetryDelayMs(1),
    });

    // Pausing Feed A cancels only Feed A's queued enrichment & refresh rows, preserving Feed B
    const disableARes = await batchPost(
      feedBatchEvent({ feedIds: ['resume-fair-a'], action: 'disable' }),
    );
    expect(disableARes.status).toBe(200);

    expect(getJob(crawlA)).toBeNull();
    expect(getJob(aiB)).toMatchObject({ status: 'queued', attempts: 1 });
  });

  it('skips AI enrichment for 500 read unsaved archive stories while preserving saved items', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH: patchFeed } =
      await import('../../../routes/api/feeds/[id]/+server');
    const { POST: batchPost } =
      await import('../../../routes/api/feeds/batch/+server');
    const { refillAiBackfillWave } =
      await import('#lib/server/feed/job-queue.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feedback-anchor-feed',
      'https://anchor.example/rss',
      'Anchor',
      now - 20_000,
      now - 20_000,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, read, fetched_at, created_at, updated_at)
       VALUES ('anchor-art', 'feedback-anchor-feed', 'https://anchor.example/1', 'Anchor Story', 'Anchor summary', '<p>Anchor summary</p>', '["systems"]', 1, ?, ?, ?)`,
    ).run(now - 20_000, now - 20_000, now - 20_000);
    recordInteraction('anchor-art', 'thumbs_up');
    db.prepare('DELETE FROM jobs').run();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?), (?, ?, ?, 0, ?, ?)',
    ).run(
      'archive-feed-1',
      'https://archive-1.example/rss',
      'Archive 1',
      now,
      now,
      'archive-feed-2',
      'https://archive-2.example/rss',
      'Archive 2',
      now,
      now,
    );

    const insArchive = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`,
    );
    const archiveBody =
      'Detailed archived engineering post body that would waste tokens if enriched.';
    db.transaction(() => {
      for (let i = 0; i < 250; i += 1) {
        insArchive.run(
          `arch-1-${i}`,
          'archive-feed-1',
          `https://archive-1.example/${i}`,
          `Archived Post 1-${i}`,
          archiveBody,
          `<p>${archiveBody}</p>`,
          now - i * 100,
          now - i * 100,
          now - i * 100,
        );
        insArchive.run(
          `arch-2-${i}`,
          'archive-feed-2',
          `https://archive-2.example/${i}`,
          `Archived Post 2-${i}`,
          archiveBody,
          `<p>${archiveBody}</p>`,
          now - i * 100,
          now - i * 100,
          now - i * 100,
        );
      }
    })();

    const singleRes = await patchFeed(
      feedPatchEvent('archive-feed-1', { enabled: true }),
    );
    expect(singleRes.status).toBe(200);
    const batchRes = await batchPost(
      feedBatchEvent({ feedIds: ['archive-feed-2'], action: 'enable' }),
    );
    expect(batchRes.status).toBe(200);

    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'ai_process'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(refillAiBackfillWave({ now })).toBe(0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'archive-mixed',
      'https://archive-mixed.example/rss',
      'Mixed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
       VALUES ('read-saved-bookmark', 'archive-mixed', 'https://archive-mixed.example/saved', 'Saved Bookmark', ?, ?, 1, 1, ?, ?, ?),
              ('read-stale-scored', 'archive-mixed', 'https://archive-mixed.example/stale', 'Stale Read Item', ?, ?, 1, 0, ?, ?, ?)`,
    ).run(
      archiveBody,
      `<p>${archiveBody}</p>`,
      now - 1_000,
      now - 1_000,
      now - 1_000,
      archiveBody,
      `<p>${archiveBody}</p>`,
      now - 60_000,
      now - 60_000,
      now - 60_000,
    );

    const mixedRes = await patchFeed(
      feedPatchEvent('archive-mixed', { enabled: true }),
    );
    expect(mixedRes.status).toBe(200);

    const mixedAiIds = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .all() as string[];
    expect(mixedAiIds).toEqual(['read-saved-bookmark']);
  });

  it('caps immediate AI jobs at 25 for 100 unread stories, drains remaining waves in 25-item batches', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH: patchFeed } =
      await import('../../../routes/api/feeds/[id]/+server');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const db = getDb();
    const now = Date.now();

    await configureAiProvider(now);

    aiClientMocks.analyzeArticleWithMeta.mockImplementation(async () => {
      const activeNow = db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
        )
        .pluck()
        .get() as number;
      expect(activeNow).toBeLessThanOrEqual(25);
      return {
        analysis: {
          summary: 'Concise AI summary.',
          topics: ['distributed-systems'],
          entities: ['SQLite'],
          contentType: 'analysis',
          relevanceScore: 0.85,
          noveltyScore: 0.7,
          qualityScore: 0.9,
          signals: ['technical_depth'],
        },
        model: 'test-model',
        usage: { promptTokens: 100, completionTokens: 40 },
      };
    });

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?), (?, ?, ?, 1, ?, ?)',
    ).run(
      'wave-feed',
      'https://wave.example/rss',
      'Wave Feed',
      now,
      now,
      'vote-feed',
      'https://vote.example/rss',
      'Vote Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
         VALUES ('vote-target', 'vote-feed', 'https://vote.example/1', 'Vote Target', ?, ?, ?)`,
    ).run(now - 500_000, now - 500_000, now - 500_000);

    const ins = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
         VALUES (?, 'wave-feed', ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );
    const body =
      'Detailed systems engineering benchmark covering WAL checkpoints and index selectivity.';
    db.transaction(() => {
      for (let i = 0; i < 100; i += 1) {
        const id = `wave-art-${i.toString().padStart(3, '0')}`;
        ins.run(
          id,
          `https://wave.example/${i}`,
          `Wave Story ${i}`,
          body,
          `<p>${body} #${i}</p>`,
          now - i * 1_000,
          now - i * 1_000,
          now - i * 1_000,
        );
      }
    })();

    const res = await patchFeed(feedPatchEvent('wave-feed', { enabled: true }));
    expect(res.status).toBe(200);

    const initialQueuedAi = db
      .prepare(
        "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      )
      .pluck()
      .get() as number;
    expect(initialQueuedAi).toBe(25);

    recordInteraction('vote-target', 'thumbs_up');

    for (let cycle = 0; cycle < 30; cycle += 1) {
      const activeBefore = db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
        )
        .pluck()
        .get() as number;
      expect(activeBefore).toBeLessThanOrEqual(25);

      const run = await runDueJobs({ now: Date.now() + 20_000, maxJobs: 30 });
      if (run.processed === 0) break;
    }

    const readyCount = db
      .prepare(
        "SELECT COUNT(*) FROM article_ai_metadata WHERE article_id LIKE 'wave-art-%' AND analysis_status = 'ready'",
      )
      .pluck()
      .get() as number;
    expect(readyCount).toBe(100);
    expect(aiClientMocks.analyzeArticleWithMeta).toHaveBeenCalledTimes(100);
  }, 15_000);

  it('schedules AI enrichment on resume for pending and skipped rows after content upgrades despite 30-day failed job history', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH: patchFeed } =
      await import('../../../routes/api/feeds/[id]/+server');
    const { POST: upgradeContent } =
      await import('../../../routes/api/articles/[id]/content/+server');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const db = getDb();
    const now = Date.now();
    const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1_000;

    await configureAiProvider(now);

    archiveMocks.fetchPublisherArticle.mockResolvedValue({
      title: 'Upgraded Full Article',
      content:
        '<p>Full publisher article text extracted cleanly with comprehensive details and benchmarks across storage engines.</p>',
    });

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'upgrade-feed',
      'https://upgrade.example/rss',
      'Upgrade Feed',
      fiveDaysAgo,
      fiveDaysAgo,
    );

    const insArt = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, fetched_at, created_at, updated_at)
       VALUES (?, 'upgrade-feed', ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );
    insArt.run(
      'art-content-upgraded',
      'https://upgrade.example/1',
      'Upgraded Story',
      'Short initial teaser.',
      '<p>Short initial teaser.</p>',
      fiveDaysAgo,
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insArt.run(
      'art-skipped-prior-fail',
      'https://upgrade.example/2',
      'Skipped Story',
      'Readable summary after feed update.',
      '<p>Readable summary after feed update.</p>',
      fiveDaysAgo,
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insArt.run(
      'art-terminal-failed',
      'https://upgrade.example/3',
      'Still Failed Story',
      'Readable summary that terminally failed.',
      '<p>Readable summary that terminally failed.</p>',
      fiveDaysAgo,
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insArt.run(
      'art-untracked-failed',
      'https://upgrade.example/4',
      'Untracked Failed Story',
      'Readable summary with failed job and no metadata.',
      '<p>Readable summary with failed job and no metadata.</p>',
      fiveDaysAgo,
      fiveDaysAgo,
      fiveDaysAgo,
    );

    const insMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, ?, 'Earlier provider failure', ?, ?)`,
    );
    insMeta.run(
      'meta-1',
      'art-content-upgraded',
      'failed',
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insMeta.run(
      'meta-2',
      'art-skipped-prior-fail',
      'skipped',
      fiveDaysAgo,
      fiveDaysAgo,
    );
    insMeta.run(
      'meta-3',
      'art-terminal-failed',
      'failed',
      fiveDaysAgo,
      fiveDaysAgo,
    );

    const insFailedJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES (?, 'ai_process', 'failed', ?, 'Earlier 500 error', 3, 3, ?, ?)`,
    );
    for (const id of [
      'art-content-upgraded',
      'art-skipped-prior-fail',
      'art-terminal-failed',
      'art-untracked-failed',
    ]) {
      insFailedJob.run(
        `failed-${id}`,
        JSON.stringify({ articleId: id, feedId: 'upgrade-feed' }),
        fiveDaysAgo,
        fiveDaysAgo,
      );
    }

    const upgradeRes = await upgradeContent({
      params: { id: 'art-content-upgraded' },
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(upgradeRes.status).toBe(200);

    const pauseRes = await patchFeed(
      feedPatchEvent('upgrade-feed', { enabled: false }),
    );
    expect(pauseRes.status).toBe(200);

    pruneOperationalHistory(now);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'failed'",
        )
        .pluck()
        .get(),
    ).toBe(4);

    const resumeRes = await patchFeed(
      feedPatchEvent('upgrade-feed', { enabled: true }),
    );
    expect(resumeRes.status).toBe(200);

    const queuedAiIds = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' AND status = 'queued' ORDER BY json_extract(payload, '$.articleId')",
      )
      .pluck()
      .all() as string[];
    expect(queuedAiIds).toEqual([
      'art-content-upgraded',
      'art-skipped-prior-fail',
    ]);

    const skippedResetStatus = db
      .prepare(
        'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .pluck()
      .get('art-skipped-prior-fail');
    expect(skippedResetStatus).toBe('pending');
  });

  it('stamps normalized cssSelector and useProxy onto resume-queued article_crawl jobs and honors publisher Retry-After on mode=app open', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { load: loadArticlePage } =
      await import('../../../routes/articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    archiveMocks.fetchPublisherArticle.mockClear();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, use_proxy, open_mode, created_at, updated_at)
       VALUES ('feed-resume-settings', 'https://resume-settings.example/rss', 'Resume Settings Feed', 1, 1, '  article.story-body  ', 1, 'app', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-resume-settings', 'feed-resume-settings', 'https://resume-settings.example/post', 'Settings Stamped Story', 'Teaser.', '<p>Teaser.</p>', ?, ?, ?)`,
    ).run(now, now, now);

    const resumed = reconcileResumedFeeds(['feed-resume-settings'], {
      now,
      enqueueFetch: false,
      db,
    });
    expect(resumed.crawlJobsQueued).toBe(1);

    const crawlRow = db
      .prepare(
        "SELECT id, payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .get() as { id: string; payload: string };
    expect(JSON.parse(crawlRow.payload)).toEqual({
      articleId: 'art-resume-settings',
      feedId: 'feed-resume-settings',
      articleUrl: 'https://resume-settings.example/post',
      cssSelector: 'article.story-body',
      removeSelector: '',
      urlRewriteRules: '',
      useProxy: true,
    });

    // Simulate publisher Retry-After backoff on the resume-queued crawl job
    const retryDeadline = now + 90 * 60_000;
    db.prepare(
      `UPDATE jobs
       SET scheduled_at = ?, attempts = 1, result = ?
       WHERE id = ?`,
    ).run(
      retryDeadline,
      JSON.stringify({ retryAt: retryDeadline }),
      crawlRow.id,
    );

    // Opening in mode=app matches stamped crawl settings and promotes interactive=true without bypassing Retry-After
    await loadArticlePage({
      params: { id: 'art-resume-settings' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-resume-settings?mode=app'),
    } as never);
    expect(archiveMocks.fetchPublisherArticle).not.toHaveBeenCalled();

    const afterOpen = db
      .prepare(
        'SELECT status, scheduled_at, attempts, payload FROM jobs WHERE id = ?',
      )
      .get(crawlRow.id) as {
      status: string;
      scheduled_at: number;
      attempts: number;
      payload: string;
    };
    expect(afterOpen.status).toBe('queued');
    expect(afterOpen.scheduled_at).toBe(retryDeadline);
    expect(afterOpen.attempts).toBe(1);
    expect(JSON.parse(afterOpen.payload)).toEqual({
      articleId: 'art-resume-settings',
      feedId: 'feed-resume-settings',
      articleUrl: 'https://resume-settings.example/post',
      cssSelector: 'article.story-body',
      removeSelector: '',
      urlRewriteRules: '',
      useProxy: true,
      interactive: true,
    });
  });

  it('stamps the effective article crawl URL, preferring external_url and falling back to url', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at)
       VALUES ('feed-resume-target-url', 'https://target-url.example/rss', 'Target URL Feed', 1, 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, external_url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
        ('art-resume-external-url', 'feed-resume-target-url', 'https://target-url.example/redirect', ' https://publisher.example/story ', 'External URL Story', 'Short summary.', '<p>Short summary.</p>', ?, ?, ?),
        ('art-resume-url-fallback', 'feed-resume-target-url', 'https://target-url.example/fallback', '', 'Fallback URL Story', 'Short summary.', '<p>Short summary.</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    const resumed = reconcileResumedFeeds(['feed-resume-target-url'], {
      now,
      enqueueFetch: false,
      db,
    });
    expect(resumed.crawlJobsQueued).toBe(2);

    const payloads = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued' ORDER BY json_extract(payload, '$.articleId')",
      )
      .pluck()
      .all()
      .map((raw) => JSON.parse(String(raw)));
    expect(payloads).toEqual([
      {
        articleId: 'art-resume-external-url',
        feedId: 'feed-resume-target-url',
        articleUrl: 'https://publisher.example/story',
        cssSelector: '',
        removeSelector: '',
        urlRewriteRules: '',
        useProxy: false,
      },
      {
        articleId: 'art-resume-url-fallback',
        feedId: 'feed-resume-target-url',
        articleUrl: 'https://target-url.example/fallback',
        cssSelector: '',
        removeSelector: '',
        urlRewriteRules: '',
        useProxy: false,
      },
    ]);
  });

  it('queues and executes a fresh forced fetch when a feed is paused mid-fetch and immediately resumed before the canceled processing job unwinds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const fetcherModule = await import('#lib/server/feed/fetcher.ts');
    const {
      enqueueFeedFetch,
      runDueJobs,
      setFeedFetchSettledHandler,
      wakeActiveWorker,
    } = await import('#lib/server/feed/job-queue.ts');
    const { PATCH: patchFeed } =
      await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, last_fetch_status, last_fetch_at, created_at, updated_at)
       VALUES ('mid-cancel-resume', 'https://mid-cancel-resume.example/rss', 'Mid Cancel Resume', 1, 'success', ?, ?, ?)`,
    ).run(now - 5_000, now - 10_000, now - 5_000);
    db.prepare(
      `INSERT INTO feed_fetch_logs (id, feed_id, status, started_at, completed_at, created_at)
       VALUES ('prior-ok-mcr', 'mid-cancel-resume', 'success', ?, ?, ?)`,
    ).run(now - 5_100, now - 5_000, now - 5_100);

    let releaseFirstHttp!: () => void;
    const firstHttpEntered = new Promise<void>((resolve) => {
      vi.spyOn(fetcherModule, 'fetchFeed')
        .mockImplementationOnce(async () => {
          resolve();
          await new Promise<void>((resumeHttp) => {
            releaseFirstHttp = resumeHttp;
          });
          return {
            success: true,
            title: 'Stale Unwinding Response',
            items: [
              {
                guid: 'stale-unwinding-item',
                url: 'https://mid-cancel-resume.example/stale',
                title: 'Should Be Canceled',
                summary: 'Canceled mid-flight',
                categories: [],
              },
            ],
          };
        })
        .mockResolvedValueOnce({
          success: true,
          title: 'Fresh Resumed Response',
          items: [
            {
              guid: 'fresh-resumed-item',
              url: 'https://mid-cancel-resume.example/fresh',
              title: 'Freshly Ingested On Resume',
              summary: 'Fresh item after resume',
              categories: [],
            },
          ],
        });
    });

    setFeedFetchSettledHandler(() => {
      wakeActiveWorker({ maxJobs: 12 });
    });

    try {
      enqueueFeedFetch('mid-cancel-resume', { force: true, now });
      const workerPromise = runDueJobs({ maxJobs: 12 });
      await firstHttpEntered;

      // Pause mid-fetch while processing forced fetch #1 is still in flight
      const pauseRes = await patchFeed(
        feedPatchEvent('mid-cancel-resume', { enabled: false }),
      );
      expect(pauseRes.status).toBe(200);

      // Immediately resume while processing forced fetch #1 is still unwinding
      const resumeRes = await patchFeed(
        feedPatchEvent('mid-cancel-resume', { enabled: true }),
      );
      expect(resumeRes.status).toBe(200);

      // Release slow HTTP call #1 -> fetch #1 aborts as 'canceled' and follow-up fetch #2 runs immediately
      releaseFirstHttp();
      await workerPromise;
      await runDueJobs({ maxJobs: 12 });

      const ingestedGuids = db
        .prepare(
          "SELECT guid FROM articles WHERE feed_id = 'mid-cancel-resume' ORDER BY guid",
        )
        .pluck()
        .all() as string[];
      expect(ingestedGuids).toEqual(['fresh-resumed-item']);

      const logStatuses = db
        .prepare(
          "SELECT status FROM feed_fetch_logs WHERE feed_id = 'mid-cancel-resume' ORDER BY created_at ASC, rowid ASC",
        )
        .pluck()
        .all() as string[];
      expect(logStatuses).toEqual(['success', 'canceled', 'success']);
    } finally {
      setFeedFetchSettledHandler(null);
    }
  });

  it('applies unexpired retryAt floors from failed feed_fetch jobs during reconcileResumedFeeds unless superseded, and runs importOpml forced follow-ups after unforced exhaustion', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const fetcherModule = await import('#lib/server/feed/fetcher.ts');
    const { enqueueFeedFetch, getJob, getLatestFeedFetchJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { importOpml } = await import('#lib/server/opml.ts');
    const db = getDb();
    const now = Date.now();
    const futureRetryAt = now + 180_000;

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, error_count, poll_suspended_reason, created_at, updated_at)
       VALUES ('res-failed-floor', 'https://res-floor.example/rss', 'Floor Feed', 1, 0, NULL, ?, ?),
              ('res-superseded-floor', 'https://res-sup-floor.example/rss', 'Superseded Floor', 1, 0, NULL, ?, ?),
              ('res-opml-exhaust', 'https://res-opml.example/rss', 'OPML Exhaust', 1, 9, NULL, ?, ?)`,
    ).run(now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('failed-floor-job', 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?),
              ('failed-sup-job', 'feed_fetch', 'failed', ?, ?, 'HTTP 429', 1, 4, ?, ?)`,
    ).run(
      JSON.stringify({ feedId: 'res-failed-floor' }),
      JSON.stringify({ retryAt: futureRetryAt }),
      now - 1_000,
      now - 2_000,
      JSON.stringify({ feedId: 'res-superseded-floor' }),
      JSON.stringify({ retryAt: futureRetryAt, reason: 'superseded' }),
      now - 1_000,
      now - 2_000,
    );

    reconcileResumedFeeds(['res-failed-floor', 'res-superseded-floor'], {
      now: now + 500,
      db,
    });

    expect(getLatestFeedFetchJob('res-failed-floor')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: futureRetryAt,
      result: { retryAt: futureRetryAt },
    });
    expect(getLatestFeedFetchJob('res-superseded-floor')).toMatchObject({
      status: 'queued',
      attempts: 0,
      scheduledAt: now + 500,
    });

    // OPML import re-enabling a feed while an unforced poll is exhausting runs the forced follow-up after exhaustion
    let releaseUnforced!: () => void;
    const unforcedEntered = new Promise<void>((resolve) => {
      vi.spyOn(fetcherModule, 'fetchFeed')
        .mockImplementationOnce(async () => {
          resolve();
          await new Promise<void>((r) => {
            releaseUnforced = r;
          });
          return {
            success: false,
            items: [],
            httpStatus: 500,
            error: 'HTTP 500 Upstream Down',
          };
        })
        .mockResolvedValueOnce({
          success: true,
          httpStatus: 200,
          title: 'OPML Recovered',
          items: [
            {
              guid: 'opml-rec-1',
              url: 'https://res-opml.example/post-1',
              title: 'Recovered via OPML',
              categories: [],
            },
          ],
        });
    });

    const unforcedPoll = enqueueFeedFetch('res-opml-exhaust', { now });
    db.prepare('UPDATE jobs SET attempts = 3 WHERE id = ?').run(
      unforcedPoll.id,
    );
    const worker = runDueJobs({ maxJobs: 1, jobId: unforcedPoll.id });
    await unforcedEntered;

    // Resume a suspended feed without config edits via importOpml (forcedFetchFeedIds) while the unforced poll is still in flight
    db.prepare(
      "UPDATE feeds SET poll_suspended_reason = 'gone_410' WHERE id = 'res-opml-exhaust'",
    ).run();
    const opmlXml = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <body>
          <outline text="OPML Exhaust" type="rss" xmlUrl="https://res-opml.example/rss" fmmSuspendedReason="" />
        </body>
      </opml>`;
    const imported = await importOpml(opmlXml);
    expect(imported.updated).toBe(1);

    releaseUnforced();
    await worker;
    await runDueJobs({ maxJobs: 4 });

    expect(getJob(unforcedPoll.id)?.status).toBe('failed');
    expect(getLatestFeedFetchJob('res-opml-exhaust')?.status).toBe('completed');
    expect(
      db
        .prepare("SELECT guid FROM articles WHERE feed_id = 'res-opml-exhaust'")
        .pluck()
        .all(),
    ).toEqual(['opml-rec-1']);
  });

  it('scopes prompt snapshot staleness checks to resumed feedIds without scanning or pruning unrelated feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const {
      readPersistedPromptSnapshotForRow,
      recordPromptSnapshot,
      resetInMemoryPromptSnapshots,
    } = await import('#lib/server/ai/prompt-snapshots.ts');
    const { reconcileResumedFeeds } = await import('./resume');

    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-resume-scope' }));
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-resume-scope', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('ai_enabled', 'true', ?), ('ai_config_revision', '1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(now, now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?), (?, ?, ?, 0, ?, ?)',
    ).run(
      'feed-scope-target',
      'https://scope-target.example/rss.xml',
      'Target Feed',
      now,
      now,
      'feed-scope-unrelated',
      'https://scope-unrelated.example/rss.xml',
      'Unrelated Paused Feed',
      now,
      now,
    );

    const seedTracked = (
      articleId: string,
      feedId: string,
      metaId: string,
      dbContent: string,
      snapshotContent: string,
    ) => {
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, guid, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'Summary', ?, 'full', 0, 0, 0, ?, ?, ?)`,
      ).run(
        articleId,
        feedId,
        `guid-${articleId}`,
        `https://example.com/${articleId}`,
        `Title ${articleId}`,
        dbContent,
        now - 1_000,
        now - 1_000,
        now - 100,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES (?, ?, 'Ready AI summary', 'ready', ?, ?)`,
      ).run(metaId, articleId, now - 500, now - 1_000);
      recordPromptSnapshot(
        db,
        articleId,
        {
          metadataId: metaId,
          createdAt: now - 1_000,
          revision: 1,
          promptInput: normalizeArticlePromptInput({
            title: `Title ${articleId}`,
            author: '',
            categories: '[]',
            summary: 'Summary',
            content: snapshotContent,
          }),
          rankingInput: normalizeArticleRankingInput({
            title: `Title ${articleId}`,
            author: '',
            categories: '[]',
            summary: 'Summary',
            aiSummary: 'Ready AI summary',
            content: snapshotContent,
          }),
        },
        now - 500,
      );
    };

    seedTracked(
      'scope-target-art',
      'feed-scope-target',
      'meta-scope-target',
      '<p>Updated target body while paused.</p>',
      '<p>Old target body.</p>',
    );
    for (let i = 0; i < 10; i += 1) {
      seedTracked(
        `scope-other-art-${i}`,
        'feed-scope-unrelated',
        `meta-scope-other-${i}`,
        `<p>Updated unrelated body ${i}.</p>`,
        `<p>Old unrelated body ${i}.</p>`,
      );
    }

    resetInMemoryPromptSnapshots();

    let snapshotPhase1Rows = 0;
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const isPhase1 =
        sql.includes('JOIN article_ai_metadata am ON am.article_id = a.id') &&
        !sql.includes('LEFT JOIN article_ai_metadata') &&
        sql.includes('json_each');
      if (!isPhase1) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const orig = Reflect.get(target, prop, receiver);
          if (prop === 'all' && typeof orig === 'function') {
            return (...args: unknown[]) => {
              const rows = orig.apply(target, args) as unknown[];
              snapshotPhase1Rows += rows.length;
              return rows;
            };
          }
          return typeof orig === 'function' ? orig.bind(target) : orig;
        },
      });
    }) as typeof db.prepare);

    try {
      reconcileResumedFeeds(['feed-scope-target'], {
        now,
        db,
        enqueueFetch: false,
      });
      // Queried ONLY feed-scope-target's 1 row, not the 10 rows on feed-scope-unrelated
      expect(snapshotPhase1Rows).toBe(1);
    } finally {
      prepareSpy.mockRestore();
    }

    expect(
      db
        .prepare(
          "SELECT processed_at FROM article_ai_metadata WHERE article_id = 'scope-target-art'",
        )
        .pluck()
        .get(),
    ).toBeNull();
    // Unrelated feed's metadata and persisted prompt snapshots were neither scanned nor pruned
    expect(
      db
        .prepare(
          "SELECT processed_at FROM article_ai_metadata WHERE article_id = 'scope-other-art-0'",
        )
        .pluck()
        .get(),
    ).toBe(now - 500);
    expect(
      readPersistedPromptSnapshotForRow(db, 'scope-other-art-0', {
        metadataId: 'meta-scope-other-0',
        createdAt: now - 1_000,
      }),
    ).not.toBeNull();
  });

  it('queues forced crawls stamped with removeSelector on resume under 60 queries and retains unread remove_selector tombstones during pruneOperationalHistory', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const { pruneOperationalHistory } = await import('#lib/server/logging.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, title, enabled, fetch_full_text, css_selector, remove_selector, use_proxy, created_at, updated_at
      ) VALUES ('feed-resume-rm', 'https://resume-rm.example/rss', 'Resume Remove Selector', 1, 1, '', ' .sponsor-callout ', 0, ?, ?)`,
    ).run(now, now);

    const fullHtml = `<p>${'Complete RSS article paragraph with embedded sponsor callout block. '.repeat(8)}</p>`;
    db.prepare(
      `INSERT INTO articles (
        id, feed_id, url, title, summary, content, body_origin, read, saved, fetched_at, created_at, updated_at
      ) VALUES
        ('art-rm-unread', 'feed-resume-rm', 'https://resume-rm.example/1', 'Unread Full Story', 'Summary 1', ?, 'full', 0, 0, ?, ?, ?),
        ('art-rm-read', 'feed-resume-rm', 'https://resume-rm.example/2', 'Read Full Story', 'Summary 2', ?, 'full', 1, 0, ?, ?, ?)`,
    ).run(fullHtml, now, now, now, fullHtml, now, now, now);

    const origPrepare = db.prepare.bind(db);
    let resumeQueries = 0;
    const querySpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              resumeQueries += 1;
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    const resumed = reconcileResumedFeeds(['feed-resume-rm'], {
      now,
      enqueueFetch: false,
      db,
    });
    querySpy.mockRestore();

    expect(resumeQueries).toBeLessThan(60);
    expect(resumed.crawlJobsQueued).toBe(1);

    const queuedJob = db
      .prepare(
        "SELECT id, payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .get() as { id: string; payload: string };
    expect(JSON.parse(queuedJob.payload)).toEqual({
      articleId: 'art-rm-unread',
      feedId: 'feed-resume-rm',
      articleUrl: 'https://resume-rm.example/1',
      cssSelector: '',
      removeSelector: '.sponsor-callout',
      urlRewriteRules: '',
      useProxy: false,
      force: true,
    });

    // Settle both unread and read full-article crawl tombstones 35 days ago (older than 30d JOB_HISTORY_RETENTION_MS cutoff)
    const thirtyFiveDaysAgo = now - 35 * 86_400_000;
    db.prepare(
      `UPDATE jobs
       SET status = 'completed',
           result = '{"status":"unchanged","upgraded":false}',
           completed_at = ?,
           created_at = ?
       WHERE id = ?`,
    ).run(thirtyFiveDaysAgo, thirtyFiveDaysAgo, queuedJob.id);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-rm-read-old', 'article_crawl', 'completed', ?, '{"status":"unchanged","upgraded":false}', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-rm-read',
        feedId: 'feed-resume-rm',
        cssSelector: '',
        removeSelector: '.sponsor-callout',
        useProxy: false,
      }),
      thirtyFiveDaysAgo,
      thirtyFiveDaysAgo,
    );

    pruneOperationalHistory(now);

    const remainingJobIds = db
      .prepare("SELECT id FROM jobs WHERE type = 'article_crawl' ORDER BY id")
      .pluck()
      .all() as string[];
    expect(remainingJobIds).toEqual([queuedJob.id]);

    // Because the unread remove_selector tombstone was retained, a subsequent resume does not re-queue a duplicate crawl
    const secondResume = reconcileResumedFeeds(['feed-resume-rm'], {
      now,
      enqueueFetch: false,
      db,
    });
    expect(secondResume.crawlJobsQueued).toBe(0);
  });

  it('queues forced article_crawl jobs with removeSelector for unread full-body items on resume without premature body auto-hides while protecting saved snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { reconcileResumedFeeds } =
      await import('#lib/server/feed/resume.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, remove_selector, use_proxy, created_at, updated_at)
       VALUES
         ('feed-resume-train-obit', 'https://resume-train.example/rss', 'Resume Train', 1, 0, '', '', 0, ?, ?),
         ('feed-resume-rm', 'https://resume-rm.example/rss', 'Resume Remove Selector', 1, 1, '', '  .sponsor-obit  ', 0, ?, ?)`,
    ).run(now, now, now, now);

    for (let i = 1; i <= 4; i += 1) {
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, categories, fetched_at, created_at, updated_at)
         VALUES (?, 'feed-resume-train-obit', ?, ?, 'Obituary notice', '<p>In memoriam notice.</p>', '[]', ?, ?, ?)`,
      ).run(
        `res-obit-${i}`,
        `https://resume-train.example/obit-${i}`,
        `In Memoriam Notice ${i}`,
        now - i * 1000,
        now,
        now,
      );
      recordInteraction(`res-obit-${i}`, 'thumbs_down');
    }
    db.prepare('DELETE FROM jobs').run();

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES
         ('res-rm-unread-full', 'feed-resume-rm', 'https://resume-rm.example/1', 'Database WAL Internals', 'Short summary.', '<article><p>Deep technical analysis of write-ahead logging.</p><div class="sponsor-obit">In Memoriam: sponsored tribute.</div></article>', 'full', 0, 0, 0, ?, ?, ?),
         ('res-rm-saved-full', 'feed-resume-rm', 'https://resume-rm.example/2', 'Saved WAL Bookmark', 'Short summary.', '<p>Saved full body snapshot.</p>', 'full', 0, 1, 0, ?, ?, ?)`,
    ).run(now - 100, now, now, now - 200, now, now);

    const resumed = reconcileResumedFeeds(['feed-resume-rm'], {
      now,
      enqueueFetch: false,
      db,
    });
    expect(resumed.articlesHidden).toBe(0);
    expect(resumed.crawlJobsQueued).toBe(1);

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .pluck()
        .get('res-rm-unread-full'),
    ).toBe(0);

    const crawlPayloads = db
      .prepare(
        "SELECT payload FROM jobs WHERE type = 'article_crawl' AND status = 'queued'",
      )
      .pluck()
      .all()
      .map((raw) => JSON.parse(String(raw)));
    expect(crawlPayloads).toEqual([
      {
        articleId: 'res-rm-unread-full',
        feedId: 'feed-resume-rm',
        articleUrl: 'https://resume-rm.example/1',
        cssSelector: '',
        removeSelector: '.sponsor-obit',
        urlRewriteRules: '',
        useProxy: false,
        force: true,
      },
    ]);
  });

  it('unhides preference_model auto-hidden articles older than 14 days when resuming a paused feed', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PATCH } = await import('../../../routes/api/feeds/[id]/+server');
    const db = getDb();
    const now = Date.now();
    const staleTimestamp = now - 17 * 24 * 60 * 60 * 1000;

    db.prepare('DELETE FROM user_preference_memory').run();
    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('paused-old-autohide', 'https://old-autohide.example/rss', 'Paused Old AutoHide', 0, ?, ?)`,
    ).run(staleTimestamp, staleTimestamp);

    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, categories, read, saved, hidden,
          published_at, fetched_at, hidden_at, created_at, updated_at)
       VALUES ('old-auto-hidden-resume', 'paused-old-autohide', 'https://old-autohide.example/1',
               'Older Auto-Hidden Article', 'Was auto-hidden while feed was active', '["obits"]',
               0, 0, 1, ?, ?, ?, ?, ?),
              ('old-manual-hidden-resume', 'paused-old-autohide', 'https://old-autohide.example/2',
               'Older Manual-Hidden Article', 'Manually hidden by reader', '["obits"]',
               0, 0, 1, ?, ?, ?, ?, ?)`,
    ).run(
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
      staleTimestamp,
    );

    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('old-ah-resume-evt', 'old-auto-hidden-resume', 'hide', ?, '{"auto":true,"reason":"preference_model"}'),
              ('old-mh-resume-evt', 'old-manual-hidden-resume', 'hide', ?, '{}')`,
    ).run(staleTimestamp, staleTimestamp);

    const res = await PATCH(
      feedPatchEvent('paused-old-autohide', { enabled: true }),
    );
    expect(res.status).toBe(200);

    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('old-auto-hidden-resume'),
    ).toEqual({ hidden: 0 });
    expect(
      db
        .prepare('SELECT hidden FROM articles WHERE id = ?')
        .get('old-manual-hidden-resume'),
    ).toEqual({ hidden: 1 });
  });
});
