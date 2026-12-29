import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

const mocks = vi.hoisted(() => {
  const defaultGetProvider = async (id: string) =>
    id === 'openai'
      ? {
          id: 'openai',
          name: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          requiredEnvVars: ['OPENAI_API_KEY'],
          models: [{ id: 'gpt-4o-mini', temperature: true }],
        }
      : undefined;
  return {
    defaultGetProvider,
    getProvider: vi.fn(defaultGetProvider),
  };
});

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: mocks.getProvider,
}));

describe('weekly digest', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-digest-');
  });

  beforeEach(() => {
    mocks.getProvider.mockReset();
    mocks.getProvider.mockImplementation(mocks.defaultGetProvider);
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key LIKE 'provider_cooldown_%' OR key IN ('calm_daily_briefing_history', 'ai_enabled', 'ai_config_revision', 'ranking_provider', 'ranking_provider_revision', 'ranking_feedback_revision')",
      )
      .run();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('summarizes the last 7 days and reuses the weekly cache', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example One', now, now);
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-2', 'https://example.com/rss-2', 'Example Two', now, now);

    const seedArticle = (
      id: string,
      feedId: string,
      title: string,
      summary: string,
      score: number,
      publishedOffsetDays: number,
      read = 0,
      saved = 0,
      hidden = 0,
      categories = '["news"]',
    ) => {
      const publishedAt = now - publishedOffsetDays * 24 * 60 * 60 * 1000;
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        title,
        summary,
        hidden,
        read,
        saved,
        publishedAt,
        publishedAt,
        score,
        score,
        categories,
        now,
        now,
      );
    };

    seedArticle(
      'recent-high',
      'feed-1',
      'Major update arrives',
      'A major update rolled out this week.',
      95,
      1,
      0,
      1,
      0,
      '["ai","release"]',
    );
    seedArticle(
      'recent-low',
      'feed-2',
      'Secondary story',
      'A smaller but relevant follow-up.',
      35,
      2,
      1,
      0,
      0,
      '["policy"]',
    );
    seedArticle(
      'stale-story',
      'feed-2',
      'Too old',
      'Should not appear in the digest window.',
      100,
      10,
      0,
      0,
      0,
      '["old"]',
    );

    const first = await getWeeklyDigestArticles(now);
    expect(first.cacheHit).toBe(false);
    expect(first.totalArticles).toBe(2);
    expect(first.totalFeeds).toBe(2);
    expect(first.topStories.length).toBeGreaterThan(0);
    expect(first.missedStories.length).toBeGreaterThan(0);
    expect(first.themes).toEqual([]);
    expect(first.summary).toBeTruthy();

    const second = await getWeeklyDigestArticles(now + 1_000);
    expect(second.cacheHit).toBe(true);
    expect(first.aiGenerated).toBe(false);
    expect(second.aiGenerated).toBe(false);
    expect(second.headline).toBe(first.headline);
    expect(second.topStories.map((story) => story.article.id)).toEqual(
      first.topStories.map((story) => story.article.id),
    );

    const cached = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
      )
      .get() as { value: string };
    expect(JSON.parse(cached.value).source).toBe('fallback');

    db.prepare('UPDATE articles SET categories = ? WHERE id = ?').run(
      '["updated"]',
      'recent-high',
    );
    const changed = await getWeeklyDigestArticles(now + 1_000);
    expect(changed.cacheHit).toBe(false);
  });

  it('keys activeFeeds by feedId with deterministic tie-breaking for duplicate and blank feed titles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    const insertFeed = db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    insertFeed.run(
      'feed-dup-b',
      'https://b.example.com/rss',
      'Engineering Blog',
      now,
      now,
    );
    insertFeed.run(
      'feed-dup-a',
      'https://a.example.com/rss',
      'Engineering Blog',
      now,
      now,
    );
    insertFeed.run(
      'feed-blank-z',
      'https://z.example.com/rss',
      '   ',
      now,
      now,
    );
    insertFeed.run('feed-blank-a', 'https://a2.example.com/rss', '', now, now);
    insertFeed.run(
      'feed-top',
      'https://top.example.com/rss',
      'Engineering Blog',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at,
          heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 80, 80, ?, ?)`,
    );
    insertArticle.run(
      'top-1',
      'feed-top',
      'https://top.example.com/1',
      'Top story one',
      'Summary one.',
      now - 1_000,
      now - 1_000,
      now,
      now,
    );
    insertArticle.run(
      'top-2',
      'feed-top',
      'https://top.example.com/2',
      'Top story two',
      'Summary two.',
      now - 2_000,
      now - 2_000,
      now,
      now,
    );
    insertArticle.run(
      'dup-b-1',
      'feed-dup-b',
      'https://b.example.com/1',
      'Duplicate title feed B story',
      'Summary B.',
      now - 3_000,
      now - 3_000,
      now,
      now,
    );
    insertArticle.run(
      'dup-a-1',
      'feed-dup-a',
      'https://a.example.com/1',
      'Duplicate title feed A story',
      'Summary A.',
      now - 4_000,
      now - 4_000,
      now,
      now,
    );
    insertArticle.run(
      'blank-z-1',
      'feed-blank-z',
      'https://z.example.com/1',
      'Whitespace feed story',
      'Summary Z.',
      now - 5_000,
      now - 5_000,
      now,
      now,
    );
    insertArticle.run(
      'blank-a-1',
      'feed-blank-a',
      'https://a2.example.com/1',
      'Empty title feed story',
      'Summary blank A.',
      now - 6_000,
      now - 6_000,
      now,
      now,
    );

    const result = await getWeeklyDigestArticles({ now, forceRefresh: true });

    expect(result.activeFeeds).toEqual([
      { feedId: 'feed-top', title: 'Engineering Blog', count: 2 },
      { feedId: 'feed-dup-a', title: 'Engineering Blog', count: 1 },
      { feedId: 'feed-dup-b', title: 'Engineering Blog', count: 1 },
      { feedId: 'feed-blank-a', title: 'Unknown Feed', count: 1 },
      { feedId: 'feed-blank-z', title: 'Unknown Feed', count: 1 },
    ]);
  });

  it('prefers ready AI summaries over stub RSS summaries, falls back to direct RSS summaries and stripped content excerpts, and ignores pending AI metadata', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      getWeeklyDigestArticles,
      getWeeklyDigestSelectionPreview,
      projectDigestResponse,
    } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-summary',
      'https://summary.example.com/rss',
      'Summary Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, published_at, fetched_at,
          heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, 'feed-summary', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1) Start with empty summary and empty content -> keeps deterministic fallback copy
    insertArticle.run(
      'crawl-upgrade',
      'https://summary.example.com/crawl-upgrade',
      'Full text story awaiting crawl',
      '   ',
      '',
      0,
      now - 1_000,
      now - 1_000,
      95,
      95,
      now,
      now,
    );
    insertArticle.run(
      'html-summary',
      'https://summary.example.com/html-summary',
      'RSS HTML summary story',
      '<p>Direct <b>RSS</b> summary &amp; notes.</p>',
      '<article><p>Body text should not override direct RSS summary.</p></article>',
      1,
      now - 2_000,
      now - 2_000,
      80,
      80,
      now,
      now,
    );
    insertArticle.run(
      'stub-comments',
      'https://summary.example.com/stub-comments',
      'Aggregator link post with stub comments summary',
      '<p>Comments</p>',
      '<article><p>Body excerpt behind stub link.</p></article>',
      0,
      now - 3_000,
      now - 3_000,
      88,
      88,
      now,
      now,
    );

    const initial = await getWeeklyDigestArticles(now);
    expect(initial.cacheHit).toBe(false);
    expect(
      initial.briefing.topSignal.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toBe('Representative article from Summary Feed.');
    expect(
      initial.briefing.worthYourTime.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toBe('Unread article worth a look.');
    expect(
      initial.missedStories.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toBe('Unread article worth a look.');
    expect(
      initial.briefing.whatChanged.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toContain('Full text story awaiting crawl');

    // Non-ready AI metadata must be ignored and must NOT invalidate cache
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, created_at)
       VALUES (?, 'crawl-upgrade', 'Unverified pending AI summary', 'pending', ?)`,
    ).run('ai-crawl-upgrade', now);
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, created_at)
       VALUES (?, 'stub-comments', 'Pending AI summary should not replace yet', 'pending', ?)`,
    ).run('ai-stub-comments', now);

    const stillCached = await getWeeklyDigestArticles(now + 500);
    expect(stillCached.cacheHit).toBe(true);

    // 2) Crawling full-text HTML into articles.content invalidates cache and populates stripped excerpt
    db.prepare('UPDATE articles SET content = ? WHERE id = ?').run(
      '<article><script>window.bad = 1;</script><p>Crawled <em>publisher</em> lead paragraph with key findings.</p></article>',
      'crawl-upgrade',
    );

    const afterCrawl = await getWeeklyDigestArticles(now + 1_000);
    expect(afterCrawl.cacheHit).toBe(false);
    const crawledTop = afterCrawl.briefing.topSignal.find(
      (story) => story.article.id === 'crawl-upgrade',
    );
    expect(crawledTop?.reason).toBe(
      'Crawled publisher lead paragraph with key findings.',
    );
    expect(
      afterCrawl.briefing.worthYourTime.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toBe(
      'Unread and worth a look: Crawled publisher lead paragraph with key findings.',
    );
    expect(
      afterCrawl.briefing.whatChanged.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toContain('Crawled publisher lead paragraph with key findings.');

    const crawledArticle = afterCrawl.allArticles.find(
      (article) => article.id === 'crawl-upgrade',
    );
    expect(crawledArticle?.summary).toBe(
      'Crawled publisher lead paragraph with key findings.',
    );
    expect(crawledArticle).not.toHaveProperty('content');
    expect(crawledArticle).not.toHaveProperty('content_excerpt');
    expect(crawledArticle).not.toHaveProperty('ai_summary');

    // Without ready AI metadata, direct RSS summary overrides body content and strips HTML
    const rssHtmlArticle = afterCrawl.allArticles.find(
      (article) => article.id === 'html-summary',
    );
    expect(rssHtmlArticle?.summary).toBe('Direct RSS summary & notes.');

    // 3) Ready AI metadata overrides both stub RSS summaries (<p>Comments</p>) and crawled content excerpts, invalidating cache
    db.prepare(
      `UPDATE article_ai_metadata
       SET summary = ?, analysis_status = 'ready', processed_at = ?
       WHERE article_id = 'crawl-upgrade'`,
    ).run('Grounded AI metadata summary.', now + 2_000);
    db.prepare(
      `UPDATE article_ai_metadata
       SET summary = ?, analysis_status = 'ready', processed_at = ?
       WHERE article_id = 'stub-comments'`,
    ).run('Analyzed AI summary replacing stub comments link.', now + 2_000);

    const afterReadyAi = await getWeeklyDigestArticles(now + 2_000);
    expect(afterReadyAi.cacheHit).toBe(false);
    expect(
      afterReadyAi.briefing.topSignal.find(
        (story) => story.article.id === 'crawl-upgrade',
      )?.reason,
    ).toBe('Grounded AI metadata summary.');
    expect(
      afterReadyAi.briefing.topSignal.find(
        (story) => story.article.id === 'stub-comments',
      )?.reason,
    ).toBe('Analyzed AI summary replacing stub comments link.');
    expect(
      afterReadyAi.allArticles.find((article) => article.id === 'crawl-upgrade')
        ?.summary,
    ).toBe('Grounded AI metadata summary.');
    expect(
      afterReadyAi.allArticles.find((article) => article.id === 'stub-comments')
        ?.summary,
    ).toBe('Analyzed AI summary replacing stub comments link.');

    const projected = projectDigestResponse(afterReadyAi);
    expect(
      projected.allArticles.find((article) => article.id === 'stub-comments')
        ?.summary,
    ).toBe('Analyzed AI summary replacing stub comments link.');

    const preview = getWeeklyDigestSelectionPreview(afterReadyAi.allArticles);
    expect(preview.find((item) => item.id === 'crawl-upgrade')?.summary).toBe(
      'Grounded AI metadata summary.',
    );
    expect(preview.find((item) => item.id === 'stub-comments')?.summary).toBe(
      'Analyzed AI summary replacing stub comments link.',
    );
    expect(preview.find((item) => item.id === 'html-summary')?.summary).toBe(
      'Direct RSS summary & notes.',
    );
  });

  it('keeps epoch milliseconds from overpowering digest relevance scores', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-score',
      'https://example.com/score.xml',
      'Score Feed',
      now,
      now,
    );

    const insert = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at,
          heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      'older-high-score',
      'feed-score',
      'https://example.com/older-high-score',
      'An older high value report',
      'A detailed report with clear findings.',
      now - 5 * 24 * 60 * 60 * 1000,
      now,
      90,
      90,
      now,
      now,
    );
    insert.run(
      'newer-low-score',
      'feed-score',
      'https://example.com/newer-low-score',
      'A new low value update',
      'A short update without much detail.',
      now,
      now,
      20,
      20,
      now,
      now,
    );

    const result = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });

    expect(result.briefing.topSignal[0]?.article.id).toBe('older-high-score');
  });

  it('rejects malformed or ungrounded AI briefing output', async () => {
    const { normalizeCalmBriefingResponse } = await import('./digest');
    const response = {
      headline: 'Calm update',
      summary: 'A short grounded summary.',
      takeaways: ['A source-grounded takeaway.'],
      themes: [
        {
          name: 'Policy Update',
          summary: 'Two articles describe the policy update.',
          articleIds: ['outside-1', 'outside-2'],
        },
      ],
      topSignal: [{ articleId: 'outside-1', reason: 'Not in the prompt.' }],
      worthYourTime: [],
      whatChanged: [],
      uncertainty: [],
    };

    expect(normalizeCalmBriefingResponse(response, new Set(['inside']))).toBe(
      null,
    );
    expect(
      normalizeCalmBriefingResponse(
        { ...response, summary: { text: 'Object shaped output' } },
        new Set(['inside']),
      ),
    ).toBeNull();
    expect(
      normalizeCalmBriefingResponse(
        {
          ...response,
          topSignal: [{ articleId: 'inside', reason: 'A listed article.' }],
        },
        new Set(['inside']),
      ),
    ).toMatchObject({ topStories: [{ articleId: 'inside' }] });
  });

  it('includes read articles hidden on open, but excludes thumbs-down and unread-hidden articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example Feed', now, now);

    const seedArticle = (
      id: string,
      title: string,
      read: number,
      hidden: number,
      score: number,
      thumbsDown = 0,
    ) => {
      const publishedAt = now - 2 * 24 * 60 * 60 * 1000;
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, thumbs_down, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        'feed-1',
        `https://example.com/${id}`,
        title,
        `${title} summary`,
        hidden,
        read,
        thumbsDown,
        publishedAt,
        publishedAt,
        score,
        score,
        '["news"]',
        now,
        now,
      );
    };

    seedArticle('hidden-read', 'Read article hidden on open', 1, 1, 95);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-hidden-read-open',
      'hidden-read',
      'hide',
      now - 1_000,
      '{"auto":1,"reason":"hide_on_open"}',
    );
    seedArticle('visible-unread', 'Unread article still visible', 0, 0, 90);
    seedArticle(
      'thumbs-down-visible',
      'Visible article with thumbs down',
      0,
      0,
      85,
      1,
    );
    seedArticle(
      'thumbs-down-hidden-read',
      'Hidden read article with thumbs down',
      1,
      1,
      80,
      1,
    );
    seedArticle(
      'hidden-unread',
      'Unread article hidden without being read',
      0,
      1,
      75,
    );

    const result = await getWeeklyDigestArticles(now);

    expect(result.totalArticles).toBe(2);
    expect(result.unreadArticles).toBe(1);
    expect(result.allArticles.map((article) => article.id)).toEqual([
      'hidden-read',
      'visible-unread',
    ]);
    expect(result.allArticles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'hidden-read', read: 1, hidden: 1 }),
        expect.objectContaining({ id: 'visible-unread', read: 0, hidden: 0 }),
      ]),
    );
    expect(result.allArticles.map((article) => article.id)).not.toEqual(
      expect.arrayContaining([
        'thumbs-down-visible',
        'thumbs-down-hidden-read',
        'hidden-unread',
      ]),
    );
    expect(result.topStories.map((story) => story.article.id)).toEqual([
      'hidden-read',
      'visible-unread',
    ]);
    expect(result.missedStories.map((story) => story.article.id)).toEqual([
      'visible-unread',
      'hidden-read',
    ]);
    expect(
      [...result.topStories, ...result.missedStories].map(
        (story) => story.article.id,
      ),
    ).not.toEqual(
      expect.arrayContaining([
        'thumbs-down-visible',
        'thumbs-down-hidden-read',
        'hidden-unread',
      ]),
    );
  });

  it('normalizes malformed cached ai text fields', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example One', now, now);

    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'recent-high',
      'feed-1',
      'Major update arrives',
      'A major update rolled out this week.',
      0,
      0,
      0,
      1,
      now,
      now,
      95,
      95,
      '["ai","release"]',
      now,
      now,
    );

    await getWeeklyDigestArticles(now);

    const cacheRow = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
      )
      .get() as { value: string } | undefined;
    expect(cacheRow).toBeTruthy();

    const cache = JSON.parse(cacheRow?.value || '{}');
    cache.raw.themes = [
      {
        name: { text: 'Weekly AI Theme' },
        summary: { text: 'Objects should not leak into the UI' },
        articleIds: [{ text: 'recent-high' }],
      },
    ];
    cache.raw.topStories = [
      {
        articleId: { text: 'recent-high' },
        reason: { text: 'Representative article from the week' },
      },
    ];
    cache.raw.missedStories = [
      {
        articleId: { text: 'recent-high' },
        reason: { text: 'Worth a quick look' },
      },
    ];

    db.prepare(
      "UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'weekly_digest_cache'",
    ).run(JSON.stringify(cache), now);

    const result = await getWeeklyDigestArticles(now);
    expect(result.cacheHit).toBe(true);
    expect(result.themes[0]?.name).toBe('Weekly AI Theme');
    expect(result.themes[0]?.summary).toBe(
      'Objects should not leak into the UI',
    );
    expect(result.topStories[0]?.reason).toBe(
      'Representative article from the week',
    );
    expect(result.missedStories[0]?.reason).toBe('Worth a quick look');
    expect(result.takeaways.join(' ')).not.toMatch(/Object Object/i);
  });

  it('ignores object-shaped categories when deriving heuristic themes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example One', now, now);

    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'recent-high',
      'feed-1',
      'https://example.com/high',
      'Major update arrives',
      'A major update rolled out this week.',
      0,
      0,
      1,
      now,
      now,
      95,
      95,
      '[{"label":"ai"},{"name":"release"}]',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'recent-second',
      'feed-1',
      'https://example.com/second',
      'Major update rollout notes',
      'Second story sharing object-shaped categories.',
      0,
      0,
      0,
      now - 1000,
      now - 1000,
      85,
      85,
      '[{"label":"ai"},{"name":"release"}]',
      now,
      now,
    );

    const result = await getWeeklyDigestArticles(now);
    const themeNames = result.themes.map((theme) => theme.name);
    expect(themeNames.length).toBeGreaterThan(0);
    expect(themeNames).not.toContain('Object Object');
    expect(
      themeNames.every((name) => {
        const words = name.split(/\s+/).filter(Boolean).length;
        return words >= 2 && words <= 3;
      }),
    ).toBe(true);
    expect(themeNames[0]).not.toMatch(/^(Nyt|Codex|Question|Complaint)$/i);
  });

  it('deduplicates related coverage while retaining every eligible article', async () => {
    const { deduplicateDigestArticles } = await import('./digest');
    const article = (
      id: string,
      title: string,
      url: string,
      feedId: string,
    ) => ({
      id,
      feed_id: feedId,
      url,
      title,
      author: null,
      summary: `${title} summary`,
      image_url: null,
      categories: '[]',
      published_at: Date.now(),
      fetched_at: Date.now(),
      read: 0,
      saved: 0,
      hidden: 0,
      thumbs_up: 0,
      thumbs_down: 0,
      heuristic_score: id === 'lead' ? 90 : 40,
      combined_score: id === 'lead' ? 90 : 40,
      feed_title: feedId,
      feed_url: url,
      feed_open_mode: 'app',
    });

    const result = deduplicateDigestArticles([
      article(
        'lead',
        'City council approves clean energy plan',
        'https://one.example/story',
        'one',
      ),
      article(
        'related',
        'City council approves clean energy plan',
        'https://two.example/story?utm_source=feed',
        'two',
      ),
      article(
        'different',
        'Local museum opens a new exhibit',
        'https://three.example/story',
        'three',
      ),
    ]);

    expect(result.representatives.map((item) => item.id)).toEqual([
      'lead',
      'different',
    ]);
    expect(result.clusters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          representativeId: 'lead',
          articleIds: ['lead', 'related'],
          feedIds: ['one', 'two'],
        }),
      ]),
    );
  });

  it('normalizes calm briefing output and preserves status and uncertainty', async () => {
    const { normalizeCalmBriefingResponse } = await import('./digest');
    const result = normalizeCalmBriefingResponse({
      headline: 'A measured update',
      summary: 'Two developments are worth a look.',
      takeaways: ['Two reported developments are moving forward.'],
      topSignal: [
        {
          articleId: 'a1',
          reason: '<b>New context</b>',
          status: 'new',
          uncertainty: 'Details are still developing.',
        },
      ],
      worthYourTime: [
        { articleId: 'a2', reason: 'Useful context', status: 'ongoing' },
      ],
      whatChanged: [
        { articleId: 'a3', reason: 'A new release', status: 'new' },
      ],
      uncertainty: ['The supplied sources do not agree on timing.'],
      themes: [
        {
          name: 'Clean Energy',
          summary: 'Related coverage.',
          articleIds: ['a1', 'a2'],
        },
      ],
    });

    expect(result?.topSignal?.[0]).toEqual(
      expect.objectContaining({ articleId: 'a1', status: 'new' }),
    );
    expect(result?.topSignal?.[0]?.uncertainty).toContain(
      'Details are still developing',
    );
    expect(result?.worthYourTime?.[0]?.status).toBe('ongoing');
    expect(result?.uncertainty).toEqual([
      'The supplied sources do not agree on timing.',
    ]);
    expect(result?.topStories).toEqual(result?.topSignal);
  });

  it('builds a deterministic briefing from the full eligible corpus without AI', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-1', 'https://example.com/rss', 'Example Feed', now, now);

    const insert = (id: string, title: string, read: number, hidden: number) =>
      db
        .prepare(
          'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          id,
          'feed-1',
          `https://example.com/${id}`,
          title,
          `${title} summary`,
          hidden,
          read,
          now - 60 * 60 * 1000,
          now - 60 * 60 * 1000,
          70,
          70,
          '["news"]',
          now,
          now,
        );

    insert('read-hidden', 'A read story remains useful', 1, 1);
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-read-hidden-open',
      'read-hidden',
      'hide',
      now - 1_000,
      '{"auto":1,"reason":"hide_on_open"}',
    );
    insert('unread-visible', 'A new story needs a look', 0, 0);

    const result = await getWeeklyDigestArticles({
      now,
      windowDays: 3,
      forceRefresh: true,
    });
    expect(result.windowDays).toBe(3);
    expect(result.inclusionCounts).toEqual(
      expect.objectContaining({
        eligibleArticles: 2,
        read: 1,
        unread: 1,
        hiddenRead: 1,
      }),
    );
    expect(result.allArticles.map((item) => item.id)).toEqual([
      'read-hidden',
      'unread-visible',
    ]);
    expect(result.briefing.topSignal.length).toBeGreaterThan(0);
    expect(result.briefing.whatChanged.length).toBeGreaterThan(0);
    expect(
      result.allArticles.every((item) => item.url.startsWith('https://')),
    ).toBe(true);
  });

  it('scores shared articles at each briefing’s own publication window when hydrating online and offline', async () => {
    const {
      getWeeklyDigestArticles,
      getCachedOfflineDigests,
      projectDigestResponse,
    } = await import('./digest');
    const now = Date.UTC(2001, 0, 10, 12);
    const later = now + 2 * 86_400_000;
    const feedId = insertTestFeed(testDb.db, { now });
    insertTestArticle(testDb.db, {
      id: 'shared-news',
      feedId,
      now,
      heuristicScore: 50,
    });

    const first = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    const second = await getWeeklyDigestArticles({
      now: later,
      windowDays: 14,
      forceRefresh: true,
    });
    const offline = getCachedOfflineDigests(8, { now: later });
    for (const [issue, expected] of [
      [first, 58],
      [second, 53.956],
    ] as const) {
      const restored = projectDigestResponse(
        await getWeeklyDigestArticles({
          now: later,
          windowDays: issue.windowDays,
          signature: issue.signature,
        }),
      );
      expect(restored.allArticles[0]?.rank_score).toBe(expected);
      const cached = offline
        .map((entry) => entry.payload as typeof restored)
        .find((payload) => payload.signature === issue.signature);
      expect(cached?.allArticles[0]?.rank_score).toBe(expected);
    }
  });

  it('assigns distinct eligible coverage to each section and prioritizes unread and saved recommendations', async () => {
    const { getWeeklyDigestArticles } = await import('./digest');
    const now = Date.UTC(2001, 0, 10, 12);
    const day = 86_400_000;
    const feedId = insertTestFeed(testDb.db, { now });
    const seed = (
      id: string,
      ageDays: number,
      score: number,
      read = true,
      saved = false,
      url?: string,
    ) =>
      insertTestArticle(testDb.db, {
        id,
        title: id,
        feedId,
        now,
        publishedAt: now - ageDays * day,
        heuristicScore: score,
        read,
        saved,
        url,
      });
    // At the requested time, the one-day freshness boost makes this copy
    // outrank the older syndicated version. Wall-clock scoring reverses them.
    const sharedUrl = 'https://example.com/syndicated';
    seed('older-copy', 4, 96, true, false, sharedUrl);
    seed('fresh-copy', 1, 91, true, false, sharedUrl);
    for (let i = 0; i < 4; i++) seed(`update-${i}`, 3, 40 - i);
    for (let i = 0; i < 6; i++) seed(`read-${i}`, 4, 90 - i);
    seed('saved', 4, 30, true, true);
    for (let i = 0; i < 3; i++) seed(`unread-${i}`, 4, 20 - i, false);

    const { briefing, topStories } = await getWeeklyDigestArticles({ now });
    expect(topStories[0]?.article.id).toBe('fresh-copy');
    expect(briefing.topSignal.map((story) => story.article.id)).toEqual([
      'read-0',
      'read-1',
      'read-2',
    ]);
    expect(briefing.worthYourTime.map((story) => story.article.id)).toEqual([
      'saved',
      'unread-0',
      'unread-1',
      'unread-2',
      'read-3',
    ]);
    expect(briefing.whatChanged.map((story) => story.article.id)).toEqual([
      'fresh-copy',
      'update-0',
      'update-1',
      'update-2',
      'update-3',
    ]);
    expect(briefing.whatChanged[0]?.relatedArticleIds).toEqual([
      'fresh-copy',
      'older-copy',
    ]);
  });

  it('reuses the sole representative on a small slate and keeps What Changed within three days', async () => {
    const { getWeeklyDigestArticles } = await import('./digest');
    const now = Date.UTC(2001, 0, 10, 12);
    const feedId = insertTestFeed(testDb.db, { now });
    insertTestArticle(testDb.db, { id: 'solo', feedId, now, read: true });
    const { briefing } = await getWeeklyDigestArticles({ now });
    for (const section of [
      briefing.topSignal,
      briefing.worthYourTime,
      briefing.whatChanged,
    ]) {
      expect(section.map((story) => story.article.id)).toEqual(['solo']);
    }
    const older = await getWeeklyDigestArticles({
      now: now + 3 * 86_400_000 + 1,
    });
    expect(older.briefing.whatChanged).toEqual([]);
    expect(older.briefing.worthYourTime[0]?.article.id).toBe('solo');
  });

  it('accepts case-insensitive status, null uncertainty, fenced JSON, and interleaves diverse feeds', async () => {
    const {
      extractDigestJson,
      getWeeklyDigestSelectionPreview,
      normalizeCalmBriefingResponse,
    } = await import('./digest');

    expect(
      extractDigestJson(
        'Preface {ignored}\n```json\n{"headline":"Calm\nBrief","summary":"Ok","themes":[],"takeaways":[],"topSignal":[],"worthYourTime":[],"whatChanged":[],"uncertainty":[]}\n```',
      ),
    ).toMatchObject({ headline: 'Calm\nBrief', summary: 'Ok' });

    const normalized = normalizeCalmBriefingResponse({
      headline: 'Update',
      summary: 'Two updates.',
      takeaways: [],
      topSignal: [
        {
          articleId: 'a1',
          reason: 'Important',
          status: 'New',
          uncertainty: null,
        },
      ],
      worthYourTime: [],
      whatChanged: [],
      uncertainty: [],
      themes: [],
    });
    expect(normalized?.topSignal?.[0]).toEqual({
      articleId: 'a1',
      reason: 'Important',
      status: 'new',
    });

    const now = Date.now();
    const preview = getWeeklyDigestSelectionPreview([
      ...[1, 2, 3].map((i) => ({
        id: `a-${i}`,
        feed_id: 'feed-a',
        url: `https://a.example/${i}`,
        title: `Unique alpha topic ${i}`,
        author: null,
        summary: '',
        image_url: null,
        categories: '[]',
        published_at: now - i,
        fetched_at: now - i,
        read: 0,
        saved: 0,
        hidden: 0,
        thumbs_up: 0,
        thumbs_down: 0,
        heuristic_score: 100 - i,
        combined_score: 100 - i,
        feed_title: 'Feed A',
        feed_url: 'https://a.example/rss',
        feed_open_mode: 'app',
      })),
      {
        id: 'b-1',
        feed_id: 'feed-b',
        url: 'https://b.example/1',
        title: 'Distinct beta topic',
        author: null,
        summary: '',
        image_url: null,
        categories: '[]',
        published_at: now - 10,
        fetched_at: now - 10,
        read: 0,
        saved: 0,
        hidden: 0,
        thumbs_up: 0,
        thumbs_down: 0,
        heuristic_score: 60,
        combined_score: 60,
        feed_title: 'Feed B',
        feed_url: 'https://b.example/rss',
        feed_open_mode: 'app',
      },
    ]);
    expect(preview.slice(0, 2).map((item) => item.id)).toEqual(['a-1', 'b-1']);
  });

  it('skips AI during provider cooldown, honors AbortSignal, and avoids overwriting AI cache with fallback', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    try {
      const db = getDb();
      const now = Date.now();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'digest-cfg',
        'openai',
        'gpt-4o-mini',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      db.prepare(
        'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run('feed-d', 'https://example.com/rss', 'Digest Feed', now, now);
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 80, 80, ?, ?, ?)',
      ).run(
        'd-1',
        'feed-d',
        'https://example.com/d1',
        'Story One',
        'Summary one',
        now - 1000,
        now - 1000,
        '["news"]',
        now,
        now,
      );
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('provider_cooldown_ai_process', ?, ?)",
      ).run(String(now + 60_000), now);

      const result = await getWeeklyDigestArticles({ now, forceRefresh: true });
      expect(result.aiEnabled).toBe(true);
      expect(result.aiGenerated).toBe(false);
      expect(mocks.getProvider).not.toHaveBeenCalled();

      // Stale multi-year cooldowns self-heal to 1 hour and expire using injected now
      const { AI_PROCESS_JOB_TYPE, MAX_RETRY_DELAY_MS, getProviderCooldown } =
        await import('#lib/server/feed/job-queue.ts');
      const { ProviderHttpError } =
        await import('#lib/server/ai/provider-error.ts');
      const aiClientModule = await import('#lib/server/ai/runtime.ts');
      const year2083 = 3_590_751_278_000;
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('provider_cooldown_ai_process', ?, ?)",
      ).run(String(year2083), now);

      // First call at `now` sees clamped active cooldown (now + 1h) and heals DB
      const healedAtNow = await getWeeklyDigestArticles({
        now,
        forceRefresh: true,
      });
      expect(healedAtNow.aiGenerated).toBe(false);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(
        now + MAX_RETRY_DELAY_MS,
      );

      // After 1h + 1ms, digest retries AI; if provider throws oversized retryAt, persisted cooldown is capped at 1h from injected laterNow
      const laterNow = now + MAX_RETRY_DELAY_MS + 1;
      const clientSpy = vi
        .spyOn(aiClientModule, 'getConfiguredAiClient')
        .mockResolvedValueOnce({
          completeChatWithMeta: vi
            .fn()
            .mockRejectedValueOnce(
              new ProviderHttpError('Rate limited', 429, year2083),
            ),
        } as unknown as Awaited<
          ReturnType<typeof aiClientModule.getConfiguredAiClient>
        >);
      try {
        const retriedResult = await getWeeklyDigestArticles({
          now: laterNow,
          forceRefresh: true,
        });
        expect(retriedResult.aiGenerated).toBe(false);
        expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, laterNow)).toBe(
          laterNow + MAX_RETRY_DELAY_MS,
        );
      } finally {
        clientSpy.mockRestore();
      }

      const ac = new AbortController();
      ac.abort();
      await expect(
        getWeeklyDigestArticles({ now, signal: ac.signal }),
      ).rejects.toThrow(/abort/i);

      // Clear cooldown and verify non-abort catalog errors fall back cleanly without throwing
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
      ).run();
      mocks.getProvider.mockRejectedValueOnce(
        new Error('Catalog lookup failed'),
      );
      const fallbackOnCatalogError = await getWeeklyDigestArticles({
        now: now + 10_000,
        forceRefresh: true,
      });
      expect(mocks.getProvider).toHaveBeenCalledWith('openai');
      expect(fallbackOnCatalogError.aiEnabled).toBe(true);
      expect(fallbackOnCatalogError.aiGenerated).toBe(false);
      expect(fallbackOnCatalogError.totalArticles).toBe(1);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now + 10_000)).toBe(
        now + 10_000 + 60_000,
      );

      // Clear cooldown before verifying aborting while getConfiguredAiClient is pending rejects promptly with AbortError
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
      ).run();
      let rejectPendingLookup!: (reason?: unknown) => void;
      mocks.getProvider.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectPendingLookup = reject;
          }),
      );
      const inFlightAbort = new AbortController();
      const pendingDigest = getWeeklyDigestArticles({
        now: now + 20_000,
        forceRefresh: true,
        signal: inFlightAbort.signal,
      });
      inFlightAbort.abort();
      rejectPendingLookup(new Error('Catalog lookup canceled'));
      await expect(pendingDigest).rejects.toThrow(/abort/i);
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('excludes articles from paused feeds in weekly digest', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run(
      'digest-paused-feed',
      'https://paused-digest.example.com/rss',
      'Paused Digest',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO articles (id, feed_id, url, title, summary, published_at, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'digest-paused-article',
      'digest-paused-feed',
      'https://paused-digest.example.com/1',
      'Paused Digest Story',
      'Should not appear.',
      now - 1000,
      now - 1000,
      now,
      now,
    );

    const result = await getWeeklyDigestArticles({ now, forceRefresh: true });
    expect(result.allArticles.map((a) => a.id)).not.toContain(
      'digest-paused-article',
    );
  });

  it('excludes cleared articles and explicitly hidden read articles while keeping hide_on_open read articles, and keeps cache across read/score updates', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { createEmptyDigest } = await import('#lib/digest-types.ts');
    const db = getDb();
    const now = Date.now();

    for (let i = 1; i <= 4; i += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(`feed-${i}`, `https://example.com/rss-${i}`, `Feed ${i}`, now, now);
    }

    const insertArticle = (
      id: string,
      feedId: string,
      title: string,
      read: number,
      hidden: number,
      clearedAt: number | null = null,
    ) => {
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, read, hidden, cleared_at,
            published_at, fetched_at, heuristic_score, combined_score,
            categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 80, 80, '["news"]', ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        title,
        `${title} summary`,
        read,
        hidden,
        clearedAt,
        now - 1000,
        now - 1000,
        now,
        now,
      );
    };

    insertArticle('eligible-1', 'feed-1', 'Eligible story one', 0, 0);
    insertArticle('eligible-2', 'feed-2', 'Eligible story two', 0, 0);
    insertArticle('eligible-3', 'feed-3', 'Eligible story three', 0, 0);
    insertArticle(
      'hide-on-open-read',
      'feed-4',
      'Read story hidden on open',
      1,
      1,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'auto-hide-open',
      'hide-on-open-read',
      'hide',
      now,
      '{"auto":true,"reason":"hide_on_open"}',
    );

    insertArticle(
      'explicit-hide-read',
      'feed-1',
      'Read story manually hidden',
      1,
      1,
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('manual-hide-read', 'explicit-hide-read', 'hide', now, '{}');

    insertArticle('cleared-story', 'feed-2', 'Cleared story', 0, 0, now);

    const first = await getWeeklyDigestArticles({ now, forceRefresh: true });
    expect(first.allArticles.map((a) => a.id)).toEqual(
      expect.arrayContaining([
        'eligible-1',
        'eligible-2',
        'eligible-3',
        'hide-on-open-read',
      ]),
    );
    expect(first.allArticles.map((a) => a.id)).not.toContain(
      'explicit-hide-read',
    );
    expect(first.allArticles.map((a) => a.id)).not.toContain('cleared-story');
    expect(first.activeFeeds).toHaveLength(4);

    // Within-bucket score updates preserving top order keep the digest cache warm, while crossing a 10-point score bucket or read/saved triage invalidates it
    db.prepare(
      'UPDATE articles SET heuristic_score = 81, combined_score = 81 WHERE id = ?',
    ).run('eligible-1');

    const afterMinorScore = await getWeeklyDigestArticles({ now: now + 500 });
    expect(afterMinorScore.cacheHit).toBe(true);

    db.prepare(
      'UPDATE articles SET heuristic_score = 99, combined_score = 99 WHERE id = ?',
    ).run('eligible-1');

    const afterBucketCross = await getWeeklyDigestArticles({ now: now + 750 });
    expect(afterBucketCross.cacheHit).toBe(false);

    db.prepare('UPDATE articles SET read = 1, saved = 1 WHERE id = ?').run(
      'eligible-1',
    );

    const second = await getWeeklyDigestArticles({ now: now + 1000 });
    expect(second.cacheHit).toBe(false);
    expect(second.inclusionCounts.read).toBe(2);
    expect(second.inclusionCounts.saved).toBe(1);

    const empty = createEmptyDigest(now);
    expect(empty.aiEnabled).toBe(false);
    expect(empty.aiGenerated).toBe(false);
    expect(empty.synthesisStatus).toBe('empty');
    expect(empty.inclusionCounts.eligibleArticles).toBe(0);
    expect('clusters' in empty).toBe(false);
  });

  it('batches explicit-hide checks into at most one user_interactions query on warm 30-day requests', async () => {
    const { vi } = await import('vitest');
    const { getDb } = await import('#lib/server/db/index.ts');
    const preferences = await import('#lib/server/preferences.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { GET } = await import('../../routes/api/digest/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-batch',
      'https://example.com/batch.xml',
      'Batch Feed',
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, hidden, thumbs_down, rejected,
          published_at, fetched_at, heuristic_score, combined_score, categories,
          created_at, updated_at)
       VALUES (?, 'feed-batch', ?, ?, ?, ?, ?, ?, ?, ?, ?, 80, 80, '["news"]', ?, ?)`,
    );
    const insertInteraction = db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    );

    const cases: Array<{
      id: string;
      read: number;
      hidden: number;
      thumbsDown?: number;
      rejected?: number;
      interactions?: Array<{
        id: string;
        type: string;
        ts: number;
        meta: string;
      }>;
    }> = [
      { id: 'visible-unread', read: 0, hidden: 0 },
      { id: 'hidden-unread', read: 0, hidden: 1 },
      { id: 'thumbs-down-hidden-read', read: 1, hidden: 1, thumbsDown: 1 },
      { id: 'rejected-hidden-read', read: 1, hidden: 1, rejected: 1 },
      {
        id: 'auto-hide-open',
        read: 1,
        hidden: 1,
        interactions: [
          {
            id: 'i-open',
            type: 'hide',
            ts: now - 500,
            meta: '{"auto":true,"reason":"hide_on_open"}',
          },
        ],
      },
      {
        id: 'manual-hide-active',
        read: 1,
        hidden: 1,
        interactions: [
          { id: 'i-manual', type: 'hide', ts: now - 500, meta: '{}' },
        ],
      },
      {
        id: 'manual-hide-unhidden',
        read: 1,
        hidden: 1,
        interactions: [
          { id: 'i-mh-1', type: 'hide', ts: now - 600, meta: '{}' },
          { id: 'i-mh-2', type: 'unhide', ts: now - 400, meta: '{}' },
        ],
      },
      {
        id: 'manual-hide-restored-same-ts',
        read: 1,
        hidden: 1,
        interactions: [
          { id: 'i-tie-1', type: 'hide', ts: now - 300, meta: '{}' },
          { id: 'i-tie-2', type: 'restore', ts: now - 300, meta: '{}' },
        ],
      },
      {
        id: 'manual-hide-rehidden-same-ts',
        read: 1,
        hidden: 1,
        interactions: [
          { id: 'i-tie-3', type: 'unhide', ts: now - 300, meta: '{}' },
          { id: 'i-tie-4', type: 'hide', ts: now - 300, meta: 'not-json' },
        ],
      },
      {
        id: 'manual-hide-undone',
        read: 1,
        hidden: 1,
        interactions: [
          {
            id: 'i-undone',
            type: 'hide',
            ts: now - 200,
            meta: JSON.stringify({ undone_at: now - 100 }),
          },
        ],
      },
      {
        id: 'preference-model-hide-read',
        read: 1,
        hidden: 1,
        interactions: [
          {
            id: 'i-pref-model',
            type: 'hide',
            ts: now - 450,
            meta: '{"auto":1,"reason":"preference_model"}',
          },
        ],
      },
      {
        id: 'open-hide-then-manual-hide-undone',
        read: 1,
        hidden: 1,
        interactions: [
          {
            id: 'i-open-prev',
            type: 'hide',
            ts: now - 700,
            meta: '{"auto":true,"reason":"hide_on_open"}',
          },
          {
            id: 'i-manual-after-open-undone',
            type: 'hide',
            ts: now - 200,
            meta: JSON.stringify({ undone_at: now - 100 }),
          },
        ],
      },
    ];

    for (let idx = 0; idx < 25; idx += 1) {
      cases.push({
        id: `bulk-open-${idx}`,
        read: 1,
        hidden: 1,
        interactions: [
          {
            id: `i-bulk-${idx}`,
            type: 'hide',
            ts: now - 1000 - idx,
            meta: '{"auto":true,"reason":"hide_on_open"}',
          },
        ],
      });
    }

    for (const item of cases) {
      insertArticle.run(
        item.id,
        `https://example.com/${item.id}`,
        `Distinct story ${item.id.replace(/-/g, ' ')}`,
        `Summary for ${item.id}`,
        item.read,
        item.hidden,
        item.thumbsDown ?? 0,
        item.rejected ?? 0,
        now - 2_000,
        now - 2_000,
        now,
        now,
      );
      for (const interaction of item.interactions ?? []) {
        insertInteraction.run(
          interaction.id,
          item.id,
          interaction.type,
          interaction.ts,
          interaction.meta,
        );
      }
    }

    const history = await import('#lib/server/history.ts');
    const pureHideOnOpenIds = history.getPureHideOnOpenArticleIds(
      cases.map((item) => item.id),
    );
    const expectedEligibleIds = cases
      .filter(
        (item) =>
          !item.thumbsDown &&
          !item.rejected &&
          (!item.hidden ||
            (Boolean(item.read) && pureHideOnOpenIds.has(item.id))),
      )
      .map((item) => item.id)
      .sort();
    expect(expectedEligibleIds).toContain('auto-hide-open');
    expect(expectedEligibleIds).toContain('open-hide-then-manual-hide-undone');
    expect(expectedEligibleIds).not.toContain('preference-model-hide-read');
    expect(expectedEligibleIds).not.toContain('manual-hide-active');

    const explicitHideSpy = vi.spyOn(preferences, 'hasExplicitHide');
    try {
      const cold = await getWeeklyDigestArticles({
        now,
        windowDays: 30,
        forceRefresh: true,
      });
      expect(explicitHideSpy).not.toHaveBeenCalled();
      expect(cold.allArticles.map((a) => a.id).sort()).toEqual(
        expectedEligibleIds,
      );
      expect(cold.inclusionCounts).toEqual(
        expect.objectContaining({
          windowArticles: cases.length,
          eligibleArticles: expectedEligibleIds.length,
          excludedThumbsDown: 1,
          excludedRejected: 1,
          excludedHiddenUnread:
            cases.length - expectedEligibleIds.length - 1 - 1,
        }),
      );

      let interactionQueries = 0;
      const originalPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        if (sql.includes('user_interactions')) {
          interactionQueries += 1;
        }
        return originalPrepare(sql);
      }) as typeof db.prepare);

      try {
        const url = new URL('http://localhost/api/digest?days=30');
        const response = await GET({
          locals: { sessionId: 'sess', userId: 'admin' },
          url,
          request: new Request(url),
        } as never);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.cacheHit).toBe(true);
        expect(explicitHideSpy).not.toHaveBeenCalled();
        expect(interactionQueries).toBeLessThanOrEqual(1);
        expect(
          body.allArticles.map((a: { id: string }) => a.id).sort(),
        ).toEqual(expectedEligibleIds);

        // Verify getCachedDigestNeighbors also batches pure hide_on_open checks and excludes preference_model read hides
        interactionQueries = 0;
        const { getCachedDigestNeighbors } = await import('./digest');
        const neighbors = getCachedDigestNeighbors('auto-hide-open', 30);
        expect(explicitHideSpy).not.toHaveBeenCalled();
        expect(interactionQueries).toBeLessThanOrEqual(1);
        expect(neighbors.previous !== null || neighbors.next !== null).toBe(
          true,
        );
        expect(neighbors.previous).not.toBe('manual-hide-active');
        expect(neighbors.next).not.toBe('manual-hide-active');
        expect(neighbors.previous).not.toBe('preference-model-hide-read');
        expect(neighbors.next).not.toBe('preference-model-hide-read');
        expect(
          getCachedDigestNeighbors('preference-model-hide-read', 30),
        ).toEqual({ previous: null, next: null });
      } finally {
        prepareSpy.mockRestore();
      }
    } finally {
      explicitHideSpy.mockRestore();
    }
  });

  it('projects GET /api/digest articles to 16 compact fields with 300-char summaries and finite rank_score, caps theme articles to 3, omits clusters, and shrinks payload bytes by >75%', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { GET } = await import('../../routes/api/digest/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, open_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-proj',
      'https://feed.example.com/long-rss-feed-endpoint.xml',
      'Projection Feed',
      'app',
      now,
      now,
    );

    const longSummary =
      `${'Detailed investigative paragraph covering climate grid storage policy and regional transmission upgrades. '.repeat(22)}`.trim();
    const categories = JSON.stringify([
      'climate-grid-storage',
      'regional-transmission',
      'energy-policy',
      'infrastructure-planning',
    ]);
    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, author, summary, image_url, categories,
          read, saved, hidden, published_at, fetched_at,
          heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, 'feed-proj', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
    );

    const topicNouns = [
      'summit',
      'ledger',
      'corridor',
      'turbine',
      'battery',
      'reactor',
      'harbor',
      'valley',
      'station',
      'charter',
    ];
    const topicVerbs = [
      'expands',
      'revises',
      'launches',
      'audits',
      'finances',
      'permits',
      'connects',
      'upgrades',
    ];
    for (let i = 0; i < 80; i += 1) {
      const score = 95 - (i % 40);
      const noun = topicNouns[i % topicNouns.length];
      const verb = topicVerbs[Math.floor(i / topicNouns.length)];
      insertArticle.run(
        `proj-${i}`,
        `https://articles.example.com/2026/11/story-${i}`,
        `Climate grid ${noun} ${verb} ${i}`,
        'Staff Reporter With Extended Byline',
        longSummary,
        `https://cdn.example.com/images/high-res-hero-${i}.webp`,
        categories,
        i % 3 === 0 ? 1 : 0,
        i % 7 === 0 ? 1 : 0,
        now - i * 60_000,
        now - i * 60_000,
        score,
        score,
        now,
        now,
      );
    }

    const unprojected = await getWeeklyDigestArticles({
      now,
      windowDays: 30,
      forceRefresh: true,
    });
    expect(
      unprojected.themes.some((theme) => theme.articles.length === 4),
    ).toBe(true);

    const url = new URL('http://localhost/api/digest?days=30');
    const response = await GET({
      locals: { sessionId: 'sess', userId: 'admin' },
      url,
      request: new Request(url),
    } as never);
    expect(response.status).toBe(200);
    const projectedText = await response.text();
    const projected = JSON.parse(projectedText);

    expect('clusters' in projected).toBe(false);
    expect(projected.themes.length).toBeGreaterThan(0);
    for (const theme of projected.themes) {
      expect(theme.articles.length).toBeGreaterThanOrEqual(2);
      expect(theme.articles.length).toBeLessThanOrEqual(3);
      expect(theme.summary).toContain(`${theme.articles.length} articles`);
    }

    const expectedKeys = [
      'author',
      'comments_url',
      'external_url',
      'feed_id',
      'feed_open_mode',
      'feed_title',
      'fetched_at',
      'hidden',
      'id',
      'published_at',
      'rank_score',
      'read',
      'saved',
      'summary',
      'title',
      'url',
    ];
    const embeddedArticles = [
      ...projected.allArticles,
      ...projected.themes.flatMap((t: { articles: unknown[] }) => t.articles),
      ...projected.topStories.map((s: { article: unknown }) => s.article),
      ...projected.missedStories.map((s: { article: unknown }) => s.article),
      ...projected.briefing.topSignal.map(
        (s: { article: unknown }) => s.article,
      ),
      ...projected.briefing.worthYourTime.map(
        (s: { article: unknown }) => s.article,
      ),
      ...projected.briefing.whatChanged.map(
        (s: { article: unknown }) => s.article,
      ),
    ];
    expect(embeddedArticles.length).toBeGreaterThan(80);
    for (const article of embeddedArticles) {
      const typed = article as {
        feed_id: string;
        rank_score: number;
        summary: string;
      };
      expect(Object.keys(article as object).sort()).toEqual(expectedKeys);
      expect(typed.feed_id).toBe('feed-proj');
      expect(typeof typed.rank_score).toBe('number');
      expect(Number.isFinite(typed.rank_score)).toBe(true);
      expect(typeof typed.summary).toBe('string');
      expect(typed.summary.length).toBeGreaterThan(0);
      expect(typed.summary.length).toBeLessThanOrEqual(300);
      expect('content' in (article as object)).toBe(false);
    }

    const unprojectedBytes = Buffer.byteLength(JSON.stringify(unprojected));
    const projectedBytes = Buffer.byteLength(projectedText);
    expect(projectedBytes).toBeLessThan(unprojectedBytes * 0.25);
  });

  it('includes feedId in activeFeeds for untitled and duplicate-titled feeds and merges duplicate themes case-insensitively', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles, normalizeCalmBriefingResponse } =
      await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-untitled-b', 'https://example.com/u-b.xml', '', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-untitled-a', 'https://example.com/u-a.xml', '   ', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-dup-2', 'https://example.com/d-2.xml', 'Daily Tech', now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-dup-1', 'https://example.com/d-1.xml', 'Daily Tech', now, now);

    const insertArticle = (id: string, feedId: string, title: string) => {
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 80, 80, '["tech"]', ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        title,
        `${title} summary`,
        now - 1_000,
        now - 1_000,
        now,
        now,
      );
    };

    insertArticle('art-u-b', 'feed-untitled-b', 'Untitled B report');
    insertArticle('art-u-a', 'feed-untitled-a', 'Untitled A report');
    insertArticle('art-d-2', 'feed-dup-2', 'Duplicate Two report');
    insertArticle('art-d-1', 'feed-dup-1', 'Duplicate One report');

    const normalized = normalizeCalmBriefingResponse(
      {
        headline: 'Theme merge test',
        summary: 'Grounded summary.',
        takeaways: [],
        topSignal: [{ articleId: 'art-d-1', reason: 'Lead story.' }],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
        themes: [
          {
            name: 'Policy Update',
            summary: '',
            articleIds: ['art-d-1', 'art-u-a'],
          },
          {
            name: '  policy   UPDATE ',
            summary: 'Combined policy summary.',
            articleIds: ['art-u-a', 'art-d-2'],
          },
        ],
      },
      new Set(['art-u-b', 'art-u-a', 'art-d-2', 'art-d-1']),
    );
    expect(normalized?.themes).toEqual([
      {
        name: 'Policy Update',
        summary: 'Combined policy summary.',
        articleIds: ['art-d-1', 'art-u-a', 'art-d-2'],
      },
    ]);

    const initial = await getWeeklyDigestArticles({ now, forceRefresh: true });
    expect(initial.activeFeeds).toEqual([
      { feedId: 'feed-dup-1', title: 'Daily Tech', count: 1 },
      { feedId: 'feed-dup-2', title: 'Daily Tech', count: 1 },
      { feedId: 'feed-untitled-a', title: 'Unknown Feed', count: 1 },
      { feedId: 'feed-untitled-b', title: 'Unknown Feed', count: 1 },
    ]);

    // Also verify resolveThemes merges legacy duplicate theme names stored in weekly_digest_cache
    const cacheRow = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
      )
      .get() as { value: string };
    const cached = JSON.parse(cacheRow.value);
    cached.raw.themes = [
      {
        name: 'Cloud Infrastructure',
        summary: 'First summary.',
        articleIds: ['art-d-1'],
      },
      {
        name: 'cloud infrastructure',
        summary: 'Duplicate summary.',
        articleIds: ['art-d-1', 'art-u-b'],
      },
    ];
    db.prepare(
      "UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'weekly_digest_cache'",
    ).run(JSON.stringify(cached), now);

    const fromCache = await getWeeklyDigestArticles(now);
    expect(fromCache.cacheHit).toBe(true);
    expect(fromCache.themes).toHaveLength(1);
    expect(fromCache.themes[0]?.name).toBe('Cloud Infrastructure');
    expect(fromCache.themes[0]?.articles.map((a) => a.id)).toEqual([
      'art-d-1',
      'art-u-b',
    ]);
  });

  it('generates deterministic signatures and deduplicates unsigned or duplicate history rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    const legacyHistory = [
      {
        generatedAt: now - 50_000,
        windowDays: 7,
        headline: 'Unsigned Legacy Briefing',
        totalArticles: 4,
        deduplicatedArticles: 3,
      },
      {
        generatedAt: now - 50_000,
        windowDays: 7,
        headline: 'Unsigned Legacy Briefing',
        totalArticles: 4,
        deduplicatedArticles: 3,
        signature: '   ',
      },
      {
        generatedAt: now - 40_000,
        windowDays: 14,
        headline: 'Second Unsigned Briefing',
        totalArticles: 8,
        deduplicatedArticles: 6,
      },
      {
        generatedAt: now - 30_000,
        windowDays: 7,
        headline: 'A calm look at your reading',
        totalArticles: 5,
        deduplicatedArticles: 5,
        signature: 'shared-sig',
        source: 'fallback',
      },
      {
        generatedAt: now - 35_000,
        windowDays: 7,
        headline: 'AI Synthesized Headline',
        totalArticles: 5,
        deduplicatedArticles: 5,
        signature: 'shared-sig',
        source: 'ai',
      },
    ];

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('calm_daily_briefing_history', ?, ?)",
    ).run(JSON.stringify(legacyHistory), now);

    const first = await getWeeklyDigestArticles({ now });
    const second = await getWeeklyDigestArticles({ now: now + 100 });

    const legacyEntries = first.history.filter((entry) =>
      entry.signature.startsWith('legacy-'),
    );
    expect(legacyEntries).toHaveLength(2);
    expect(new Set(first.history.map((e) => e.signature)).size).toBe(
      first.history.length,
    );
    expect(first.history.every((e) => e.signature.trim().length > 0)).toBe(
      true,
    );
    expect(
      first.history.find((e) => e.signature === 'shared-sig')?.headline,
    ).toBe('AI Synthesized Headline');
    expect(
      second.history
        .filter((entry) => entry.signature.startsWith('legacy-'))
        .map((e) => e.signature),
    ).toEqual(legacyEntries.map((e) => e.signature));
  });

  it('keeps the AI headline in calm_daily_briefing_history and retains cached AI briefing across 8 simulated 503 refreshes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { GET } = await import('../../routes/api/digest/+server');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const completeChatWithMetaMock = vi.fn();
    const aiSpy = vi
      .spyOn(runtimeModule, 'getConfiguredAiClient')
      .mockImplementation(
        async () =>
          ({
            completeChatWithMeta: completeChatWithMetaMock,
          }) as unknown as Awaited<
            ReturnType<typeof runtimeModule.getConfiguredAiClient>
          >,
      );

    try {
      const db = getDb();
      const now = Date.now();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-503-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'digest-503-cfg',
        'openai',
        'gpt-4o-mini',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('feed-503', 'https://example.com/503.xml', 'Signal Feed', now, now);
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 90, 90, '["ai"]', ?, ?)`,
      ).run(
        'art-503-1',
        'feed-503',
        'https://example.com/art-503-1',
        'Major AI reliability report',
        'Detailed resilience findings.',
        now - 2_000,
        now - 2_000,
        now,
        now,
      );

      completeChatWithMetaMock.mockResolvedValueOnce({
        text: JSON.stringify({
          headline: 'Grounded Weekly Signal',
          summary: 'One key resilience development this week.',
          takeaways: ['Resilience safeguards held steady.'],
          topSignal: [
            {
              articleId: 'art-503-1',
              reason: 'Primary report on resilience.',
              status: 'new',
            },
          ],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
          themes: [
            {
              name: 'System Resilience',
              summary: 'Coverage on reliability.',
              articleIds: ['art-503-1'],
            },
          ],
        }),
        finishReason: 'stop',
      });

      const initialRes = await GET({
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/api/digest?refresh=1'),
        request: new Request('http://localhost/api/digest?refresh=1'),
      } as never);
      expect(initialRes.status).toBe(200);
      const initialBody = await initialRes.json();
      expect(initialBody.aiGenerated).toBe(true);
      expect(initialBody.headline).toBe('Grounded Weekly Signal');

      completeChatWithMetaMock.mockRejectedValue(
        new ProviderHttpError('Service Unavailable', 503),
      );

      for (let attempt = 0; attempt < 8; attempt += 1) {
        const refreshRes = await GET({
          locals: { sessionId: 'sess' },
          url: new URL('http://localhost/api/digest?refresh=1'),
          request: new Request('http://localhost/api/digest?refresh=1'),
        } as never);
        expect(refreshRes.status).toBe(200);
        const refreshBody = await refreshRes.json();
        expect(refreshBody.aiEnabled).toBe(true);
        expect(refreshBody.aiGenerated).toBe(false);
        expect(refreshBody.history[0]?.headline).toBe('Grounded Weekly Signal');
      }

      const historyRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'calm_daily_briefing_history'",
        )
        .get() as { value: string };
      const persistedHistory = JSON.parse(historyRow.value);
      expect(persistedHistory).toHaveLength(1);
      expect(persistedHistory[0]).toMatchObject({
        headline: 'Grounded Weekly Signal',
        source: 'ai',
      });

      const cacheRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
        )
        .get() as { value: string };
      const persistedCache = JSON.parse(cacheRow.value);
      expect(persistedCache.source).toBe('ai');
      expect(persistedCache.raw.headline).toBe('Grounded Weekly Signal');

      const cachedRes = await GET({
        locals: { sessionId: 'sess' },
        url: new URL('http://localhost/api/digest'),
        request: new Request('http://localhost/api/digest'),
      } as never);
      const cachedBody = await cachedRes.json();
      expect(cachedBody.cacheHit).toBe(true);
      expect(cachedBody.aiGenerated).toBe(true);
      expect(cachedBody.headline).toBe('Grounded Weekly Signal');
    } finally {
      aiSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('renders AI digest with inner triple backticks and <think> draft fences, sets cooldown on HTTP 200 429, and avoids cooldown on refusal', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { extractDigestJson, getWeeklyDigestArticles } =
      await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    mocks.getProvider.mockImplementation(async (id: string) =>
      id === 'openrouter'
        ? ({
            id: 'openrouter',
            name: 'OpenRouter',
            baseUrl: 'https://openrouter.ai/api/v1',
            requiredEnvVars: ['OPENROUTER_API_KEY'],
            models: [{ id: 'qwen/qwen3-32b', temperature: true }],
          } as never)
        : undefined,
    );

    try {
      const complexDigestPayload = [
        '<think>',
        'Drafting {scratch} and an early fence:',
        '```json',
        '{"headline":"Draft to discard","summary":"Ignore"}',
        '```',
        '</think>',
        'Here is the {briefing} payload:',
        '```json',
        JSON.stringify({
          headline: 'Technical Briefing',
          summary:
            'Key snippet:\n```ts\nfunction check() { return { ok: true }; }\n```\nReviewed across sources.',
          takeaways: [
            'Use ```bash\nnpm test\n``` to verify balanced `{}` extraction.',
          ],
          themes: [
            {
              name: 'Compiler Updates',
              summary: 'Type checking improvements.',
              articleIds: ['tech-1'],
            },
          ],
          topSignal: [
            {
              articleId: 'tech-1',
              reason: 'Includes ```ts\nconst n = 1;\n``` example.',
              status: 'new',
            },
          ],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
        }),
        '```',
      ].join('\n');

      expect(extractDigestJson(complexDigestPayload)).toMatchObject({
        headline: 'Technical Briefing',
      });

      const db = getDb();
      const now = Date.now();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-secret-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'digest-or-cfg',
        'openrouter',
        'qwen/qwen3-32b',
        'https://1.1.1.1/v1',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      db.prepare(
        'INSERT OR REPLACE INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run('feed-tech', 'https://example.com/tech.xml', 'Tech Feed', now, now);
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 90, 90, ?, ?, ?)',
      ).run(
        'tech-1',
        'feed-tech',
        'https://example.com/tech-1',
        'TypeScript Parser Release',
        'Details on balanced scanning and code fences.',
        now - 1000,
        now - 1000,
        '["typescript"]',
        now,
        now,
      );

      const chatResponseQueue: Array<Record<string, unknown>> = [
        {
          choices: [
            {
              finish_reason: 'stop',
              message: { content: complexDigestPayload },
            },
          ],
        },
        {
          choices: [
            {
              finish_reason: 'stop',
              message: { content: null, refusal: 'Refused single digest' },
            },
          ],
        },
        {
          error: {
            code: 429,
            message: 'Rate limit exceeded for digest-secret-key',
          },
        },
      ];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('models.dev')) {
            return Response.json({
              openrouter: {
                name: 'OpenRouter',
                npm: '@openrouter/ai-sdk-provider',
                api: 'https://openrouter.ai/api/v1',
                env: ['OPENROUTER_API_KEY'],
                models: {
                  'qwen/qwen3-32b': {
                    name: 'Qwen3 32B',
                    reasoning: true,
                    limit: { context: 32768 },
                    modalities: { input: ['text'], output: ['text'] },
                  },
                },
              },
            });
          }
          const nextPayload = chatResponseQueue.shift() ?? {};
          return Response.json(nextPayload);
        }),
      );

      const aiResult = await getWeeklyDigestArticles({
        now,
        forceRefresh: true,
      });
      expect(aiResult.aiGenerated).toBe(true);
      expect(aiResult.headline).toBe('Technical Briefing');
      expect(aiResult.summary).toContain('```ts');

      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%'",
      ).run();
      const refusalResult = await getWeeklyDigestArticles({
        now: now + 2_000,
        forceRefresh: true,
      });
      expect(refusalResult.aiGenerated).toBe(false);
      const cooldownAfterRefusal = db
        .prepare(
          "SELECT CAST(value AS INTEGER) AS due FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        )
        .get() as { due: number } | undefined;
      expect(cooldownAfterRefusal?.due ?? 0).toBe(0);

      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%'",
      ).run();
      const rateLimitFallback = await getWeeklyDigestArticles({
        now: now + 5_000,
        forceRefresh: true,
      });
      expect(rateLimitFallback.aiGenerated).toBe(false);
      const cooldownAfter429 = db
        .prepare(
          "SELECT CAST(value AS INTEGER) AS due FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        )
        .get() as { due: number } | undefined;
      expect(cooldownAfter429?.due ?? 0).toBeGreaterThanOrEqual(
        now + 5_000 + 60_000,
      );
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('reconstructs offline digests from weekly_digest_cache without invoking the AI client', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { getCachedOfflineDigests, getWeeklyDigestArticles } =
      await import('./digest');
    const db = getDb();
    const now = Date.now();

    try {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-restore',
        'https://example.com/restore.xml',
        'Restore Feed',
        now,
        now,
      );
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 85, 85, '["restore"]', ?, ?)`,
      ).run(
        'art-restore-7',
        'feed-restore',
        'https://example.com/restore-7',
        'Seven day story',
        'Summary 7',
        now - 2 * 24 * 60 * 60 * 1000,
        now - 2 * 24 * 60 * 60 * 1000,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 75, 75, '["restore"]', ?, ?)`,
      ).run(
        'art-restore-14',
        'feed-restore',
        'https://example.com/restore-14',
        'Fourteen day story',
        'Summary 14',
        now - 10 * 24 * 60 * 60 * 1000,
        now - 10 * 24 * 60 * 60 * 1000,
        now,
        now,
      );

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);
      await getWeeklyDigestArticles({ now, windowDays: 7 });
      await getWeeklyDigestArticles({ now: now + 1_000, windowDays: 14 });

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now);
      aiSpy.mockClear();

      const digests = getCachedOfflineDigests(8);
      expect(aiSpy).not.toHaveBeenCalled();
      expect(digests.map((d) => d.id)).toEqual(['briefing-14', 'briefing-7']);
      expect(
        (
          digests.find((d) => d.id === 'briefing-14')?.payload as {
            totalArticles: number;
          }
        ).totalArticles,
      ).toBe(2);
      expect(
        (
          digests.find((d) => d.id === 'briefing-7')?.payload as {
            totalArticles: number;
          }
        ).totalArticles,
      ).toBe(1);
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('reuses AI cache across tail articles, duplicates, fetched_at, and read/save/score updates while rehydrating live stats, and invalidates on prompted content or model config changes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const clientModule = await import('#lib/server/ai/client.ts');
    const modelsDevModule = await import('#lib/server/ai/models-dev.ts');
    const networkModule = await import('#lib/server/network.ts');
    const { POST: postAiConfig } =
      await import('../../routes/api/ai/config/+server');
    const { getWeeklyDigestArticles } = await import('./digest');

    const db = getDb();
    // Anchor around noon UTC so +10 minutes stays on the same formatted date label.
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const creds = encrypt(JSON.stringify({ apiKey: 'initial-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-1',
      'openai',
      'gpt-4o-mini',
      creds.encrypted,
      creds.nonce,
      null,
      now,
      now,
    );

    for (let f = 1; f <= 25; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        `feed-${f}`,
        `https://example.com/f-${f}.xml`,
        `Feed ${f}`,
        now,
        now,
      );
    }

    // Seed 60 distinct top-ranked stories so the prompt sample is at its 60-article cap.
    const wA = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
    const wB = [
      'glacier',
      'harbor',
      'island',
      'jungle',
      'canyon',
      'meadow',
      'summit',
      'valley',
      'desert',
      'tundra',
    ];
    const wC = [
      'lantern',
      'compass',
      'telescope',
      'chronicle',
      'blueprint',
      'catalyst',
      'horizon',
      'keystone',
      'monolith',
      'spectrum',
      'vanguard',
      'waypoint',
    ];
    for (let i = 0; i < 60; i += 1) {
      const idx = i + 1;
      const feedIndex = (i % 20) + 1;
      const publishedAt = now - idx * 60_000;
      const title = `${wA[Math.floor(i / 10)]} ${wB[i % 10]} ${wC[i % 12]} ${idx}`;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, read, saved, hidden,
            published_at, fetched_at, heuristic_score, combined_score,
            categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, '["tech"]', ?, ?)`,
      ).run(
        `top-${String(idx).padStart(2, '0')}`,
        `feed-${feedIndex}`,
        `https://example.com/top-${idx}`,
        title,
        `Summary for story ${idx}.`,
        publishedAt,
        publishedAt,
        90 - idx * 0.5,
        90 - idx * 0.5,
        now,
        now,
      );
    }

    const completeChat = vi.fn(async () => ({
      text: JSON.stringify({
        headline: 'Synthesized Briefing',
        summary: 'Calm synthesis of the prompted sixty stories.',
        takeaways: ['Key development one.', 'Key development two.'],
        topSignal: [
          {
            articleId: 'top-01',
            reason: 'Lead story across feeds.',
            status: 'new',
          },
        ],
        worthYourTime: [
          {
            articleId: 'top-02',
            reason: 'Detailed analysis.',
            status: 'ongoing',
          },
        ],
        whatChanged: [
          {
            articleId: 'top-03',
            reason: 'Fresh release.',
            status: 'new',
          },
        ],
        uncertainty: [],
        themes: [
          {
            name: 'System Design',
            summary: 'Two architectural notes.',
            articleIds: ['top-01', 'top-02'],
          },
        ],
      }),
      finishReason: 'stop',
    }));
    const clientSpy = vi
      .spyOn(clientModule, 'createAiClient')
      .mockReturnValue({ completeChatWithMeta: completeChat } as never);
    const providerSpy = vi
      .spyOn(modelsDevModule, 'getProvider')
      .mockImplementation(async (id: string) =>
        id === 'openai' || id === 'anthropic'
          ? ({
              id,
              name: id,
              baseUrl: `https://api.${id}.example/v1`,
              requiredEnvVars: ['OPENAI_API_KEY'],
              models: [
                { id: 'gpt-4o-mini', name: 'GPT-4o mini' },
                { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini' },
              ],
            } as never)
          : undefined,
      );
    const netSpy = vi
      .spyOn(networkModule, 'assertPublicNetworkUrl')
      .mockImplementation(async (input: string | URL) => new URL(input));

    try {
      const initial = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(initial.cacheHit).toBe(false);
      expect(initial.aiGenerated).toBe(true);
      expect(initial.synthesisStatus).toBe('ai');
      expect(initial.totalArticles).toBe(60);
      expect(completeChat).toHaveBeenCalledTimes(1);

      // 1. Add low-ranked unclustered tail article (outside top 60), update fetched_at on top-02,
      //    update score without changing selection on top-03, and triage tail-61 -> cache stays warm!
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, read, saved, hidden,
            published_at, fetched_at, heuristic_score, combined_score,
            categories, created_at, updated_at)
         VALUES (?, 'feed-22', 'https://example.com/tail-61',
                 'Low ranked peripheral tail item', 'Tail summary', 1, 1, 0,
                 ?, ?, 5, 5, '["misc"]', ?, ?)`,
      ).run('tail-61', now - 8 * 3600_000, now, now, now);
      db.prepare('UPDATE articles SET fetched_at = ? WHERE id = ?').run(
        now + 30_000,
        'top-02',
      );
      db.prepare(
        'UPDATE articles SET heuristic_score = 88, combined_score = 88 WHERE id = ?',
      ).run('top-03');

      const afterPoll = await getWeeklyDigestArticles({
        now: now + 60_000,
        windowDays: 7,
      });
      expect(afterPoll.cacheHit).toBe(true);
      expect(afterPoll.aiGenerated).toBe(true);
      expect(afterPoll.synthesisStatus).toBe('ai');
      expect(completeChat).toHaveBeenCalledTimes(1);
      // Live rehydration checks
      expect(afterPoll.totalArticles).toBe(61);
      expect(afterPoll.allArticles).toHaveLength(61);
      expect(afterPoll.inclusionCounts).toEqual(
        expect.objectContaining({
          eligibleArticles: 61,
          read: 1,
          saved: 1,
          duplicateArticles: 0,
          deduplicatedArticles: 61,
        }),
      );
      expect(
        afterPoll.activeFeeds.some((feed) => feed.title === 'Feed 22'),
      ).toBe(true);

      // 2. Rotate API key via POST /api/ai/config on the same provider, model, and base URL -> cache stays valid!
      const rotateRes = await postAiConfig({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            config: { OPENAI_API_KEY: 'rotated-secret-key-2' },
          }),
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      expect(rotateRes.status).toBe(200);

      const afterKeyRotation = await getWeeklyDigestArticles({
        now: now + 120_000,
        windowDays: 7,
      });
      expect(afterKeyRotation.cacheHit).toBe(true);
      expect(afterKeyRotation.aiGenerated).toBe(true);
      expect(afterKeyRotation.synthesisStatus).toBe('ai');
      expect(completeChat).toHaveBeenCalledTimes(1);

      // 3. Ready AI summary > 180 chars replaces stub RSS summary, and editing past character 180 preserves cacheHit: true!
      const longAiPrefix =
        `${'Grounded technical analysis of regional transmission capacity and interconnection queues across the western grid, detailing transformer lead times and tariff reforms for storage operators. '}`.slice(
          0,
          185,
        );
      db.prepare('UPDATE articles SET summary = ? WHERE id = ?').run(
        '<p>Comments</p>',
        'top-01',
      );
      db.prepare(
        `INSERT INTO article_ai_metadata
           (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('ai-top-01', 'top-01', ?, 'ready', ?, ?)`,
      ).run(`${longAiPrefix}Initial tail segment alpha.`, now, now);

      const afterReadyLongAi = await getWeeklyDigestArticles({
        now: now + 140_000,
        windowDays: 7,
      });
      expect(afterReadyLongAi.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(2);

      db.prepare(
        "UPDATE article_ai_metadata SET summary = ? WHERE article_id = 'top-01'",
      ).run(
        `${longAiPrefix}Revised unprompted tail segment beta past 180 characters.`,
      );
      const afterTailSummaryEdit = await getWeeklyDigestArticles({
        now: now + 150_000,
        windowDays: 7,
      });
      expect(afterTailSummaryEdit.cacheHit).toBe(true);
      expect(completeChat).toHaveBeenCalledTimes(2);

      // 4. Toggling read or saved on a prompted story invalidates weekly_digest_cache.
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run('top-03');
      const afterPromptedRead = await getWeeklyDigestArticles({
        now: now + 160_000,
        windowDays: 7,
      });
      expect(afterPromptedRead.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(3);

      db.prepare('UPDATE articles SET saved = 1 WHERE id = ?').run('top-03');
      const afterPromptedSaved = await getWeeklyDigestArticles({
        now: now + 165_000,
        windowDays: 7,
      });
      expect(afterPromptedSaved.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(4);

      // 5. Folding a corroborating sibling into a prompted story's cluster invalidates cache AND expands promptedArticleIds!
      completeChat.mockImplementationOnce(async () => ({
        text: JSON.stringify({
          headline: 'Corroborated Briefing',
          summary: 'Includes sibling coverage from second feed.',
          takeaways: ['Two feeds corroborated the lead story.'],
          topSignal: [
            {
              articleId: 'dup-01',
              reason: 'Corroborating sibling ID printed in Related IDs.',
              status: 'ongoing',
            },
          ],
          worthYourTime: [
            {
              articleId: 'top-02',
              reason: 'Detailed analysis.',
              status: 'ongoing',
            },
          ],
          whatChanged: [
            {
              articleId: 'tail-61',
              reason: 'Unprompted tail ID must still be filtered out.',
              status: 'new',
            },
          ],
          uncertainty: [],
          themes: [
            {
              name: 'Cross Feed',
              summary: 'Cluster sibling accepted in theme.',
              articleIds: ['dup-01', 'top-02'],
            },
          ],
        }),
        finishReason: 'stop',
      }));
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, read, saved, hidden,
            published_at, fetched_at, heuristic_score, combined_score,
            categories, created_at, updated_at)
         VALUES (?, 'feed-21', 'https://example.com/top-1?utm_source=syndicated',
                 'Syndicated copy of top 1', 'Duplicate summary', 0, 0, 0,
                 ?, ?, 15, 15, '["tech"]', ?, ?)`,
      ).run('dup-01', now - 2 * 3600_000, now, now, now);

      const afterClusterFold = await getWeeklyDigestArticles({
        now: now + 170_000,
        windowDays: 7,
      });
      expect(afterClusterFold.cacheHit).toBe(false);
      expect(afterClusterFold.aiGenerated).toBe(true);
      expect(afterClusterFold.synthesisStatus).toBe('ai');
      expect(completeChat).toHaveBeenCalledTimes(5);
      expect(
        afterClusterFold.activeFeeds.some((feed) => feed.title === 'Feed 21'),
      ).toBe(true);
      expect(
        afterClusterFold.clusters.find(
          (cluster) => cluster.representativeId === 'top-01',
        )?.articleIds,
      ).toEqual(['top-01', 'dup-01']);
      expect(afterClusterFold.briefing.topSignal[0]?.article.id).toBe('dup-01');
      expect(afterClusterFold.briefing.topSignal[0]?.relatedArticleIds).toEqual(
        ['top-01', 'dup-01'],
      );
      expect(
        afterClusterFold.briefing.whatChanged.some(
          (story) => story.article.id === 'tail-61',
        ),
      ).toBe(false);
      expect(
        afterClusterFold.themes[0]?.articles.map((item) => item.id),
      ).toEqual(['dup-01', 'top-02']);

      // 6. Modifying title or first 180 chars of summary on a prompted story invalidates the cache.
      db.prepare('UPDATE articles SET title = ? WHERE id = ?').run(
        'Revised headline for top story 1',
        'top-01',
      );
      const afterTitleEdit = await getWeeklyDigestArticles({
        now: now + 180_000,
        windowDays: 7,
      });
      expect(afterTitleEdit.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(6);

      db.prepare('UPDATE articles SET summary = ? WHERE id = ?').run(
        'Updated factual summary for story 2.',
        'top-02',
      );
      const afterSummaryEdit = await getWeeklyDigestArticles({
        now: now + 240_000,
        windowDays: 7,
      });
      expect(afterSummaryEdit.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(7);

      // 7. Changing model_id, custom_base_url, provider_id, or ai_enabled invalidates the cache.
      await postAiConfig({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'openai',
            modelId: 'gpt-4.1-mini',
            config: { OPENAI_API_KEY: 'rotated-secret-key-2' },
          }),
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      const afterModelChange = await getWeeklyDigestArticles({
        now: now + 300_000,
        windowDays: 7,
      });
      expect(afterModelChange.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(8);

      await postAiConfig({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'openai',
            modelId: 'gpt-4.1-mini',
            customBaseUrl: 'https://gateway.example.com/v1',
            config: { OPENAI_API_KEY: 'rotated-secret-key-2' },
          }),
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      const afterBaseUrlChange = await getWeeklyDigestArticles({
        now: now + 360_000,
        windowDays: 7,
      });
      expect(afterBaseUrlChange.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(9);

      db.prepare(
        'UPDATE provider_configs SET provider_id = ? WHERE enabled = 1',
      ).run('anthropic');
      const afterProviderChange = await getWeeklyDigestArticles({
        now: now + 420_000,
        windowDays: 7,
      });
      expect(afterProviderChange.cacheHit).toBe(false);
      expect(completeChat).toHaveBeenCalledTimes(10);

      await postAiConfig({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      const afterDisableAi = await getWeeklyDigestArticles({
        now: now + 480_000,
        windowDays: 7,
      });
      expect(afterDisableAi.cacheHit).toBe(false);
      expect(afterDisableAi.aiEnabled).toBe(false);
      expect(afterDisableAi.aiGenerated).toBe(false);
      expect(afterDisableAi.synthesisStatus).toBe('heuristic');
      expect(completeChat).toHaveBeenCalledTimes(10);
    } finally {
      clientSpy.mockRestore();
      providerSpy.mockRestore();
      netSpy.mockRestore();
    }
  });

  it('skips credential decryption, getConfiguredAiClient, and 5-minute retry expiry on 0-article windows with AI enabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const cryptoModule = await import('#lib/server/ai/crypto.ts');
    const credentialsModule = await import('#lib/server/ai/credentials.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const { getWeeklyDigestArticles } = await import('./digest');

    const db = getDb();
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const creds = cryptoModule.encrypt(JSON.stringify({ apiKey: 'quiet-key' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'quiet-cfg',
      'openai',
      'gpt-4o-mini',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);

    const decryptSpy = vi.spyOn(cryptoModule, 'decrypt');
    const hasCredsSpy = vi.spyOn(credentialsModule, 'hasProviderCredentials');
    const clientSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');

    try {
      const first = await getWeeklyDigestArticles({ now, windowDays: 1 });
      expect(first.totalArticles).toBe(0);
      expect(first.cacheHit).toBe(false);
      expect(first.aiEnabled).toBe(true);
      expect(first.aiGenerated).toBe(false);
      expect(first.synthesisStatus).toBe('empty');
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(hasCredsSpy).not.toHaveBeenCalled();
      expect(clientSpy).not.toHaveBeenCalled();

      // Advance 10 minutes (> FALLBACK_CACHE_RETRY_MS = 5 min): empty cache must NOT expire or retry AI.
      const tenMinutesLater = await getWeeklyDigestArticles({
        now: now + 10 * 60 * 1000,
        windowDays: 1,
      });
      expect(tenMinutesLater.cacheHit).toBe(true);
      expect(tenMinutesLater.aiEnabled).toBe(true);
      expect(tenMinutesLater.aiGenerated).toBe(false);
      expect(tenMinutesLater.synthesisStatus).toBe('empty');
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(hasCredsSpy).not.toHaveBeenCalled();
      expect(clientSpy).not.toHaveBeenCalled();

      // Explicit refresh on 0-article window also skips decryption and AI client initialization.
      const refreshed = await getWeeklyDigestArticles({
        now: now + 12 * 60 * 1000,
        windowDays: 1,
        forceRefresh: true,
      });
      expect(refreshed.cacheHit).toBe(false);
      expect(refreshed.aiEnabled).toBe(true);
      expect(refreshed.aiGenerated).toBe(false);
      expect(refreshed.synthesisStatus).toBe('empty');
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(hasCredsSpy).not.toHaveBeenCalled();
      expect(clientSpy).not.toHaveBeenCalled();
    } finally {
      decryptSpy.mockRestore();
      hasCredsSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it('reuses cached AI briefing across default settings, explicit enable, AI pause, and resume, and separates active flights on mid-request API key rotation', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    mocks.getProvider.mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [{ id: 'gpt-4o-mini', temperature: true }],
    });

    const pendingFlights: Array<{
      authHeader: string | null;
      resolve: (res: Response) => void;
    }> = [];
    let interceptFlights = false;

    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (interceptFlights) {
        const headers = new Headers(init?.headers);
        return new Promise<Response>((resolve) => {
          pendingFlights.push({
            authHeader: headers.get('Authorization'),
            resolve,
          });
        });
      }
      return Promise.resolve(
        Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Paid AI synthesis headline',
                  summary: 'Synthesized from two stories.',
                  takeaways: ['Grid storage investments accelerated.'],
                  topSignal: [
                    {
                      articleId: 'pause-1',
                      reason: 'Grid battery capacity doubled.',
                      status: 'new',
                    },
                  ],
                  worthYourTime: [
                    {
                      articleId: 'pause-2',
                      reason: 'Transmission permitting update.',
                      status: 'ongoing',
                    },
                  ],
                  whatChanged: [
                    {
                      articleId: 'pause-1',
                      reason: 'New interconnection rule.',
                      status: 'new',
                    },
                  ],
                  uncertainty: [],
                  themes: [
                    {
                      name: 'Grid Storage',
                      summary: '2 articles cover storage rollouts.',
                      articleIds: ['pause-1', 'pause-2'],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const db = getDb();
      const now = Date.now();
      const creds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'digest-key-v1' }),
      );
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'pause-cfg',
        'openai',
        'gpt-4o-mini',
        'https://1.1.1.1/v1',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-pause',
        'https://example.com/pause.xml',
        'Pause Feed',
        now,
        now,
      );
      for (const [id, title] of [
        ['pause-1', 'Battery storage rollout expands'],
        ['pause-2', 'Regional transmission rules updated'],
      ] as const) {
        db.prepare(
          'INSERT INTO articles (id, feed_id, url, title, summary, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 85, 85, ?, ?, ?)',
        ).run(
          id,
          'feed-pause',
          `https://example.com/${id}`,
          title,
          `${title} summary`,
          now - 5_000,
          now - 5_000,
          '["energy"]',
          now,
          now,
        );
      }

      const initial = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(initial.aiEnabled).toBe(true);
      expect(initial.aiGenerated).toBe(true);
      expect(initial.cacheHit).toBe(false);
      expect(initial.headline).toBe('Paid AI synthesis headline');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 300);
      const duringPause = await getWeeklyDigestArticles({
        now: now + 400,
        windowDays: 7,
      });
      expect(duringPause.aiEnabled).toBe(false);
      expect(duringPause.aiGenerated).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 500);
      const afterResume = await getWeeklyDigestArticles({
        now: now + 600,
        windowDays: 7,
      });
      expect(afterResume.aiGenerated).toBe(true);
      expect(afterResume.cacheHit).toBe(true);
      expect(afterResume.headline).toBe('Paid AI synthesis headline');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Active-flight key rotation test (#143 review comment 7367285317):
      // Start forceRefresh under key-v1, rotate to key-v2 mid-flight, start a second forceRefresh -> must NOT join key-v1's flight!
      interceptFlights = true;
      const flight1 = getWeeklyDigestArticles({
        now: now + 1_000,
        windowDays: 7,
        forceRefresh: true,
      });
      const flight1Coalesced = getWeeklyDigestArticles({
        now: now + 1_005,
        windowDays: 7,
        forceRefresh: true,
      });
      await vi.waitFor(() => {
        expect(pendingFlights).toHaveLength(1);
      });
      expect(pendingFlights[0]?.authHeader).toBe('Bearer digest-key-v1');

      const { advanceAiConfigRevision } =
        await import('#lib/server/ai/config-revision.ts');
      const rotatedCreds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'digest-key-v2-fresh' }),
      );
      // Keep updated_at identical (`now`) to verify non-secret ai_config_revision isolates same-millisecond rotations.
      db.prepare(
        'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, updated_at = ? WHERE id = ?',
      ).run(rotatedCreds.encrypted, rotatedCreds.nonce, now, 'pause-cfg');
      advanceAiConfigRevision(now, db);

      const flight2AfterRotate = getWeeklyDigestArticles({
        now: now + 1_200,
        windowDays: 7,
        forceRefresh: true,
      });
      await vi.waitFor(() => {
        expect(pendingFlights).toHaveLength(2);
      });
      expect(pendingFlights[1]?.authHeader).toBe('Bearer digest-key-v2-fresh');

      pendingFlights[0]!.resolve(
        new Response('Unauthorized old key', { status: 401 }),
      );
      pendingFlights[1]!.resolve(
        Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Rotated key live flight headline',
                  summary: 'Completed on fresh credential flight.',
                  takeaways: ['Key rotation isolated flights cleanly.'],
                  topSignal: [
                    {
                      articleId: 'pause-1',
                      reason: 'Lead signal.',
                      status: 'new',
                    },
                  ],
                  worthYourTime: [],
                  whatChanged: [],
                  uncertainty: [],
                  themes: [],
                }),
              },
            },
          ],
        }),
      );

      const [resOld1, resOld2, resNew] = await Promise.all([
        flight1,
        flight1Coalesced,
        flight2AfterRotate,
      ]);
      expect(resOld1.aiGenerated).toBe(false);
      expect(resOld2.aiGenerated).toBe(false);
      expect(resNew.aiGenerated).toBe(true);
      expect(resNew.headline).toBe('Rotated key live flight headline');

      // Superseded flight1 failure must not poison provider cooldown or overwrite warm cache, and cache JSON must be secret-free.
      const cooldownRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        )
        .get() as { value: string } | undefined;
      expect(cooldownRow).toBeUndefined();

      const cached7dRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
        )
        .get() as { value: string } | undefined;
      expect(cached7dRow?.value).toContain('Rotated key live flight headline');
      expect(cached7dRow?.value).not.toContain('digest-key-v1');
      expect(cached7dRow?.value).not.toContain('digest-key-v2-fresh');
      expect(cached7dRow?.value).not.toContain(creds.encrypted);
      expect(cached7dRow?.value).not.toContain(rotatedCreds.encrypted);

      // Verify rotating a broken key immediately bypasses the 5-minute 'fallback' retry suppression window even without forceRefresh.
      const broken14dPromise = getWeeklyDigestArticles({
        now: now + 2_000,
        windowDays: 14,
      });
      await vi.waitFor(() => {
        expect(pendingFlights).toHaveLength(3);
      });
      pendingFlights[2]!.resolve(
        new Response('Upstream error on v2', { status: 500 }),
      );
      const broken14d = await broken14dPromise;
      expect(broken14d.aiGenerated).toBe(false);
      expect(broken14d.cacheHit).toBe(false);

      // Same revision within 5-minute fallback window serves cached fallback without re-fetching.
      const suppressed14d = await getWeeklyDigestArticles({
        now: now + 2_500,
        windowDays: 14,
      });
      expect(suppressed14d.aiGenerated).toBe(false);
      expect(suppressed14d.cacheHit).toBe(true);
      expect(pendingFlights).toHaveLength(3);

      // Rotate key + bump non-secret ai_config_revision and clear cooldown (as POST /api/ai/config does): next load immediately retries AI!
      const rotatedCredsV3 = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'digest-key-v3-recovered' }),
      );
      db.prepare(
        'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, updated_at = ? WHERE id = ?',
      ).run(rotatedCredsV3.encrypted, rotatedCredsV3.nonce, now, 'pause-cfg');
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
      ).run();
      advanceAiConfigRevision(now, db);

      const recovered14dPromise = getWeeklyDigestArticles({
        now: now + 2_600,
        windowDays: 14,
      });
      await vi.waitFor(() => {
        expect(pendingFlights).toHaveLength(4);
      });
      expect(pendingFlights[3]?.authHeader).toBe(
        'Bearer digest-key-v3-recovered',
      );
      pendingFlights[3]!.resolve(
        Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Recovered 14d after rotation',
                  summary: 'Bypassed stale fallback suppression.',
                  takeaways: ['Immediate retry after credential fix.'],
                  topSignal: [
                    {
                      articleId: 'pause-1',
                      reason: 'Lead signal.',
                      status: 'new',
                    },
                  ],
                  worthYourTime: [],
                  whatChanged: [],
                  uncertainty: [],
                  themes: [],
                }),
              },
            },
          ],
        }),
      );
      const recovered14d = await recovered14dPromise;
      expect(recovered14d.aiGenerated).toBe(true);
      expect(recovered14d.cacheHit).toBe(false);
      expect(recovered14d.headline).toBe('Recovered 14d after rotation');
    } finally {
      vi.unstubAllGlobals();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('reserves global prompt slots across categories so 20 News feeds never crowd out 3 Work feeds, isolates scopes, and rejects unknown or evicted snapshots without AI calls', async () => {
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      DigestSnapshotNotFoundError,
      deduplicateDigestArticles,
      getCachedOfflineDigests,
      getWeeklyDigestArticles,
      getWeeklyDigestSelectionPreview,
    } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    try {
      const newsSubjects = [
        'semiconductor',
        'solar',
        'maritime',
        'railways',
        'aviation',
        'biotech',
        'fusion',
        'robotics',
        'quantum',
        'telecom',
        'agriculture',
        'hydrology',
        'geothermal',
        'satellites',
        'metallurgy',
        'ceramics',
        'photonics',
        'acoustics',
        'logistics',
        'immunology',
      ];
      const newsVerbs = ['expands', 'revises', 'benchmarks', 'launches'];

      for (let f = 1; f <= 20; f += 1) {
        const feedId = `news-feed-${f}`;
        const subject = newsSubjects[f - 1];
        db.prepare(
          'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
        ).run(
          feedId,
          `https://news-${f}.example.com/rss`,
          `News Source ${f}`,
          'News',
          now,
          now,
        );
        for (let a = 1; a <= 4; a += 1) {
          const id = `news-${f}-${a}`;
          const verb = newsVerbs[a - 1];
          const publishedAt = now - (f * 10 + a) * 60_000;
          db.prepare(
            `INSERT INTO articles
               (id, feed_id, url, title, summary, published_at, fetched_at,
                heuristic_score, combined_score, categories, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '["news"]', ?, ?)`,
          ).run(
            id,
            feedId,
            `https://news-${f}.example.com/${subject}-${verb}`,
            `${subject} ${verb} regional milestone ${f * 100 + a}`,
            `Unique ${subject} ${verb} briefing note.`,
            publishedAt,
            publishedAt,
            95 - a,
            95 - a,
            now,
            now,
          );
        }
      }

      const workSubjects = ['compiler', 'database', 'scheduler'];
      const workAspects = ['latency', 'migration'];

      for (let f = 1; f <= 3; f += 1) {
        const feedId = `work-feed-${f}`;
        const subject = workSubjects[f - 1];
        db.prepare(
          'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
        ).run(
          feedId,
          `https://work-${f}.example.com/rss`,
          `Work Team ${f}`,
          'Work',
          now,
          now,
        );
        for (let a = 1; a <= 2; a += 1) {
          const id = `work-${f}-${a}`;
          const aspect = workAspects[a - 1];
          const publishedAt = now - (200 + f * 10 + a) * 60_000;
          db.prepare(
            `INSERT INTO articles
               (id, feed_id, url, title, summary, published_at, fetched_at,
                heuristic_score, combined_score, categories, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '["engineering"]', ?, ?)`,
          ).run(
            id,
            feedId,
            `https://work-${f}.example.com/${subject}-${aspect}`,
            `${subject} ${aspect} retrospectives memo ${f * 10 + a}`,
            `Quiet folder ${subject} ${aspect} writeup.`,
            publishedAt,
            publishedAt,
            45 - a,
            45 - a,
            now,
            now,
          );
        }
      }

      const globalResult = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(globalResult.totalArticles).toBe(86);
      const { representatives } = deduplicateDigestArticles(
        globalResult.allArticles,
      );
      const selectedPromptItems =
        getWeeklyDigestSelectionPreview(representatives);
      expect(selectedPromptItems).toHaveLength(60);
      expect(
        selectedPromptItems.filter((item) => item.id.startsWith('work-')),
      ).toHaveLength(6);

      const workResult = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        category: 'Work',
      });
      expect(workResult.category).toBe('Work');
      expect(workResult.totalFeeds).toBe(3);
      expect(workResult.totalArticles).toBe(6);
      const originalWorkIds = workResult.allArticles.map((item) => item.id);

      // Mutate visibility on Work stories and add a newer Work arrival without refreshing the cache:
      // both getCachedOfflineDigests (#154 comment) and ?signature= (#217 comment) must preserve exact originalWorkIds & order!
      db.prepare(
        'UPDATE articles SET read = 1, saved = 1, hidden = 1 WHERE id = ?',
      ).run(originalWorkIds[0]);
      db.prepare(
        'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'ui-work-open-hide',
        originalWorkIds[0],
        'hide',
        now + 500,
        '{"auto":1,"reason":"hide_on_open"}',
      );
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES ('work-late-arrival', 'work-feed-1', 'https://work-1.example.com/late',
                 'Late arrival after cache write', 'Arrived later', ?, ?, 99, 99, '["engineering"]', ?, ?)`,
      ).run(now - 1_000, now - 1_000, now + 1_000, now + 1_000);

      const offlineDigests = getCachedOfflineDigests();
      const hydratedWorkOffline = offlineDigests.find(
        (d) =>
          (d.payload as { category?: string | null }).category === 'Work' &&
          (d.payload as { windowDays?: number }).windowDays === 7,
      );
      expect(hydratedWorkOffline).toBeDefined();
      const offlineWorkArticles = (
        hydratedWorkOffline!.payload as {
          allArticles: Array<{
            id: string;
            read: number;
            saved: number;
            hidden: number;
          }>;
        }
      ).allArticles;
      expect(offlineWorkArticles.map((a) => a.id)).toEqual(originalWorkIds);
      expect(offlineWorkArticles[0]).toMatchObject({
        id: originalWorkIds[0],
        read: 1,
        saved: 1,
        hidden: 1,
      });

      // Enable AI and test 12-snapshot retention + explicit DigestSnapshotNotFoundError on evicted/unknown signatures
      const signatures: string[] = [];
      for (let i = 1; i <= 13; i += 1) {
        const ts = now + i * 5_000;
        db.prepare(
          `INSERT INTO articles
             (id, feed_id, url, title, summary, published_at, fetched_at,
              heuristic_score, combined_score, categories, created_at, updated_at)
           VALUES (?, 'work-feed-3', ?, ?, ?, ?, ?, 70, 70, '["engineering"]', ?, ?)`,
        ).run(
          `work-snap-${i}`,
          `https://work-3.example.com/snap-${i}`,
          `Snapshot milestone ${i}`,
          `Snapshot summary ${i}`,
          ts - 500,
          ts - 500,
          ts,
          ts,
        );
        const snap = await getWeeklyDigestArticles({
          now: ts,
          windowDays: 7,
          feedId: 'work-feed-3',
        });
        signatures.push(snap.signature);
      }

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 100_000);
      aiSpy.mockClear();

      // Oldest retained (index 1, 12th newest) reopens cleanly with 0 AI calls
      const retainedSnapshot = await getWeeklyDigestArticles({
        now: now + 110_000,
        signature: signatures[1],
      });
      expect(retainedSnapshot.isHistorical).toBe(true);
      expect(retainedSnapshot.signature).toBe(signatures[1]);
      expect(aiSpy).not.toHaveBeenCalled();

      // Evicted 13th-oldest (signatures[0]) and unknown signatures reject with DigestSnapshotNotFoundError and 0 AI calls
      await expect(
        getWeeklyDigestArticles({
          now: now + 120_000,
          signature: signatures[0],
        }),
      ).rejects.toBeInstanceOf(DigestSnapshotNotFoundError);
      await expect(
        getWeeklyDigestArticles({
          now: now + 120_000,
          signature: 'unknown-signature-xyz',
        }),
      ).rejects.toBeInstanceOf(DigestSnapshotNotFoundError);
      expect(aiSpy).not.toHaveBeenCalled();
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('requires >=2 stories for heuristic themes, reconciles projected theme counts, and excludes zero-story windows from briefing history', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles, projectDigestResponse } =
      await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 10, 29, 12, 0, 0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-hist',
      'https://example.com/hist.xml',
      'History Feed',
      now,
      now,
    );

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('calm_daily_briefing_history', ?, ?)",
    ).run(
      JSON.stringify([
        {
          generatedAt: now - 60_000,
          windowDays: 1,
          headline: 'Quiet empty run',
          totalArticles: 0,
          deduplicatedArticles: 0,
          signature: 'sig-zero',
        },
      ]),
      now - 60_000,
    );

    const emptyDay = await getWeeklyDigestArticles({
      now,
      windowDays: 1,
      forceRefresh: true,
    });
    expect(emptyDay.totalArticles).toBe(0);
    expect(emptyDay.history).toEqual([]);

    const fiveDaysAgo = now - 5 * 24 * 60 * 60 * 1000;
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at,
          heuristic_score, combined_score, categories, created_at, updated_at)
       VALUES (?, 'feed-hist', ?, ?, ?, ?, ?, 80, 80, '["solo"]', ?, ?)`,
    ).run(
      'solo-7d',
      'https://example.com/solo-7d',
      'Standalone quantum compiler benchmark',
      'Single story in window.',
      fiveDaysAgo,
      fiveDaysAgo,
      now,
      now,
    );

    const singleStoryBriefing = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    expect(singleStoryBriefing.themes).toEqual([]);
    expect(singleStoryBriefing.history).toHaveLength(1);

    const emptyAgain = await getWeeklyDigestArticles({
      now: now + 1_000,
      windowDays: 1,
      forceRefresh: true,
    });
    expect(emptyAgain.history).toHaveLength(1);
    expect(emptyAgain.history[0]?.windowDays).toBe(7);

    const distinctTitles = [
      'Grid storage batteries ship nationwide',
      'Grid storage tariffs shift markets',
      'Grid storage auctions clear early',
      'Grid storage permits accelerate deployments',
    ];
    for (let i = 1; i <= 4; i += 1) {
      const ts = now - (4 + i * 0.1) * 24 * 60 * 60 * 1000;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, 'feed-hist', ?, ?, ?, ?, ?, ?, ?, '["systems"]', ?, ?)`,
      ).run(
        `shared-${i}`,
        `https://example.com/shared-${i}`,
        distinctTitles[i - 1],
        `Shared topic story ${i}.`,
        ts,
        ts,
        95 - i,
        95 - i,
        now,
        now,
      );
    }

    const multiStory = await getWeeklyDigestArticles({
      now: now + 2_000,
      windowDays: 7,
      forceRefresh: true,
    });
    const projected = projectDigestResponse(multiStory);
    const gridTheme = projected.themes.find(
      (theme) => theme.name === 'Grid Storage',
    );
    expect(gridTheme).toBeDefined();
    expect(gridTheme?.articles).toHaveLength(3);
    expect(gridTheme?.summary).toBe('3 articles centered on Grid Storage.');
  });

  it('generates AI digests for keyless loopback endpoints and discards stale responses when ai_config_revision advances mid-flight', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const cryptoModule = await import('#lib/server/ai/crypto.ts');
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const { getWeeklyDigestArticles } = await import('./digest');

    const db = getDb();
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('f-loop', 'https://example.com/rss', 'Loopback Feed', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('art-loop', 'f-loop', 'https://example.com/loop-1', 'Local AI Digest Story', 'Detailed technical summary.', ?, ?, 92, 92, ?, ?)`,
    ).run(now - 1_000, now - 1_000, now, now);

    const emptyCreds = cryptoModule.encrypt(JSON.stringify({}));
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('loop-digest-cfg', 'openai', 'llama3.2', ?, ?, 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
    ).run(emptyCreds.encrypted, emptyCreds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);

    const makeBriefingJson = (headline: string) =>
      JSON.stringify({
        headline,
        summary: 'Grounded weekly synthesis.',
        takeaways: ['Key local model takeaway.'],
        themes: [
          {
            name: 'Local Models',
            summary: 'Local synthesis coverage.',
            articleIds: ['art-loop'],
          },
        ],
        topSignal: [
          { articleId: 'art-loop', reason: 'Top story of the week.' },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      });

    // 1. Keyless loopback endpoint is recognized as AI-configured and synthesizes an AI digest
    const clientSpy = vi
      .spyOn(runtimeModule, 'getConfiguredAiClient')
      .mockResolvedValueOnce({
        completeChatWithMeta: vi.fn(async () => ({
          text: makeBriefingJson('Loopback Headline'),
          finishReason: 'stop',
        })),
      } as never);

    try {
      const loopbackDigest = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
      });
      expect(loopbackDigest.aiEnabled).toBe(true);
      expect(loopbackDigest.aiGenerated).toBe(true);
      expect(loopbackDigest.headline).toBe('Loopback Headline');

      // 2. Stale 429 error after provider/model config switches mid-flight does not set provider_cooldown_ai_digest or cache fallback
      db.prepare(
        'UPDATE provider_configs SET model_id = ? WHERE enabled = 1',
      ).run('qwen2.5');
      advanceAiConfigRevision(now + 100, db);
      clientSpy.mockResolvedValueOnce({
        completeChatWithMeta: vi.fn(async () => {
          db.prepare(
            'UPDATE provider_configs SET model_id = ? WHERE enabled = 1',
          ).run('gemma2');
          advanceAiConfigRevision(now + 200, db);
          throw new Error('Stale rate limit', {
            cause: new ProviderHttpError(
              'Old provider rate limit',
              429,
              now + 600_000,
            ),
          });
        }),
      } as never);

      const staleErrDigest = await getWeeklyDigestArticles({
        now: now + 1_000,
        windowDays: 7,
      });
      expect(staleErrDigest.aiGenerated).toBe(false);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_digest'",
          )
          .get(),
      ).toBeUndefined();
      // Stale fallback must not overwrite weekly_digest_cache
      const cachedAfterStaleErr = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
        )
        .pluck()
        .get() as string | undefined;
      expect(JSON.parse(cachedAfterStaleErr ?? '{}').raw?.headline).toBe(
        'Loopback Headline',
      );

      // 3. Stale 200 OK after provider/model config switches mid-flight does not overwrite weekly_digest_cache, so next call invokes Provider B
      clientSpy
        .mockResolvedValueOnce({
          completeChatWithMeta: vi.fn(async () => {
            db.prepare(
              'UPDATE provider_configs SET model_id = ? WHERE enabled = 1',
            ).run('mistral-nemo');
            advanceAiConfigRevision(now + 300, db);
            return {
              text: makeBriefingJson('Stale Provider A Headline'),
              finishReason: 'stop',
            };
          }),
        } as never)
        .mockResolvedValueOnce({
          completeChatWithMeta: vi.fn(async () => ({
            text: makeBriefingJson('Fresh Provider B Headline'),
            finishReason: 'stop',
          })),
        } as never);

      const discardedStaleAi = await getWeeklyDigestArticles({
        now: now + 2_000,
        windowDays: 7,
      });
      expect(discardedStaleAi.aiGenerated).toBe(false);

      const freshProviderBDigest = await getWeeklyDigestArticles({
        now: now + 2_500,
        windowDays: 7,
      });
      expect(freshProviderBDigest.cacheHit).toBe(false);
      expect(freshProviderBDigest.aiGenerated).toBe(true);
      expect(freshProviderBDigest.headline).toBe('Fresh Provider B Headline');
    } finally {
      clientSpy.mockRestore();
    }
  });

  it('selects and projects external_url, comments_url, feed_open_mode, and author, and clusters cross-feed aggregator items sharing a publisher URL', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      deduplicateDigestArticles,
      getWeeklyDigestArticles,
      projectDigestResponse,
    } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 4, 15, 0, 0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, open_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-hn',
      'https://hnrss.org/frontpage',
      'Hacker News',
      'tab',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, open_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-lobsters',
      'https://lobste.rs/rss',
      'Lobsters',
      'app',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, open_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-pub',
      'https://systems.example.org/feed.xml',
      'Systems Lab',
      'iframe',
      now,
      now,
    );

    const insert = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, external_url, comments_url, title, author, summary,
          published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // Deliberately distinct titles (< 3 shared tokens) so clustering relies on canonical publisher URL matching
    insert.run(
      'hn-item',
      'feed-hn',
      'https://news.ycombinator.com/item?id=9001',
      'https://systems.example.org/posts/sqlite-wal?utm_source=hn#top',
      'https://news.ycombinator.com/item?id=9001',
      'Show HN: Faster WAL Checkpoints',
      'ada',
      'Aggregator discussion of the WAL paper.',
      now - 1_000,
      now - 1_000,
      94,
      94,
      now,
      now,
    );
    insert.run(
      'lobsters-item',
      'feed-lobsters',
      'https://lobste.rs/s/wal900',
      'https://systems.example.org/posts/sqlite-wal/',
      'https://lobste.rs/s/wal900',
      'Benchmarking Write-Ahead Logging Throughput',
      'grace',
      'Lobsters thread with benchmark notes.',
      now - 2_000,
      now - 2_000,
      89,
      89,
      now,
      now,
    );
    insert.run(
      'publisher-item',
      'feed-pub',
      'https://systems.example.org/posts/sqlite-wal',
      null,
      null,
      'Inside Our Storage Engine Upgrade',
      'Systems Team',
      'Primary engineering write-up.',
      now - 3_000,
      now - 3_000,
      85,
      85,
      now,
      now,
    );

    const digest = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });

    const deduped = deduplicateDigestArticles(digest.allArticles);
    expect(deduped.representatives).toHaveLength(1);
    expect(deduped.clusters).toHaveLength(1);
    expect(deduped.clusters[0]?.representativeId).toBe('hn-item');
    expect(deduped.clusters[0]?.articleIds).toEqual([
      'hn-item',
      'lobsters-item',
      'publisher-item',
    ]);
    expect(deduped.clusters[0]?.feedIds).toEqual([
      'feed-hn',
      'feed-lobsters',
      'feed-pub',
    ]);

    const projected = projectDigestResponse(digest);
    const hnProjected = projected.allArticles.find(
      (item) => item.id === 'hn-item',
    );
    expect(hnProjected).toMatchObject({
      id: 'hn-item',
      url: 'https://news.ycombinator.com/item?id=9001',
      external_url:
        'https://systems.example.org/posts/sqlite-wal?utm_source=hn#top',
      comments_url: 'https://news.ycombinator.com/item?id=9001',
      feed_open_mode: 'tab',
      author: 'ada',
    });
    expect(projected.briefing.topSignal[0]?.article).toMatchObject({
      id: 'hn-item',
      external_url:
        'https://systems.example.org/posts/sqlite-wal?utm_source=hn#top',
      comments_url: 'https://news.ycombinator.com/item?id=9001',
      feed_open_mode: 'tab',
      author: 'ada',
    });
    expect(projected.briefing.topSignal[0]?.sourceCount).toBe(3);
  });

  it('persists cluster metadata, reuses stored clusters on snapshot loads, falls back on legacy snapshots, skips overflow content_excerpt reads when summaries exist, strips HTML once, and bounds offline allArticles while preserving full-window stats', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const normalizationMod = await import('#lib/server/normalization.ts');
    const {
      WEEKLY_DIGEST_LIMIT,
      getCachedOfflineDigests,
      getInitialDigestPageData,
      getWeeklyDigestArticles,
      projectDigestResponse,
    } = await import('./digest');

    const db = getDb();
    const now = Date.UTC(2026, 11, 3, 12, 0, 0);

    for (let f = 1; f <= 4; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ).run(
        `feed-opt-${f}`,
        `https://opt-${f}.example.com/rss`,
        `Optimization Feed ${f}`,
        f <= 2 ? 'Systems' : 'Research',
        now,
        now,
      );
    }

    const largeBody = `<article><p>${'Overflow page body prose. '.repeat(260)}</p></article>`;
    const insertArticle = db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, saved, hidden, thumbs_up, thumbs_down,
          published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '["systems"]', ?, ?)`,
    );

    const wordsA = [
      'aurora',
      'beacon',
      'cipher',
      'dynamo',
      'ember',
      'falcon',
      'granite',
      'harbor',
      'ion',
    ];
    const wordsB = [
      'journal',
      'kernel',
      'lattice',
      'matrix',
      'nexus',
      'orbit',
      'prism',
      'quartz',
      'relay',
      'strata',
    ];

    db.transaction(() => {
      for (let i = 1; i <= 85; i += 1) {
        const id = `opt-${String(i).padStart(3, '0')}`;
        const feedId = `feed-opt-${((i - 1) % 4) + 1}`;
        const publishedAt = now - i * 60_000;
        const score = 100 - i * 0.5;
        // opt-005 has blank summary + blank AI summary so it must read content_excerpt;
        // opt-006 has blank RSS summary + ready AI summary so it must NOT read content_excerpt;
        // all other items have RSS summaries so they must NOT read content_excerpt.
        const summary =
          i === 5 || i === 6
            ? '   '
            : `<p>Feed <b>summary</b> for item ${i}.</p>`;
        // Make opt-072 a syndicated URL sibling of opt-001 so opt-001's cluster spans into the >60 tail!
        const url =
          i === 72
            ? 'https://feed-opt-1.example.com/story-001?utm_source=syndicated'
            : `https://${feedId}.example.com/story-${String(i).padStart(3, '0')}`;
        const title =
          i === 72
            ? 'Syndicated follow-up on story 1'
            : `${wordsA[(i - 1) % wordsA.length]} ${wordsB[Math.floor((i - 1) / wordsA.length) % wordsB.length]} dispatch ${i}`;
        insertArticle.run(
          id,
          feedId,
          url,
          title,
          summary,
          i === 5
            ? '<article><p>Fallback <em>excerpt</em> from body five.</p></article>'
            : largeBody,
          i % 4 === 0 ? 1 : 0,
          i % 10 === 0 ? 1 : 0,
          0,
          i === 1 ? 1 : 0,
          0,
          publishedAt,
          publishedAt,
          score,
          score,
          now,
          now,
        );
      }
      db.prepare(
        `INSERT INTO article_ai_metadata
           (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES ('ai-opt-006', 'opt-006', '<p>Ready AI summary six.</p>', 'ready', ?, ?)`,
      ).run(now, now);
    })();

    // Track SQLite substr() invocations to verify conditional content_excerpt reads!
    const substrReadPayloads: string[] = [];
    const nativeSubstr = (
      input: unknown,
      start: unknown,
      len?: unknown,
    ): string | null => {
      if (input === null || input === undefined) return null;
      const str = String(input);
      substrReadPayloads.push(str.slice(0, 40));
      const startIdx = Math.max(0, Number(start) - 1);
      return len === undefined
        ? str.slice(startIdx)
        : str.slice(startIdx, startIdx + Number(len));
    };
    db.function('substr', { deterministic: false }, nativeSubstr);

    const generated = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    // Only opt-005 lacked both ready AI summary and RSS summary!
    expect(substrReadPayloads).toHaveLength(1);
    expect(substrReadPayloads[0]).toContain('Fallback <em>excerpt</em>');
    expect(generated.allArticles.find((a) => a.id === 'opt-005')?.summary).toBe(
      'Fallback excerpt from body five.',
    );
    expect(generated.allArticles.find((a) => a.id === 'opt-006')?.summary).toBe(
      'Ready AI summary six.',
    );

    // Verify clusters and deduplicatedArticles were saved in both cache and history JSON
    const cacheRow = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
      )
      .get() as { value: string };
    const parsedCache = JSON.parse(cacheRow.value) as {
      articleIds: string[];
      clusters: Array<{
        id: string;
        representativeId: string;
        articleIds: string[];
        feedIds: string[];
      }>;
      deduplicatedArticles: number;
    };
    expect(parsedCache.articleIds).toHaveLength(85);
    expect(parsedCache.clusters).toEqual([
      {
        id: 'opt-001',
        representativeId: 'opt-001',
        articleIds: ['opt-001', 'opt-072'],
        feedIds: ['feed-opt-1', 'feed-opt-4'],
      },
    ]);
    expect(parsedCache.deduplicatedArticles).toBe(84);

    const historyRow = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'calm_daily_briefing_history'",
      )
      .get() as { value: string };
    const parsedHistory = JSON.parse(historyRow.value) as Array<{
      signature: string;
      deduplicatedArticles: number;
      clusters?: Array<{ representativeId: string; articleIds: string[] }>;
      raw: {
        worthYourTime: Array<{ articleId: string; reason: string }>;
        themes: Array<{ name: string; summary: string; articleIds: string[] }>;
      };
    }>;
    expect(parsedHistory).toHaveLength(1);
    expect(parsedHistory[0]?.deduplicatedArticles).toBe(84);
    expect(parsedHistory[0]?.clusters).toHaveLength(1);

    // Projected history entries must NOT leak raw, articleIds, or clusters over the wire
    const projectStripSpy = vi.spyOn(normalizationMod, 'stripHtml');
    let onlineProjected: ReturnType<typeof projectDigestResponse>;
    try {
      onlineProjected = projectDigestResponse(generated);
      // Verify projectDigestArticle performs ZERO second-pass stripHtml calls!
      expect(projectStripSpy).not.toHaveBeenCalled();
    } finally {
      projectStripSpy.mockRestore();
    }
    expect(onlineProjected.history[0]).not.toHaveProperty('clusters');
    expect(onlineProjected.history[0]).not.toHaveProperty('articleIds');
    expect(onlineProjected.history[0]).not.toHaveProperty('raw');

    // Inject a synthetic stored cluster pairing opt-002 with tail opt-080 (completely unrelated URLs/titles)
    // and a 4-article theme referencing tail items opt-075..opt-078 so we can prove stored clusters are reused
    // without live similarity recalculation AND theme bounding keeps only projected top-3 theme articles!
    const customClusters = [
      ...parsedCache.clusters,
      {
        id: 'opt-002',
        representativeId: 'opt-002',
        articleIds: ['opt-002', 'opt-080'],
        feedIds: ['feed-opt-2', 'feed-opt-4'],
      },
    ];
    const customThemes = [
      {
        name: 'Deep Tail',
        summary: '4 articles in the tail.',
        articleIds: ['opt-075', 'opt-076', 'opt-077', 'opt-078'],
      },
    ];
    parsedHistory[0]!.clusters = customClusters;
    parsedHistory[0]!.deduplicatedArticles = 83;
    parsedHistory[0]!.raw.themes = customThemes;
    // Pin a recorded pick independently of today's suggestion algorithm.
    const recordedWorth = [
      { articleId: 'opt-002', reason: 'Saved issue recommendation.' },
    ];
    parsedHistory[0]!.raw.worthYourTime = recordedWorth;
    db.prepare(
      "UPDATE app_settings SET value = ? WHERE key = 'calm_daily_briefing_history'",
    ).run(JSON.stringify(parsedHistory));

    const updatedCache = {
      ...JSON.parse(cacheRow.value),
      clusters: customClusters,
      deduplicatedArticles: 83,
      raw: {
        ...JSON.parse(cacheRow.value).raw,
        themes: customThemes,
        worthYourTime: recordedWorth,
      },
    };
    db.prepare(
      "UPDATE app_settings SET value = ? WHERE key = 'weekly_digest_cache'",
    ).run(JSON.stringify(updatedCache));

    // Mutate live flags that keep stories eligible (mark opt-001 saved & read, mark opt-080 thumbs_up, upgrade AI summary on opt-002)
    db.prepare(
      "UPDATE articles SET read = 1, saved = 1 WHERE id = 'opt-001'",
    ).run();
    db.prepare("UPDATE articles SET thumbs_up = 1 WHERE id = 'opt-080'").run();
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('ai-opt-002', 'opt-002', 'Live upgraded AI summary two.', 'ready', ?, ?)`,
    ).run(now + 1_000, now + 1_000);

    // Spy on stripHtml during online historical snapshot SSR load (`getInitialDigestPageData`)
    const stripSpy = vi.spyOn(normalizationMod, 'stripHtml');
    substrReadPayloads.length = 0;

    let ssrData: ReturnType<typeof getInitialDigestPageData>;
    try {
      ssrData = getInitialDigestPageData({
        windowDays: 7,
        forceRefresh: false,
        signature: generated.signature,
      });
    } finally {
      // Verify raw HTML summaries from SQLite were stripped ONCE per article (82 HTML RSS summaries + 1 HTML fallback excerpt = 83)
      // and NEVER stripped a second time in projectDigestArticle!
      const htmlArticleStripCalls = stripSpy.mock.calls.filter(([arg]) => {
        const text = String(arg);
        return (
          text.startsWith('<p>Feed <b>summary</b> for item ') ||
          text.startsWith('<article><p>Fallback <em>excerpt</em>')
        );
      });
      expect(htmlArticleStripCalls).toHaveLength(83);
      stripSpy.mockRestore();
    }

    // Online snapshot view keeps ALL 85 articles, reuses stored customClusters (83 clusters -> 2 duplicates),
    // skips substr(a.content) for all 84 articles that have summaries, and reflects live flags + AI summary!
    expect(substrReadPayloads).toHaveLength(1);
    const onlineSnap = ssrData as ReturnType<typeof projectDigestResponse>;
    expect(onlineSnap.isHistorical).toBe(true);
    expect(onlineSnap.allArticles).toHaveLength(85);
    expect(onlineSnap.deduplicatedArticles).toBe(83);
    expect(onlineSnap.inclusionCounts.duplicateArticles).toBe(2);
    const worthTwo = onlineSnap.briefing.worthYourTime.find(
      (s) => s.article.id === 'opt-002',
    );
    expect(worthTwo?.relatedArticleIds).toEqual(['opt-002', 'opt-080']);
    expect(worthTwo?.sourceCount).toBe(2);
    expect(worthTwo?.reason).toBe('Saved issue recommendation.');
    expect(worthTwo?.article.summary).toBe('Live upgraded AI summary two.');
    expect(
      onlineSnap.allArticles.find((a) => a.id === 'opt-001'),
    ).toMatchObject({
      read: 1,
      saved: 1,
      thumbs_up: 1,
    });
    expect(
      onlineSnap.allArticles.find((a) => a.id === 'opt-080'),
    ).toMatchObject({
      thumbs_up: 1,
    });

    // Offline hydration (`getCachedOfflineDigests`) bounds allArticles to top 60 + referenced story/cluster/theme(<=3) IDs
    // while preserving full-window totalArticles (85), totalFeeds (4), unreadArticles, savedArticles, activeFeeds,
    // deduplicatedArticles (83), and inclusionCounts!
    substrReadPayloads.length = 0;
    const offlineDigests = getCachedOfflineDigests(8);
    expect(offlineDigests).toHaveLength(1);
    expect(substrReadPayloads).toHaveLength(1);

    const offlinePayload = offlineDigests[0]!.payload as ReturnType<
      typeof projectDigestResponse
    >;
    expect(offlinePayload.totalArticles).toBe(85);
    expect(offlinePayload.totalFeeds).toBe(4);
    expect(offlinePayload.unreadArticles).toBe(onlineSnap.unreadArticles);
    expect(offlinePayload.savedArticles).toBe(onlineSnap.savedArticles);
    expect(offlinePayload.activeFeeds).toEqual(onlineSnap.activeFeeds);
    expect(offlinePayload.deduplicatedArticles).toBe(83);
    expect(offlinePayload.inclusionCounts).toEqual(onlineSnap.inclusionCounts);

    const offlineAllIds = offlinePayload.allArticles.map((a) => a.id);
    // Top 60 + opt-072 (cluster sibling of opt-001) + opt-080 (stored cluster sibling of opt-002) + opt-075..077 (top 3 of theme; NOT opt-078!)
    expect(offlineAllIds).toHaveLength(WEEKLY_DIGEST_LIMIT + 5);
    expect(offlineAllIds.slice(0, WEEKLY_DIGEST_LIMIT)).toEqual(
      onlineSnap.allArticles.slice(0, WEEKLY_DIGEST_LIMIT).map((a) => a.id),
    );
    expect(offlineAllIds).toContain('opt-072');
    expect(offlineAllIds).toContain('opt-080');
    expect(offlineAllIds).toContain('opt-075');
    expect(offlineAllIds).toContain('opt-076');
    expect(offlineAllIds).toContain('opt-077');
    expect(offlineAllIds).not.toContain('opt-078');

    // Legacy fallback: remove `clusters` from both history and cache -> falls back to live cluster calculation (84 clusters: opt-001+opt-072, opt-002 unclustered)!
    const legacyHistory = parsedHistory.map(({ clusters: _c, ...rest }) => ({
      ...rest,
      signature: 'sig-legacy-no-clusters',
    }));
    db.prepare(
      "UPDATE app_settings SET value = ? WHERE key = 'calm_daily_briefing_history'",
    ).run(JSON.stringify(legacyHistory));

    const legacySnap = getInitialDigestPageData({
      windowDays: 7,
      forceRefresh: false,
      signature: 'sig-legacy-no-clusters',
    }) as ReturnType<typeof projectDigestResponse>;
    expect(legacySnap.allArticles).toHaveLength(85);
    expect(legacySnap.deduplicatedArticles).toBe(84);
    expect(
      legacySnap.briefing.topSignal.find((s) => s.article.id === 'opt-001')
        ?.relatedArticleIds,
    ).toEqual(['opt-001', 'opt-072']);
    expect(
      legacySnap.briefing.worthYourTime.find((s) => s.article.id === 'opt-002')
        ?.relatedArticleIds,
    ).toEqual(['opt-002']);

    const legacyOffline = getCachedOfflineDigests(8).find(
      (d) => d.id === 'briefing-snap-sig-legacy-no-clusters',
    );
    expect(legacyOffline).toBeDefined();
    const legacyOfflinePayload = legacyOffline!.payload as ReturnType<
      typeof projectDigestResponse
    >;
    expect(legacyOfflinePayload.totalArticles).toBe(85);
    expect(legacyOfflinePayload.deduplicatedArticles).toBe(84);
    expect(legacyOfflinePayload.allArticles.length).toBeLessThanOrEqual(
      WEEKLY_DIGEST_LIMIT + 4,
    );
  });

  it('reuses cached AI briefings across passive within-bucket age decay and tail changes, while invalidating on bucket crossings or top-candidate rank swaps', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    // Anchor mid-day UTC so +6 hours stays on the same calendar window labels
    const now = Date.UTC(2026, 5, 15, 12, 0, 0);

    const cryptoMod = await import('#lib/server/ai/crypto.ts');
    const emptyCreds = cryptoMod.encrypt(JSON.stringify({}));
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-quant',
      'openai',
      'llama3.2',
      'http://127.0.0.1:11434/v1',
      emptyCreds.encrypted,
      emptyCreds.nonce,
      now,
      now,
    );
    advanceAiConfigRevision(now, db);

    for (let f = 1; f <= 25; f += 1) {
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        `qfeed-${f}`,
        `https://example.com/q-${f}.xml`,
        `Feed ${f}`,
        now,
        now,
      );
    }

    const nouns = [
      'quantum',
      'maritime',
      'compiler',
      'biotech',
      'orbital',
      'ceramic',
      'hydrology',
      'acoustics',
      'robotics',
      'photonics',
    ];
    const verbs = [
      'launches',
      'audits',
      'revises',
      'benchmarks',
      'expands',
      'stabilizes',
      'migrates',
    ];
    const domains = [
      'atlas',
      'zephyr',
      'cobalt',
      'quartz',
      'vertex',
      'prism',
      'canopy',
      'harbor',
      'ledger',
    ];

    // Seed 65 distinct articles so #1..#60 enter the prompt and #61..#65 sit beyond WEEKLY_DIGEST_PROMPT_MAX_ARTICLES
    for (let i = 1; i <= 65; i += 1) {
      const id = `q-story-${String(i).padStart(2, '0')}`;
      const feedId = `qfeed-${((i - 1) % 25) + 1}`;
      // Top two stories sit comfortably inside bucket 80 (combined 76 -> rank ~84, combined 74 -> rank ~82)
      // Remaining top 60 sit inside bucket 60 (combined 56 -> rank ~64), tail 61..65 sit inside bucket 20 (combined 15 -> rank ~23)
      const combined = i === 1 ? 76 : i === 2 ? 74 : i <= 60 ? 56 : 15;
      const publishedAt = now - 2 * 3_600_000 - i * 1_000;
      const noun = nouns[(i - 1) % nouns.length];
      const verb = verbs[Math.floor((i - 1) / nouns.length) % verbs.length];
      const domain = domains[(i * 3) % domains.length];
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, published_at, fetched_at,
           heuristic_score, combined_score, categories, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '["tech"]', ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        `${noun} ${verb} ${domain} ${i}`,
        `${noun} ${domain} summary ${i}.`,
        publishedAt,
        publishedAt,
        combined,
        combined,
        now,
        now,
      );
    }

    let aiCallCount = 0;
    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockImplementation(
        async () =>
          ({
            completeChatWithMeta: vi.fn(async () => {
              aiCallCount += 1;
              return {
                text: JSON.stringify({
                  headline: `AI Synthesis #${aiCallCount}`,
                  summary: 'Grounded synthesis of the top candidates.',
                  takeaways: ['Key engineering takeaway.'],
                  topSignal: [
                    {
                      articleId: 'q-story-01',
                      reason: 'Leads the ranked window.',
                    },
                  ],
                  worthYourTime: [
                    {
                      articleId: 'q-story-02',
                      reason: 'Strong secondary signal.',
                    },
                  ],
                  whatChanged: [],
                  uncertainty: [],
                  themes: [
                    {
                      name: 'Systems',
                      summary: 'Core engineering updates.',
                      articleIds: ['q-story-01', 'q-story-02'],
                    },
                  ],
                }),
                finishReason: 'stop',
              };
            }),
          }) as never,
      );

    try {
      const first = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(first.cacheHit).toBe(false);
      expect(first.aiGenerated).toBe(true);
      expect(aiCallCount).toBe(1);

      // 1. Passive age decay over 6 hours stays inside the same 10-point quantized buckets and preserves order
      const decayed = await getWeeklyDigestArticles({
        now: now + 6 * 3_600_000,
        windowDays: 7,
      });
      expect(decayed.cacheHit).toBe(true);
      expect(decayed.signature).toBe(first.signature);
      expect(aiCallCount).toBe(1);

      // 2. Score jumps and swaps on tail articles (#61..#65) that stay below #60 do not bust the prompt-bounded cache
      db.prepare(
        'UPDATE articles SET heuristic_score = 45, combined_score = 45 WHERE id = ?',
      ).run('q-story-65');
      const afterTailChange = await getWeeklyDigestArticles({
        now: now + 6 * 3_600_000 + 1_000,
        windowDays: 7,
      });
      expect(afterTailChange.cacheHit).toBe(true);
      expect(afterTailChange.signature).toBe(first.signature);
      expect(aiCallCount).toBe(1);

      // 3. Swapping rank order between two top candidates WITHIN the same 10-point bucket (bucket 80: 74 -> 77 vs 76) invalidates cache
      db.prepare(
        'UPDATE articles SET heuristic_score = 77, combined_score = 77 WHERE id = ?',
      ).run('q-story-02');
      const afterSameBucketOrderSwap = await getWeeklyDigestArticles({
        now: now + 6 * 3_600_000 + 2_000,
        windowDays: 7,
      });
      expect(afterSameBucketOrderSwap.cacheHit).toBe(false);
      expect(afterSameBucketOrderSwap.signature).not.toBe(first.signature);
      expect(aiCallCount).toBe(2);

      // 4. Crossing a 10-point bucket boundary on the lead story (77 + 8 = 85 bucket 80 -> 84 + 8 = 92 bucket 90) invalidates cache
      db.prepare(
        'UPDATE articles SET heuristic_score = 84, combined_score = 84 WHERE id = ?',
      ).run('q-story-02');
      const afterBucketBoundary = await getWeeklyDigestArticles({
        now: now + 6 * 3_600_000 + 3_000,
        windowDays: 7,
      });
      expect(afterBucketBoundary.cacheHit).toBe(false);
      expect(afterBucketBoundary.signature).not.toBe(
        afterSameBucketOrderSwap.signature,
      );
      expect(aiCallCount).toBe(3);
    } finally {
      clientSpy.mockRestore();
    }
  });

  it('refreshes topSignal in GET /api/digest after positive votes (thumbs_up, boost, unthumbs_up) and background Jev score commits', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { scoreArticleWithJev } = await import('#lib/server/ai/jev.ts');
    const { GET } = await import('../../routes/api/digest/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-live', 'https://example.com/live.xml', 'Live Feed', now, now);

    const seed = (
      id: string,
      title: string,
      heuristic: number,
      offsetMinutes: number,
    ) => {
      const publishedAt = now - offsetMinutes * 60_000;
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, content, published_at, fetched_at,
           heuristic_score, combined_score, categories, created_at, updated_at
         ) VALUES (?, 'feed-live', ?, ?, ?, ?, ?, ?, ?, ?, '["science"]', ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        title,
        `${title} analytical summary with concrete findings.`,
        `${title} full body. `.repeat(90),
        publishedAt,
        publishedAt,
        heuristic,
        heuristic,
        now,
        now,
      );
    };

    seed('cold-placeholder', 'Routine Maintenance Bulletin', 58, 5);
    seed('breakthrough-story', 'Major Fusion Confinement Milestone', 48, 10);

    const fetchDigest = async () => {
      const url = new URL('http://localhost/api/digest?days=7');
      const res = await GET({
        locals: { sessionId: 'sess' },
        url,
        request: new Request(url),
      } as never);
      expect(res.status).toBe(200);
      return (await res.json()) as {
        signature: string;
        cacheHit: boolean;
        briefing: {
          topSignal: Array<{
            reason: string;
            article: {
              id: string;
              thumbs_up?: number;
              rank_score: number;
            };
          }>;
        };
      };
    };

    const initial = await fetchDigest();
    expect(initial.cacheHit).toBe(false);
    expect(initial.briefing.topSignal[0]?.article.id).toBe('cold-placeholder');

    // Warm read hits cache
    const warm = await fetchDigest();
    expect(warm.cacheHit).toBe(true);
    expect(warm.signature).toBe(initial.signature);

    // Positive vote: thumbs_up invalidates digest signature
    applyArticleState({
      articleIds: ['breakthrough-story'],
      action: 'thumbs_up',
      idempotencyKey: 'idem-digest-thumbs-up',
    });
    const afterThumbsUp = await fetchDigest();
    expect(afterThumbsUp.cacheHit).toBe(false);
    expect(afterThumbsUp.signature).not.toBe(initial.signature);

    // Positive vote: boost elevates breakthrough-story to topSignal[0]
    applyArticleState({
      articleIds: ['breakthrough-story'],
      action: 'boost',
      idempotencyKey: 'idem-digest-boost',
    });
    const afterBoost = await fetchDigest();
    expect(afterBoost.cacheHit).toBe(false);
    expect(afterBoost.signature).not.toBe(afterThumbsUp.signature);
    expect(afterBoost.briefing.topSignal[0]?.article.id).toBe(
      'breakthrough-story',
    );
    expect(afterBoost.briefing.topSignal[0]?.article.thumbs_up).toBe(1);
    expect(
      afterBoost.briefing.topSignal[0]?.article.rank_score,
    ).toBeGreaterThan(70);

    // unthumbs_up clears the positive vote and invalidates again
    applyArticleState({
      articleIds: ['breakthrough-story'],
      action: 'unthumbs_up',
      idempotencyKey: 'idem-digest-unthumbs-up',
    });
    // Reset scores back to cold-start baseline before simulating background Jev scoring
    db.prepare(
      'UPDATE articles SET heuristic_score = 58, combined_score = 58, jev_score = NULL WHERE id = ?',
    ).run('cold-placeholder');
    db.prepare(
      'UPDATE articles SET heuristic_score = 48, combined_score = 48, jev_score = NULL WHERE id = ?',
    ).run('breakthrough-story');

    const coldAgain = await fetchDigest();
    expect(coldAgain.cacheHit).toBe(false);
    expect(coldAgain.signature).not.toBe(afterBoost.signature);
    expect(coldAgain.briefing.topSignal[0]?.article.id).toBe(
      'cold-placeholder',
    );

    // Simulate background Jev score commit without any direct digest write hook in jev.ts
    const networkMod = await import('#lib/server/network.ts');
    const prevJevKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = 'test-jev-fixture';
    const fetchSafeSpy = vi
      .spyOn(networkMod, 'fetchSafe')
      .mockImplementation(async (input: string, init?: RequestInit) => {
        const isBreakthrough = String(init?.body ?? '').includes(
          'Major Fusion Confinement Milestone',
        );
        return {
          finalUrl: input,
          permanentRedirect: false,
          response: new Response(
            JSON.stringify({
              model: 'jev-test',
              answers: {
                would_open: { noul: isBreakthrough ? 0.96 : 0.12 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        };
      });

    try {
      expect(await scoreArticleWithJev('cold-placeholder')).toBeCloseTo(0.12);
      expect(await scoreArticleWithJev('breakthrough-story')).toBeCloseTo(0.96);

      const afterJevCommit = await fetchDigest();
      expect(afterJevCommit.cacheHit).toBe(false);
      expect(afterJevCommit.signature).not.toBe(coldAgain.signature);
      expect(afterJevCommit.briefing.topSignal[0]?.article.id).toBe(
        'breakthrough-story',
      );
      expect(
        afterJevCommit.briefing.topSignal[0]?.article.rank_score,
      ).toBeGreaterThan(80);
      expect(afterJevCommit.briefing.topSignal[0]?.reason).toBeTruthy();
    } finally {
      fetchSafeSpy.mockRestore();
      if (prevJevKey === undefined) {
        delete process.env.JEV_API_KEY;
      } else {
        process.env.JEV_API_KEY = prevJevKey;
      }
    }
  });

  it('incorporates ranking provider revisions into digest signatures without decrypting credentials on empty or offline checks and invalidates preference mutations via content hashing', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const cryptoMod = await import('#lib/server/ai/crypto.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { refreshRankingAfterGlobalProfileMutation } =
      await import('#lib/server/ranking-freshness.ts');
    const { getCachedOfflineDigests, getWeeklyDigestArticles } =
      await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 5, 15, 14, 0, 0);

    const encrypted = cryptoMod.encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'fixture-provider-secret' }),
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-enc',
      'openai',
      'gpt-4o-mini',
      null,
      encrypted.encrypted,
      encrypted.nonce,
      now,
      now,
    );

    // 1. Empty-window signature rotates on ranking provider switches WITHOUT decrypting credentials,
    // while preference/global profile mutations do not rotate an empty window because no articles change.
    const decryptSpy = vi.spyOn(cryptoMod, 'decrypt');
    try {
      const emptyJev = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(decryptSpy).not.toHaveBeenCalled();

      applySettingsMutation('ranking_provider', 'subq');
      const emptySubq = await getWeeklyDigestArticles({
        now: now + 100,
        windowDays: 7,
      });
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(emptySubq.signature).not.toBe(emptyJev.signature);

      db.prepare(
        `INSERT INTO user_preference_memory (
           id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
         ) VALUES ('pref-rust', 'rust', 'topic', 'positive', 0.8, 0.8, 3, ?, ?)`,
      ).run(now, now);
      applySettingsMutation('delete_pref_pref-rust', 'true');

      const emptyAfterPrefDelete = await getWeeklyDigestArticles({
        now: now + 200,
        windowDays: 7,
      });
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(emptyAfterPrefDelete.signature).toBe(emptySubq.signature);

      refreshRankingAfterGlobalProfileMutation();
      const emptyAfterGlobalMutation = await getWeeklyDigestArticles({
        now: now + 300,
        windowDays: 7,
      });
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(emptyAfterGlobalMutation.signature).toBe(emptySubq.signature);

      // 2. Seed non-empty window, generate an issue (populating both weekly_digest_cache and calm_daily_briefing_history),
      // verify active offline slot is hydrated when fresh, and invalidated when provider or content scores change.
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 400);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-off',
        'https://example.com/off.xml',
        'Offline Feed',
        now,
        now,
      );
      db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, published_at, fetched_at,
           heuristic_score, combined_score, categories, created_at, updated_at
         ) VALUES ('off-story-1', 'feed-off', 'https://example.com/off-1', 'Offline Rust Lead Story', 'Offline rust summary.', ?, ?, 82, 82, '["rust"]', ?, ?)`,
      ).run(now - 3_600_000, now - 3_600_000, now, now);

      const generated = await getWeeklyDigestArticles({
        now: now + 500,
        windowDays: 7,
      });
      expect(generated.cacheHit).toBe(false);

      // Re-enable AI with encrypted credentials so we can verify offline check also skips decryption
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 600);
      decryptSpy.mockClear();

      const freshOffline = getCachedOfflineDigests(10, { now: now + 600 });
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(freshOffline.find((d) => d.id === 'briefing-7')).toBeDefined();
      expect(
        (
          freshOffline.find((d) => d.id === 'briefing-7')?.payload as {
            isHistorical?: boolean;
            signature?: string;
          }
        )?.isHistorical,
      ).toBe(false);

      // Switching ranking provider changes the digest signature.
      applySettingsMutation('ranking_provider', 'jev');
      decryptSpy.mockClear();

      getCachedOfflineDigests(10, { now: now + 700 });
      expect(decryptSpy).not.toHaveBeenCalled();

      // Regenerate under Jev provider
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 800);
      const regeneratedJev = await getWeeklyDigestArticles({
        now: now + 800,
        windowDays: 7,
      });
      expect(regeneratedJev.cacheHit).toBe(false);
      expect(regeneratedJev.signature).not.toBe(generated.signature);

      // Deleting a preference that affects active window article scores invalidates via content hashing
      db.prepare(
        `INSERT INTO user_preference_memory (
           id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
         ) VALUES ('pref-rust-active', 'rust', 'topic', 'positive', 0.9, 0.9, 5, ?, ?)`,
      ).run(now + 810, now + 810);
      applySettingsMutation('delete_pref_pref-rust-active', 'true');
      const afterPrefDelete = await getWeeklyDigestArticles({
        now: now + 850,
        windowDays: 7,
      });
      expect(afterPrefDelete.cacheHit).toBe(false);
      expect(afterPrefDelete.signature).not.toBe(regeneratedJev.signature);

      // Direct refreshRankingAfterGlobalProfileMutation invalidates when active window scores change (e.g. clearing jev_score)
      db.prepare(
        'UPDATE articles SET jev_score = 92, combined_score = 92 WHERE id = ?',
      ).run('off-story-1');
      const withJevScore = await getWeeklyDigestArticles({
        now: now + 870,
        windowDays: 7,
      });
      expect(withJevScore.cacheHit).toBe(false);

      refreshRankingAfterGlobalProfileMutation();
      const afterGlobalMutation = await getWeeklyDigestArticles({
        now: now + 880,
        windowDays: 7,
      });
      expect(afterGlobalMutation.cacheHit).toBe(false);
      expect(afterGlobalMutation.signature).not.toBe(withJevScore.signature);

      // Resetting training preferences invalidates when active window article scores/flags change
      db.prepare(
        'UPDATE articles SET heuristic_score = 82, combined_score = 82 WHERE id = ?',
      ).run('off-story-1');
      const beforeResetTraining = await getWeeklyDigestArticles({
        now: now + 890,
        windowDays: 7,
      });
      expect(beforeResetTraining.cacheHit).toBe(false);

      applySettingsMutation('reset_training', 'true');
      const afterResetTraining = await getWeeklyDigestArticles({
        now: now + 900,
        windowDays: 7,
      });
      expect(afterResetTraining.cacheHit).toBe(false);
      expect(afterResetTraining.signature).not.toBe(
        beforeResetTraining.signature,
      );
    } finally {
      decryptSpy.mockRestore();
    }
  });

  it('preserves cached AI digests on unrelated per-article interactions and no-op preference edits despite ranking_feedback_revision increments', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { applyArticleState } = await import('#lib/server/article-state.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const { applySettingsMutation } = await import('#lib/server/settings.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 5, 15, 14, 0, 0);

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-unrelated',
      'openai',
      'gpt-4o-mini',
      'http://127.0.0.1:11434/v1',
      null,
      null,
      now,
      now,
    );

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-tech',
      'https://example.com/tech.xml',
      'Systems Weekly',
      'tech',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-sports',
      'https://example.com/sports.xml',
      'Sports Daily',
      'sports',
      now,
      now,
    );

    // Active window article in tech category
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, published_at, fetched_at,
         heuristic_score, combined_score, categories, created_at, updated_at
       ) VALUES ('active-tech-1', 'feed-tech', 'https://example.com/tech-1', 'Kernel Scheduler Overhaul', 'Linux scheduler improvements.', ?, ?, 50, NULL, '["tech"]', ?, ?)`,
    ).run(now - 3_600_000, now - 3_600_000, now, now);

    // Article outside the 7-day digest window (30 days old)
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, published_at, fetched_at,
         heuristic_score, combined_score, categories, created_at, updated_at
       ) VALUES ('archive-old-1', 'feed-sports', 'https://example.com/old-1', 'Archive Championship Recap', 'Old sports recap.', ?, ?, 50, NULL, '["sports"]', ?, ?)`,
    ).run(now - 30 * 86_400_000, now - 30 * 86_400_000, now, now);

    // Article inside the 7-day window but outside the 'tech' category scope
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, published_at, fetched_at,
         heuristic_score, combined_score, categories, created_at, updated_at
       ) VALUES ('other-cat-1', 'feed-sports', 'https://example.com/sports-1', 'Playoff Bracket Update', 'Recent sports update.', ?, ?, 50, NULL, '["sports"]', ?, ?)`,
    ).run(now - 2 * 3_600_000, now - 2 * 3_600_000, now, now);

    let aiCallCount = 0;
    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockImplementation(
        async () =>
          ({
            completeChatWithMeta: vi.fn(async () => {
              aiCallCount += 1;
              return {
                text: JSON.stringify({
                  headline: `Cached Briefing #${aiCallCount}`,
                  summary: 'Grounded digest summary.',
                  takeaways: ['Scheduler update takeaway.'],
                  topSignal: [
                    {
                      articleId: 'active-tech-1',
                      reason: 'Top systems signal.',
                    },
                  ],
                  worthYourTime: [],
                  whatChanged: [],
                  uncertainty: [],
                  themes: [
                    {
                      name: 'Systems',
                      summary: 'Kernel engineering.',
                      articleIds: ['active-tech-1'],
                    },
                  ],
                }),
                finishReason: 'stop',
              };
            }),
          }) as never,
      );

    try {
      // 1. Unscoped 7-day digest: opening, marking read, saving, and voting on an older archive article
      // increments ranking_feedback_revision but produces a cache hit with zero extra LLM calls.
      const initialAll = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(initialAll.cacheHit).toBe(false);
      expect(initialAll.aiGenerated).toBe(true);
      expect(aiCallCount).toBe(1);

      const revBeforeArchive = getRankingFeedbackRevision(db);
      applyArticleState({ action: 'open', articleIds: ['archive-old-1'] });
      applyArticleState({ action: 'read', articleIds: ['archive-old-1'] });
      applyArticleState({ action: 'save', articleIds: ['archive-old-1'] });
      applyArticleState({ action: 'thumbs_up', articleIds: ['archive-old-1'] });
      expect(getRankingFeedbackRevision(db)).toBeGreaterThan(revBeforeArchive);

      const afterArchiveInteractions = await getWeeklyDigestArticles({
        now: now + 1_000,
        windowDays: 7,
      });
      expect(afterArchiveInteractions.cacheHit).toBe(true);
      expect(afterArchiveInteractions.signature).toBe(initialAll.signature);
      expect(aiCallCount).toBe(1);

      // 2. Category-scoped digest ('tech'): interacting with an article in 'sports' inside the same 7-day window
      // increments ranking_feedback_revision but preserves the scoped digest cache with zero extra LLM calls.
      const initialTech = await getWeeklyDigestArticles({
        now: now + 2_000,
        windowDays: 7,
        category: 'tech',
      });
      expect(initialTech.cacheHit).toBe(false);
      expect(initialTech.aiGenerated).toBe(true);
      expect(aiCallCount).toBe(2);

      const revBeforeOtherCategory = getRankingFeedbackRevision(db);
      applyArticleState({ action: 'open', articleIds: ['other-cat-1'] });
      applyArticleState({ action: 'read', articleIds: ['other-cat-1'] });
      applyArticleState({ action: 'thumbs_up', articleIds: ['other-cat-1'] });
      expect(getRankingFeedbackRevision(db)).toBeGreaterThan(
        revBeforeOtherCategory,
      );

      const afterOtherCategoryInteractions = await getWeeklyDigestArticles({
        now: now + 3_000,
        windowDays: 7,
        category: 'tech',
      });
      expect(afterOtherCategoryInteractions.cacheHit).toBe(true);
      expect(afterOtherCategoryInteractions.signature).toBe(
        initialTech.signature,
      );
      expect(aiCallCount).toBe(2);

      // 3. Deleting an unrelated preference that does not alter active window articles or score buckets
      // keeps the cached briefing intact with zero extra LLM calls.
      db.prepare(
        `INSERT INTO user_preference_memory (
           id, label, type, polarity, strength, raw_mass, evidence_count, last_reinforced, created_at
         ) VALUES ('pref-gardening', 'gardening', 'topic', 'positive', 0.6, 0.6, 2, ?, ?)`,
      ).run(now + 3_500, now + 3_500);
      const revBeforeUnrelatedPref = getRankingFeedbackRevision(db);
      applySettingsMutation('delete_pref_pref-gardening', 'true');
      expect(getRankingFeedbackRevision(db)).toBeGreaterThan(
        revBeforeUnrelatedPref,
      );

      const afterUnrelatedPrefDelete = await getWeeklyDigestArticles({
        now: now + 4_000,
        windowDays: 7,
        category: 'tech',
      });
      expect(afterUnrelatedPrefDelete.cacheHit).toBe(true);
      expect(afterUnrelatedPrefDelete.signature).toBe(initialTech.signature);
      expect(aiCallCount).toBe(2);
    } finally {
      clientSpy.mockRestore();
    }
  });

  it('filters snapshot hydration on read for disabled feeds and non-open hides while keeping persisted articleIds for undo/restore and projecting external_url + feed_open_mode', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      getCachedDigestNeighbors,
      getWeeklyDigestArticles,
      projectDigestResponse,
    } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, open_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'snap-feed-tab',
      'https://hn.example.com/rss',
      'Aggregator Feed',
      'tab',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, open_mode, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'snap-feed-pausable',
      'https://paused.example.com/rss',
      'Pausable Feed',
      'app',
      now,
      now,
    );

    const seed = (
      id: string,
      feedId: string,
      score: number,
      externalUrl: string | null = null,
    ) => {
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, external_url, title, summary, read, saved, hidden,
            published_at, fetched_at, heuristic_score, combined_score, categories,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, '["tech"]', ?, ?)`,
      ).run(
        id,
        feedId,
        `https://aggregator.example.com/item/${id}`,
        externalUrl ?? '',
        `Distinct Snapshot Story ${id}`,
        `Summary for ${id}`,
        now - score * 1_000,
        now - score * 1_000,
        score,
        score,
        now,
        now,
      );
    };

    seed(
      'snap-open-hidden',
      'snap-feed-tab',
      98,
      'https://publisher.example.com/open-hidden',
    );
    seed('snap-paused-feed', 'snap-feed-pausable', 95);
    seed('snap-manual-hide', 'snap-feed-tab', 92);
    seed('snap-pref-model-hide', 'snap-feed-tab', 89);
    seed('snap-disliked', 'snap-feed-tab', 86);
    seed('snap-cleared', 'snap-feed-tab', 83);
    seed(
      'snap-visible-tail',
      'snap-feed-tab',
      80,
      'https://publisher.example.com/tail',
    );

    const generated = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    const originalOrder = generated.allArticles.map((item) => item.id);
    expect(originalOrder).toEqual([
      'snap-open-hidden',
      'snap-paused-feed',
      'snap-manual-hide',
      'snap-pref-model-hide',
      'snap-disliked',
      'snap-cleared',
      'snap-visible-tail',
    ]);

    // Mutate states after snapshot generation
    db.prepare(
      'UPDATE articles SET read = 1, hidden = 1, heuristic_score = 1, combined_score = 1 WHERE id = ?',
    ).run('snap-open-hidden');
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-snap-open',
      'snap-open-hidden',
      'hide',
      now + 100,
      '{"auto":1,"reason":"hide_on_open"}',
    );

    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
      'snap-feed-pausable',
    );

    db.prepare('UPDATE articles SET read = 1, hidden = 1 WHERE id = ?').run(
      'snap-manual-hide',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run('ui-snap-manual', 'snap-manual-hide', 'hide', now + 200, '{}');

    db.prepare('UPDATE articles SET read = 1, hidden = 1 WHERE id = ?').run(
      'snap-pref-model-hide',
    );
    db.prepare(
      'INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'ui-snap-pref',
      'snap-pref-model-hide',
      'hide',
      now + 300,
      '{"auto":1,"reason":"preference_model"}',
    );

    db.prepare('UPDATE articles SET thumbs_down = 1 WHERE id = ?').run(
      'snap-disliked',
    );
    db.prepare(
      'UPDATE articles SET rejected = 1, cleared_at = ? WHERE id = ?',
    ).run(now + 400, 'snap-cleared');

    // Hydrate historical snapshot: filters paused/manual-hide/preference_model/disliked/cleared while keeping snapshot order
    const hydrated = projectDigestResponse(
      await getWeeklyDigestArticles({
        now: now + 1_000,
        signature: generated.signature,
      }),
    );
    expect(hydrated.allArticles.map((item) => item.id)).toEqual([
      'snap-open-hidden',
      'snap-visible-tail',
    ]);
    expect(hydrated.allArticles[0]).toMatchObject({
      id: 'snap-open-hidden',
      external_url: 'https://publisher.example.com/open-hidden',
      feed_open_mode: 'tab',
      read: 1,
      hidden: 1,
    });
    expect(hydrated.allArticles[1]).toMatchObject({
      id: 'snap-visible-tail',
      external_url: 'https://publisher.example.com/tail',
      feed_open_mode: 'tab',
    });

    // Snapshot neighbor lookup skips filtered rows too
    expect(
      getCachedDigestNeighbors('snap-open-hidden', {
        windowDays: 7,
        signature: generated.signature,
      }),
    ).toEqual({
      previous: null,
      next: 'snap-visible-tail',
    });

    // Persisted articleIds in weekly_digest_cache & calm_daily_briefing_history remain intact so undo/restore recovers stories in original order
    const cacheRow = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
      )
      .get() as { value: string };
    expect(JSON.parse(cacheRow.value).articleIds).toEqual(originalOrder);
    const historyRow = db
      .prepare(
        "SELECT value FROM app_settings WHERE key = 'calm_daily_briefing_history'",
      )
      .get() as { value: string };
    const savedHistoryEntry = (
      JSON.parse(historyRow.value) as Array<{
        signature: string;
        articleIds?: string[];
      }>
    ).find((entry) => entry.signature === generated.signature);
    expect(savedHistoryEntry?.articleIds).toEqual(originalOrder);

    db.prepare('UPDATE feeds SET enabled = 1 WHERE id = ?').run(
      'snap-feed-pausable',
    );
    db.prepare('UPDATE articles SET hidden = 0 WHERE id = ?').run(
      'snap-manual-hide',
    );
    db.prepare('UPDATE articles SET thumbs_down = 0 WHERE id = ?').run(
      'snap-disliked',
    );

    const recovered = await getWeeklyDigestArticles({
      now: now + 2_000,
      signature: generated.signature,
    });
    expect(recovered.allArticles.map((item) => item.id)).toEqual([
      'snap-open-hidden',
      'snap-paused-feed',
      'snap-manual-hide',
      'snap-disliked',
      'snap-visible-tail',
    ]);
  });

  it('preserves authoritative AI briefings across normal and forced fallback failures while throttling retries via fallbackRetry and clearing on new AI or empty windows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const cryptoModule = await import('#lib/server/ai/crypto.ts');
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const {
      getCachedOfflineDigests,
      getInitialDigestPageData,
      getWeeklyDigestArticles,
    } = await import('./digest');

    const db = getDb();
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-slot-ai',
      'https://example.com/slot-ai.xml',
      'Slot AI Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES
         ('slot-art-1', 'feed-slot-ai', 'https://example.com/slot-1', 'Distributed Consensus Verification', 'Formal proofs for quorum replication.', 0, ?, ?, 94, 94, ?, ?),
         ('slot-art-2', 'feed-slot-ai', 'https://example.com/slot-2', 'Memory-Safe Kernel Drivers', 'Zero-copy DMA buffer lifetimes.', 0, ?, ?, 88, 88, ?, ?)`,
    ).run(
      now - 2_000,
      now - 2_000,
      now,
      now,
      now - 4_000,
      now - 4_000,
      now,
      now,
    );

    const creds = cryptoModule.encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'sk-slot-test' }),
    );
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('slot-ai-cfg', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);

    const buildAiJson = (headline: string, ids: string[]) =>
      JSON.stringify({
        headline,
        summary: `Synthesis for ${headline}.`,
        takeaways: ['Quorum proofs shipped across production clusters.'],
        themes: [
          {
            name: 'Systems Reliability',
            summary: 'Verification and kernel safety.',
            articleIds: ids,
          },
        ],
        topSignal: [{ articleId: ids[0], reason: 'Primary technical signal.' }],
        worthYourTime: ids[1]
          ? [{ articleId: ids[1], reason: 'Deep kernel analysis.' }]
          : [],
        whatChanged: [],
        uncertainty: [],
      });

    let completeCalls = 0;
    let nextAiBehavior: 'ai-1' | 'http-503' | 'malformed' | 'ai-2' = 'ai-1';
    const aiSpy = vi
      .spyOn(runtimeModule, 'getConfiguredAiClient')
      .mockImplementation(
        async () =>
          ({
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            completeChatWithMeta: vi.fn(async () => {
              completeCalls += 1;
              if (nextAiBehavior === 'http-503') {
                throw new ProviderHttpError(
                  'AI provider returned HTTP 503: Service Unavailable',
                  503,
                );
              }
              if (nextAiBehavior === 'malformed') {
                return { text: 'not valid json {{{', finishReason: 'stop' };
              }
              if (nextAiBehavior === 'ai-2') {
                return {
                  text: buildAiJson('Recovered AI Synthesis Headline', [
                    'slot-art-1',
                    'slot-art-2',
                    'slot-art-3',
                  ]),
                  finishReason: 'stop',
                };
              }
              return {
                text: buildAiJson('Original Preserved AI Headline', [
                  'slot-art-1',
                  'slot-art-2',
                ]),
                finishReason: 'stop',
              };
            }),
          }) as unknown as Awaited<
            ReturnType<typeof runtimeModule.getConfiguredAiClient>
          >,
      );

    try {
      // 1. Seed initial authoritative 'ai' briefing
      const initialAi = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(initialAi.synthesisStatus).toBe('ai');
      expect(initialAi.aiGenerated).toBe(true);
      expect(initialAi.headline).toBe('Original Preserved AI Headline');
      expect(completeCalls).toBe(1);

      // 2. Scenario 2: Forced refresh fails with HTTP 503 -> preserves 'ai' top-level slot AND records fallbackRetry
      nextAiBehavior = 'http-503';
      const failedForce = await getWeeklyDigestArticles({
        now: now + 5_000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(failedForce.synthesisStatus).toBe('fallback');
      expect(failedForce.aiGenerated).toBe(false);
      expect(completeCalls).toBe(2);

      const readRawCache = () => {
        const row = db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
          )
          .get() as { value: string };
        return JSON.parse(row.value) as Record<string, unknown>;
      };

      const afterFailedForceCache = readRawCache();
      expect(afterFailedForceCache.source).toBe('ai');
      expect(afterFailedForceCache.signature).toBe(initialAi.signature);
      expect(
        (afterFailedForceCache.raw as { headline?: string }).headline,
      ).toBe('Original Preserved AI Headline');
      expect(afterFailedForceCache.fallbackRetry).toMatchObject({
        signature: initialAi.signature,
        generatedAt: now + 5_000,
        articleIds: ['slot-art-1', 'slot-art-2'],
      });
      expect(
        typeof (
          afterFailedForceCache.fallbackRetry as { aiConfigRevision?: unknown }
        ).aiConfigRevision,
      ).toBe('string');

      // When signature still matches preserved 'ai', normal load serves the preserved 'ai' briefing directly (0 LLM calls)
      const normalSameSig = await getWeeklyDigestArticles({
        now: now + 10_000,
        windowDays: 7,
      });
      expect(normalSameSig.cacheHit).toBe(true);
      expect(normalSameSig.synthesisStatus).toBe('ai');
      expect(normalSameSig.headline).toBe('Original Preserved AI Headline');
      expect(completeCalls).toBe(2);

      // 3. Scenario 1: Triage read toggle + new story changes signature during upstream HTTP 503
      db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run('slot-art-1');
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
         VALUES ('slot-art-3', 'feed-slot-ai', 'https://example.com/slot-3', 'Deterministic Scheduler Trace', 'Low-jitter wakeup queues.', 0, ?, ?, 85, 85, ?, ?)`,
      ).run(now + 12_000, now + 12_000, now + 12_000, now + 12_000);

      const normalShiftedOutage = await getWeeklyDigestArticles({
        now: now + 15_000,
        windowDays: 7,
      });
      expect(normalShiftedOutage.cacheHit).toBe(false);
      expect(normalShiftedOutage.synthesisStatus).toBe('fallback');
      expect(normalShiftedOutage.signature).not.toBe(initialAi.signature);
      expect(completeCalls).toBe(3);

      // Preserved 'ai' slot in weekly_digest_cache is untouched!
      const afterShiftedOutageCache = readRawCache();
      expect(afterShiftedOutageCache.source).toBe('ai');
      expect(afterShiftedOutageCache.signature).toBe(initialAi.signature);
      expect(
        (afterShiftedOutageCache.raw as { headline?: string }).headline,
      ).toBe('Original Preserved AI Headline');
      expect(afterShiftedOutageCache.fallbackRetry).toMatchObject({
        signature: normalShiftedOutage.signature,
        generatedAt: now + 15_000,
        articleIds: ['slot-art-1', 'slot-art-2', 'slot-art-3'],
      });

      // Repeat normal loads within FALLBACK_CACHE_RETRY_MS (300,000 ms) serve fallbackRetry with cacheHit: true and 0 LLM calls
      const throttledNormal = await getWeeklyDigestArticles({
        now: now + 15_000 + 120_000,
        windowDays: 7,
      });
      expect(throttledNormal.cacheHit).toBe(true);
      expect(throttledNormal.synthesisStatus).toBe('fallback');
      expect(completeCalls).toBe(3);

      // Forced refresh with malformed JSON on the shifted signature updates fallbackRetry.generatedAt while STILL keeping preserved 'ai'
      nextAiBehavior = 'malformed';
      const forcedShiftedFailure = await getWeeklyDigestArticles({
        now: now + 200_000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(forcedShiftedFailure.synthesisStatus).toBe('fallback');
      expect(completeCalls).toBe(4);
      expect(readRawCache().source).toBe('ai');
      expect(
        (readRawCache().fallbackRetry as { generatedAt?: number }).generatedAt,
      ).toBe(now + 200_000);

      // Subsequent normal load 250s after forced failure (within 300s of forced failure, past 300s of earlier normal failure) still makes 0 LLM calls
      const throttledAfterForced = await getWeeklyDigestArticles({
        now: now + 450_000,
        windowDays: 7,
      });
      expect(throttledAfterForced.cacheHit).toBe(true);
      expect(throttledAfterForced.synthesisStatus).toBe('fallback');
      expect(completeCalls).toBe(4);

      // Offline bundle and snapshot lookup STILL hydrate the preserved 'ai' briefing (never fallbackRetry)
      const offlineDuringOutage = getCachedOfflineDigests(8, {
        now: now + 450_000,
      });
      const offline7d = offlineDuringOutage.find((d) => d.id === 'briefing-7');
      expect(offline7d).toBeDefined();
      expect(
        (offline7d?.payload as { headline?: string; synthesisStatus?: string })
          .headline,
      ).toBe('Original Preserved AI Headline');
      expect(
        (offline7d?.payload as { synthesisStatus?: string }).synthesisStatus,
      ).toBe('ai');

      // Remove history temporarily to prove findSnapshotBySignature reads preserved 'ai' directly from weekly_digest_cache
      const savedHistoryRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'calm_daily_briefing_history'",
        )
        .get() as { value: string } | undefined;
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'calm_daily_briefing_history'",
      ).run();
      const hydratedFromCacheSlot = getInitialDigestPageData({
        windowDays: 7,
        forceRefresh: false,
        signature: initialAi.signature,
      });
      expect(hydratedFromCacheSlot).toMatchObject({
        headline: 'Original Preserved AI Headline',
        synthesisStatus: 'ai',
        isHistorical: true,
      });
      const missingRetrySnapshot = getInitialDigestPageData({
        windowDays: 7,
        forceRefresh: false,
        signature: normalShiftedOutage.signature,
      });
      expect(missingRetrySnapshot).toMatchObject({
        snapshotUnavailable: true,
      });
      if (savedHistoryRow) {
        db.prepare(
          "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('calm_daily_briefing_history', ?, ?)",
        ).run(savedHistoryRow.value, now);
      }

      // Advancing ai_config_revision invalidates fallbackRetry immediately so recovered AI synthesis succeeds and replaces the 'ai' slot
      advanceAiConfigRevision(now + 460_000, db);
      nextAiBehavior = 'ai-2';
      const recoveredAi = await getWeeklyDigestArticles({
        now: now + 460_000,
        windowDays: 7,
      });
      expect(recoveredAi.cacheHit).toBe(false);
      expect(recoveredAi.synthesisStatus).toBe('ai');
      expect(recoveredAi.headline).toBe('Recovered AI Synthesis Headline');
      expect(completeCalls).toBe(5);

      const recoveredCache = readRawCache();
      expect(recoveredCache.source).toBe('ai');
      expect((recoveredCache.raw as { headline?: string }).headline).toBe(
        'Recovered AI Synthesis Headline',
      );
      expect(recoveredCache.fallbackRetry).toBeUndefined();

      // When all articles in the window are cleared ('empty'), the authoritative slot transitions cleanly to 'empty'
      db.prepare('UPDATE articles SET cleared_at = ?').run(now + 470_000);
      const emptyWindow = await getWeeklyDigestArticles({
        now: now + 470_000,
        windowDays: 7,
      });
      expect(emptyWindow.synthesisStatus).toBe('empty');
      expect(readRawCache().source).toBe('empty');
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('serves paused heuristicCache with cacheHit: true, zero .immediate() transactions, mode-aware offline parity, multi-slot snapshot lookup, and legacy flat rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const cryptoModule = await import('#lib/server/ai/crypto.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const {
      getCachedDigestNeighbors,
      getCachedOfflineDigests,
      getInitialDigestPageData,
      getWeeklyDigestArticles,
    } = await import('./digest');

    const db = getDb();
    const now = Date.UTC(2026, 11, 6, 16, 0, 0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-paused-mode',
      'https://example.com/paused.xml',
      'Paused Mode Feed',
      'Engineering',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES
         ('pm-1', 'feed-paused-mode', 'https://example.com/pm-1', 'Compiler Register Allocation Deep Dive', 'SSA interference graph coloring.', 0, ?, ?, 93, 93, ?, ?),
         ('pm-2', 'feed-paused-mode', 'https://example.com/pm-2', 'Structured Concurrency Cancellation Scopes', 'Deterministic task nurseries.', 0, ?, ?, 87, 87, ?, ?)`,
    ).run(
      now - 5_000,
      now - 5_000,
      now,
      now,
      now - 10_000,
      now - 10_000,
      now,
      now,
    );

    const creds = cryptoModule.encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'sk-paused-mode' }),
    );
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('paused-cfg', 'openai', 'gpt-4o-mini', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);

    const aiSpy = vi
      .spyOn(runtimeModule, 'getConfiguredAiClient')
      .mockImplementation(
        async () =>
          ({
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            completeChatWithMeta: vi.fn(async () => ({
              text: JSON.stringify({
                headline: 'Preserved AI Briefing Before Pause',
                summary: 'AI summary preserved across pause.',
                takeaways: ['Compiler coloring improved spill counts.'],
                themes: [
                  {
                    name: 'Compilers',
                    summary: 'Register allocation and concurrency.',
                    articleIds: ['pm-1', 'pm-2'],
                  },
                ],
                topSignal: [{ articleId: 'pm-1', reason: 'Lead AI pick.' }],
                worthYourTime: [
                  { articleId: 'pm-2', reason: 'Worth reading.' },
                ],
                whatChanged: [],
                uncertainty: [],
              }),
              finishReason: 'stop',
            })),
          }) as unknown as Awaited<
            ReturnType<typeof runtimeModule.getConfiguredAiClient>
          >,
      );

    let immediateCalls = 0;
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((
      fn: (...args: unknown[]) => unknown,
    ) => {
      const wrapped = origTransaction(fn);
      return Object.assign((...args: unknown[]) => wrapped(...args), {
        deferred: (...args: unknown[]) => wrapped.deferred(...args),
        immediate: (...args: unknown[]) => {
          immediateCalls += 1;
          return wrapped.immediate(...args);
        },
        exclusive: (...args: unknown[]) => wrapped.exclusive(...args),
      });
    }) as typeof db.transaction);

    try {
      // 1. Generate authoritative AI briefing for 7d window
      const aiBriefing = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(aiBriefing.synthesisStatus).toBe('ai');
      expect(aiBriefing.headline).toBe('Preserved AI Briefing Before Pause');

      // 2. Pause AI: first 7d load computes heuristicCache (1 immediate transaction), preserving 'ai' slot
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 1_000);
      immediateCalls = 0;

      const firstPaused = await getWeeklyDigestArticles({
        now: now + 2_000,
        windowDays: 7,
      });
      expect(firstPaused.cacheHit).toBe(false);
      expect(firstPaused.synthesisStatus).toBe('heuristic');
      expect(firstPaused.aiGenerated).toBe(false);
      expect(immediateCalls).toBe(1);

      const raw7d = JSON.parse(
        (
          db
            .prepare(
              "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
            )
            .get() as { value: string }
        ).value,
      ) as Record<string, unknown>;
      expect(raw7d.source).toBe('ai');
      expect((raw7d.raw as { headline?: string }).headline).toBe(
        'Preserved AI Briefing Before Pause',
      );
      expect(raw7d.heuristicCache).toMatchObject({
        signature: firstPaused.signature,
        generatedAt: now + 2_000,
        articleIds: ['pm-1', 'pm-2'],
      });

      // 3. 10 repeat paused loads serve heuristicCache with cacheHit: true and ZERO .immediate() transactions!
      immediateCalls = 0;
      for (let i = 1; i <= 10; i += 1) {
        const repeatPaused = await getWeeklyDigestArticles({
          now: now + 2_000 + i * 1_000,
          windowDays: 7,
        });
        expect(repeatPaused.cacheHit).toBe(true);
        expect(repeatPaused.synthesisStatus).toBe('heuristic');
        expect(repeatPaused.generatedAt).toBe(now + 2_000);
      }
      expect(immediateCalls).toBe(0);

      // 4. Also generate a paused-only 3d briefing (no 'ai' slot exists on weekly_digest_cache:3)
      const paused3d = await getWeeklyDigestArticles({
        now: now + 20_000,
        windowDays: 3,
      });
      expect(paused3d.cacheHit).toBe(false);
      expect(paused3d.synthesisStatus).toBe('heuristic');

      immediateCalls = 0;
      const paused3dHit = await getWeeklyDigestArticles({
        now: now + 21_000,
        windowDays: 3,
      });
      expect(paused3dHit.cacheHit).toBe(true);
      expect(paused3dHit.synthesisStatus).toBe('heuristic');
      expect(immediateCalls).toBe(0);

      // 5. While AI is paused, offline bundle serves heuristicCache for 7d and 3d,
      //    and snapshot lookups resolve both preserved AI and nested heuristicCache even with empty history
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'calm_daily_briefing_history'",
      ).run();
      const offlineBundle = getCachedOfflineDigests(8, { now: now + 22_000 });
      const offline7d = offlineBundle.find((d) => d.id === 'briefing-7');
      const offline3d = offlineBundle.find((d) => d.id === 'briefing-3');
      expect(
        (
          offline7d?.payload as {
            signature?: string;
            aiGenerated?: boolean;
            synthesisStatus?: string;
          }
        ).signature,
      ).toBe(firstPaused.signature);
      expect(
        (offline7d?.payload as { aiGenerated?: boolean }).aiGenerated,
      ).toBe(false);
      expect(
        (offline7d?.payload as { synthesisStatus?: string }).synthesisStatus,
      ).toBe('heuristic');
      expect(offline3d).toBeDefined();
      expect(
        (offline3d?.payload as { synthesisStatus?: string }).synthesisStatus,
      ).toBe('heuristic');

      expect(
        getInitialDigestPageData({
          windowDays: 7,
          forceRefresh: false,
          signature: aiBriefing.signature,
        }),
      ).toMatchObject({
        headline: 'Preserved AI Briefing Before Pause',
        aiGenerated: true,
      });
      // When a new article arrives while paused, heuristicCache holds a distinct signature on the preserved AI row;
      // snapshot lookups (page data, API, and neighbors) must resolve it from heuristicCache even with empty history.
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, content, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
         VALUES
           ('pm-3', 'feed-paused-mode', 'https://example.com/pm-3', 'Paused Mode Fresh Story', 'Arrived while AI was paused.', '<p>Fresh paused-mode story body.</p>', ?, ?, 82, 82, ?, ?)`,
      ).run(now - 1800_000, now - 1800_000, now, now);
      const distinctPaused = await getWeeklyDigestArticles({
        now: now + 23_000,
        windowDays: 7,
      });
      expect(distinctPaused.signature).not.toBe(aiBriefing.signature);
      expect(distinctPaused.synthesisStatus).toBe('heuristic');
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'calm_daily_briefing_history'",
      ).run();
      expect(
        getInitialDigestPageData({
          windowDays: 7,
          forceRefresh: false,
          signature: distinctPaused.signature,
        }),
      ).toMatchObject({
        signature: distinctPaused.signature,
        synthesisStatus: 'heuristic',
        aiGenerated: false,
        isHistorical: true,
      });
      const pausedSnapshotApi = await getWeeklyDigestArticles({
        windowDays: 7,
        signature: distinctPaused.signature,
      });
      expect(pausedSnapshotApi).toMatchObject({
        signature: distinctPaused.signature,
        synthesisStatus: 'heuristic',
        aiGenerated: false,
        isHistorical: true,
      });
      const pausedNeighbors = getCachedDigestNeighbors('pm-1', {
        signature: distinctPaused.signature,
      });
      expect(pausedNeighbors.previous).toBeNull();
      expect(pausedNeighbors.next).toBeTruthy();
      db.prepare("DELETE FROM articles WHERE id = 'pm-3'").run();
      expect(
        getInitialDigestPageData({
          windowDays: 3,
          forceRefresh: false,
          signature: paused3d.signature,
        }),
      ).toMatchObject({
        synthesisStatus: 'heuristic',
        isHistorical: true,
      });

      // 6. Resume AI: immediately restores preserved 'ai' briefing online and offline (no stale memo hits) with zero new LLM or transaction calls
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 25_000);
      aiSpy.mockClear();
      immediateCalls = 0;

      const offlineResumed = getCachedOfflineDigests(8, { now: now + 25_500 });
      const offlineResumed7d = offlineResumed.find(
        (d) => d.id === 'briefing-7',
      );
      expect(
        (
          offlineResumed7d?.payload as {
            headline?: string;
            aiGenerated?: boolean;
            signature?: string;
          }
        ).headline,
      ).toBe('Preserved AI Briefing Before Pause');
      expect(
        (offlineResumed7d?.payload as { aiGenerated?: boolean }).aiGenerated,
      ).toBe(true);
      expect(
        (offlineResumed7d?.payload as { signature?: string }).signature,
      ).toBe(aiBriefing.signature);

      const resumedAi = await getWeeklyDigestArticles({
        now: now + 26_000,
        windowDays: 7,
      });
      expect(resumedAi.cacheHit).toBe(true);
      expect(resumedAi.aiGenerated).toBe(true);
      expect(resumedAi.synthesisStatus).toBe('ai');
      expect(resumedAi.headline).toBe('Preserved AI Briefing Before Pause');
      expect(aiSpy).not.toHaveBeenCalled();
      expect(immediateCalls).toBe(0);

      // Toggling ai_enabled back to false without touching cache rows immediately switches offline back to heuristic
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 26_500);
      const offlineRepaused7d = getCachedOfflineDigests(8, {
        now: now + 27_000,
      }).find((d) => d.id === 'briefing-7');
      expect(
        (
          offlineRepaused7d?.payload as {
            signature?: string;
            synthesisStatus?: string;
            aiGenerated?: boolean;
          }
        ).signature,
      ).toBe(distinctPaused.signature);
      expect(
        (offlineRepaused7d?.payload as { synthesisStatus?: string })
          .synthesisStatus,
      ).toBe('heuristic');
      expect(
        (offlineRepaused7d?.payload as { aiGenerated?: boolean }).aiGenerated,
      ).toBe(false);

      // Restore ai_enabled = true before step 7 legacy flat row check
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 27_500);

      // 7. Legacy flat DigestCachePayload upgrade check: flat row without source or nested slots still serves cached AI briefing without invalidation
      const legacyFlatRow = {
        signature: aiBriefing.signature,
        generatedAt: now,
        windowDays: 7,
        raw: {
          headline: 'Legacy Flat Upgraded AI Briefing',
          summary: 'Upgraded without invalidation.',
          takeaways: ['Legacy takeaway.'],
          themes: [],
          topSignal: [{ articleId: 'pm-1', reason: 'Legacy AI reason.' }],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
        },
      };
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('weekly_digest_cache', ?, ?)",
      ).run(JSON.stringify(legacyFlatRow), now + 27_000);

      const fromLegacyFlat = await getWeeklyDigestArticles({
        now: now + 28_000,
        windowDays: 7,
      });
      expect(fromLegacyFlat.cacheHit).toBe(true);
      expect(fromLegacyFlat.aiGenerated).toBe(true);
      expect(fromLegacyFlat.synthesisStatus).toBe('ai');
      expect(fromLegacyFlat.headline).toBe('Legacy Flat Upgraded AI Briefing');
      expect(aiSpy).not.toHaveBeenCalled();
    } finally {
      txSpy.mockRestore();
      aiSpy.mockRestore();
    }
  });

  it('leaves weekly_digest_cache, scoped caches, and calm_daily_briefing_history unchanged when /digest loads during an APP_SECRET mismatch and resumes cached briefings after restore', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    const previousSecret = process.env.APP_SECRET;
    const secretA = 'p'.repeat(32);
    const secretB = 'q'.repeat(32);

    db.prepare(
      "INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES ('feed-briefing-guard', 'https://briefing-guard.example/rss', 'Briefing Guard Feed', 'Systems', 1, ?, ?)",
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES
         ('bg-1', 'feed-briefing-guard', 'https://briefing-guard.example/1', 'Restored Briefing Anchor Story', 'Anchor summary for weekly and 3-day windows.', '<p>Anchor summary for weekly and 3-day windows.</p>', ?, ?, 92, 92, ?, ?)`,
    ).run(now - 60_000, now - 60_000, now, now);

    const makeBriefingJson = (headline: string) =>
      JSON.stringify({
        headline,
        summary: `${headline} calm synthesis.`,
        takeaways: ['Key restore verification takeaway.'],
        themes: [
          {
            name: 'Systems Reliability',
            summary: 'Backup verification coverage.',
            articleIds: ['bg-1'],
          },
        ],
        topSignal: [
          {
            articleId: 'bg-1',
            reason: 'Primary restore story.',
            status: 'new',
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      });

    const queuedHeadlines = [
      'Preserved 7-Day AI Briefing',
      'Preserved 3-Day AI Briefing',
    ];
    const fetchMock = vi.fn(async () => {
      const nextHeadline =
        queuedHeadlines.shift() ?? 'Unexpected Extra AI Call';
      return Response.json({
        model: 'llama3.2:latest',
        choices: [
          {
            finish_reason: 'stop',
            message: { content: makeBriefingJson(nextHeadline) },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      process.env.APP_SECRET = secretA;
      const creds = encrypt(
        JSON.stringify({ apiKey: 'digest-provider-token' }),
      );
      db.prepare(
        `INSERT INTO provider_configs
           (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-digest-guard', 'custom', 'llama3.2:latest', ?, ?, 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
      ).run(creds.encrypted, creds.nonce, now, now);
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now);

      const initial7d = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(initial7d.aiEnabled).toBe(true);
      expect(initial7d.aiGenerated).toBe(true);
      expect(initial7d.headline).toBe('Preserved 7-Day AI Briefing');

      const initial3d = await getWeeklyDigestArticles({ now, windowDays: 3 });
      expect(initial3d.aiGenerated).toBe(true);
      expect(initial3d.headline).toBe('Preserved 3-Day AI Briefing');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Ensure an unreadable secret cannot overwrite either #396 mode slot.
      const addModeSlots = (key: string, generatedAt: number) => {
        const row = db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .get(key) as { value: string };
        const cache = JSON.parse(row.value) as {
          signature: string;
          raw: Record<string, unknown>;
        } & Record<string, unknown>;
        cache.fallbackRetry = {
          signature: `${cache.signature}-retry`,
          generatedAt,
          raw: cache.raw,
          articleIds: ['bg-1'],
          revision: 0,
          aiConfigRevision: 'config-revision',
        };
        cache.heuristicCache = {
          signature: `${cache.signature}-heuristic`,
          generatedAt,
          raw: cache.raw,
          articleIds: ['bg-1'],
          clusters: [],
          deduplicatedArticles: 1,
          revision: 0,
        };
        db.prepare('UPDATE app_settings SET value = ? WHERE key = ?').run(
          JSON.stringify(cache),
          key,
        );
      };
      addModeSlots('weekly_digest_cache', now + 1_000);
      addModeSlots('weekly_digest_cache:3', now + 1_000);
      fetchMock.mockClear();

      const snapshotSettings = () =>
        db
          .prepare(
            `SELECT key, value, updated_at
             FROM app_settings
             WHERE key = 'calm_daily_briefing_history'
                OR key = 'weekly_digest_cache'
                OR key LIKE 'weekly_digest_cache:%'
             ORDER BY key ASC`,
          )
          .all();

      const beforeMismatch = snapshotSettings();
      expect(beforeMismatch).toHaveLength(3);

      // Simulate operator opening /digest during post-restore verification while APP_SECRET mismatches
      process.env.APP_SECRET = secretB;

      // Same window, forceRefresh, shifted window with new article, scoped window, and empty category window
      const mismatchSameWindow = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
      });
      expect(mismatchSameWindow.aiEnabled).toBe(false);
      expect(mismatchSameWindow.aiGenerated).toBe(false);
      expect(mismatchSameWindow.synthesisStatus).toBe('heuristic');

      const mismatchForceRefresh = await getWeeklyDigestArticles({
        now: now + 30_000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(mismatchForceRefresh.aiGenerated).toBe(false);

      const shiftedNow = now + 2 * dayMs;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, content, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
         VALUES
           ('bg-2', 'feed-briefing-guard', 'https://briefing-guard.example/2', 'Post-Shift Story During Mismatch', 'Arrived while APP_SECRET mismatched.', '<p>Arrived while APP_SECRET mismatched.</p>', ?, ?, 88, 88, ?, ?)`,
      ).run(shiftedNow - 10_000, shiftedNow - 10_000, shiftedNow, shiftedNow);

      const mismatchShiftedWindow = await getWeeklyDigestArticles({
        now: shiftedNow,
        windowDays: 7,
      });
      expect(mismatchShiftedWindow.aiEnabled).toBe(false);
      expect(mismatchShiftedWindow.aiGenerated).toBe(false);

      const mismatchScoped = await getWeeklyDigestArticles({
        now: shiftedNow,
        windowDays: 3,
      });
      expect(mismatchScoped.aiGenerated).toBe(false);

      const mismatchEmpty = await getWeeklyDigestArticles({
        now: shiftedNow,
        windowDays: 7,
        category: 'Unpopulated',
      });
      expect(mismatchEmpty.synthesisStatus).toBe('empty');

      expect(fetchMock).not.toHaveBeenCalled();
      expect(snapshotSettings()).toEqual(beforeMismatch);

      // Remove post-shift article and restore secretA: original cached 7-day AI briefing is served intact without AI calls
      db.prepare("DELETE FROM articles WHERE id = 'bg-2'").run();
      process.env.APP_SECRET = secretA;
      const restoredHit = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(restoredHit.cacheHit).toBe(true);
      expect(restoredHit.aiEnabled).toBe(true);
      expect(restoredHit.aiGenerated).toBe(true);
      expect(restoredHit.headline).toBe('Preserved 7-Day AI Briefing');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });

  it('allows manual forceRefresh AI synthesis when ai_enabled is false and active credentials exist while keeping non-refresh loads heuristic', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-manual-digest', 'https://manual-digest.example/rss', 'Manual Digest Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES
         ('md-1', 'feed-manual-digest', 'https://manual-digest.example/1', 'Manual Briefing Story', 'Summary for manual refresh.', '<p>Detailed content for manual briefing refresh.</p>', ?, ?, 85, 85, ?, ?)`,
    ).run(now - 3600_000, now - 3600_000, now, now);

    const creds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'sk-manual-digest-key' }),
    );
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-manual-digest', 'openai', 'gpt-4o-mini', ?, ?, 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);

    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                headline: 'Manual AI Briefing While Paused',
                summary: 'Synthesized on explicit refresh.',
                takeaways: [
                  'Manual refresh succeeded while background AI is paused.',
                ],
                themes: [
                  {
                    name: 'Systems',
                    summary: 'Key manual refresh theme.',
                    articleIds: ['md-1'],
                  },
                ],
                topSignal: [{ articleId: 'md-1', reason: 'Top signal story.' }],
                worthYourTime: [],
                whatChanged: [],
                uncertainty: [],
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    // Non-refresh load stays heuristic and does not call AI provider
    const passiveResult = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: false,
    });
    expect(passiveResult.aiGenerated).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Explicit forceRefresh executes AI synthesis with active credentials
    const manualRefresh = await getWeeklyDigestArticles({
      now: now + 1000,
      windowDays: 7,
      forceRefresh: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(manualRefresh.aiGenerated).toBe(true);
    expect(manualRefresh.headline).toBe('Manual AI Briefing While Paused');
  });

  it('skips fallback cache and history writes during active provider cooldown and resumes AI immediately after cooldown expires', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'sk-cooldown-recovery-test' }),
    );

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cooldown-cfg',
      'openai',
      'gpt-4o-mini',
      'https://1.1.1.1/v1',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'cooldown-feed',
      'https://example.com/cooldown.xml',
      'Cooldown Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at,
          heuristic_score, combined_score, categories, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 86, 86, '["systems"]', ?, ?)`,
    ).run(
      'cd-1',
      'cooldown-feed',
      'https://example.com/cd-1',
      'Cooldown Recovery Story',
      'Verifies AI resumes immediately after a 60-second provider cooldown.',
      now - 2_000,
      now - 2_000,
      now,
      now,
    );

    const completeChat = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        headline: 'AI Resumed After Cooldown',
        summary: 'Synthesis ran immediately after cooldown expiration.',
        takeaways: ['Cooldown fallback did not write fallbackRetry.'],
        themes: [
          {
            name: 'Systems',
            summary: 'Recovery theme.',
            articleIds: ['cd-1'],
          },
        ],
        topSignal: [
          {
            articleId: 'cd-1',
            reason: 'Recovered after 60-second cooldown.',
            status: 'new',
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      }),
      finishReason: 'stop',
    });
    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockResolvedValue({
        completeChatWithMeta: completeChat,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >);

    const countPersistedDigestRows = () =>
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key = 'calm_daily_briefing_history'",
          )
          .get() as { count: number }
      ).count;

    // 1. Active 60s cooldown before getConfiguredAiClient skips AI and writes neither cache nor history
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('provider_cooldown_ai_process', ?, ?)",
    ).run(String(now + 60_000), now);

    const duringCooldown = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: false,
    });
    expect(duringCooldown.aiEnabled).toBe(true);
    expect(duringCooldown.aiGenerated).toBe(false);
    expect(duringCooldown.cacheHit).toBe(false);
    expect(clientSpy).not.toHaveBeenCalled();
    expect(completeChat).not.toHaveBeenCalled();
    expect(countPersistedDigestRows()).toBe(0);

    // 2. Immediately after the 60s cooldown expires (well before 5-minute FALLBACK_CACHE_RETRY_MS), AI synthesis resumes
    const afterCooldown = await getWeeklyDigestArticles({
      now: now + 60_001,
      windowDays: 7,
      forceRefresh: false,
    });
    expect(clientSpy).toHaveBeenCalledTimes(1);
    expect(completeChat).toHaveBeenCalledTimes(1);
    expect(afterCooldown.aiGenerated).toBe(true);
    expect(afterCooldown.headline).toBe('AI Resumed After Cooldown');

    // 3. Edge case: cooldown starts between getConfiguredAiClient and buildWeeklyDigestRaw
    db.prepare(
      "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key = 'calm_daily_briefing_history' OR key = 'provider_cooldown_ai_process'",
    ).run();
    clientSpy.mockClear();
    completeChat.mockClear();

    const raceNow = now + 120_000;
    clientSpy.mockImplementationOnce(async () => {
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('provider_cooldown_ai_process', ?, ?)",
      ).run(String(raceNow + 60_000), raceNow);
      return {
        completeChatWithMeta: completeChat,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >;
    });

    const racedFallback = await getWeeklyDigestArticles({
      now: raceNow,
      windowDays: 7,
      forceRefresh: false,
    });
    expect(clientSpy).toHaveBeenCalledTimes(1);
    expect(completeChat).not.toHaveBeenCalled();
    expect(racedFallback.aiEnabled).toBe(true);
    expect(racedFallback.aiGenerated).toBe(false);
    expect(countPersistedDigestRows()).toBe(0);

    const recoveredAfterRace = await getWeeklyDigestArticles({
      now: raceNow + 60_001,
      windowDays: 7,
      forceRefresh: false,
    });
    expect(clientSpy).toHaveBeenCalledTimes(2);
    expect(completeChat).toHaveBeenCalledTimes(1);
    expect(recoveredAfterRace.aiGenerated).toBe(true);
    expect(recoveredAfterRace.headline).toBe('AI Resumed After Cooldown');
  });

  it('falls back to preserved AI offline when no heuristic slot exists, orders by active AI mode, and preserves AI precedence on same-signature snapshots', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getCachedOfflineDigests, getInitialDigestPageData } =
      await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 6, 18, 0, 0);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-mode-order', 'https://mode-order.example/rss', 'Mode Order Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO provider_configs
         (id, provider_id, model_id, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-mode-order', 'openai', 'gpt-4o-mini', 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES
         ('mo-1', 'feed-mode-order', 'https://mode-order.example/1', 'Mode Story 1', 'First mode story.', '<p>Mode story 1 content.</p>', ?, ?, 90, 90, ?, ?),
         ('mo-2', 'feed-mode-order', 'https://mode-order.example/2', 'Mode Story 2', 'Second mode story.', '<p>Mode story 2 content.</p>', ?, ?, 80, 80, ?, ?)`,
    ).run(
      now - 3600_000,
      now - 3600_000,
      now,
      now,
      now - 7200_000,
      now - 7200_000,
      now,
      now,
    );

    // 14d window has ONLY a preserved AI slot (no heuristicCache)
    const aiOnly14d = {
      signature: 'sig-14d-ai-only',
      generatedAt: now,
      windowDays: 14,
      articleIds: ['mo-1', 'mo-2'],
      source: 'ai',
      raw: {
        headline: '14d Preserved AI Only',
        summary: 'Preserved AI briefing for 14d window.',
        takeaways: ['14d AI takeaway.'],
        themes: [
          { name: 'Systems', summary: 'Systems theme.', articleIds: ['mo-1'] },
        ],
        topSignal: [{ articleId: 'mo-1', reason: '14d AI pick.' }],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    };

    // 7d window has BOTH preserved AI and nested heuristicCache sharing the exact same signature
    const dual7dSameSig = {
      signature: 'sig-shared-same',
      generatedAt: now - 1_000,
      windowDays: 7,
      articleIds: ['mo-1', 'mo-2'],
      source: 'ai',
      raw: {
        headline: '7d Shared Signature AI',
        summary: 'AI slot with shared signature.',
        takeaways: ['AI takeaway.'],
        themes: [
          { name: 'Systems', summary: 'AI theme.', articleIds: ['mo-1'] },
        ],
        topSignal: [{ articleId: 'mo-1', reason: 'AI lead.' }],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
      heuristicCache: {
        signature: 'sig-shared-same',
        generatedAt: now - 500,
        articleIds: ['mo-1', 'mo-2'],
        raw: {
          headline: '7d Shared Signature Heuristic',
          summary: 'Heuristic slot with shared signature.',
          takeaways: ['Heuristic takeaway.'],
          themes: [
            {
              name: 'Systems',
              summary: 'Heuristic theme.',
              articleIds: ['mo-2'],
            },
          ],
          topSignal: [{ articleId: 'mo-2', reason: 'Heuristic lead.' }],
          worthYourTime: [],
          whatChanged: [],
          uncertainty: [],
        },
      },
    };

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('weekly_digest_cache:14', ?, ?)",
    ).run(JSON.stringify(aiOnly14d), now);
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('weekly_digest_cache', ?, ?)",
    ).run(JSON.stringify(dual7dSameSig), now - 500);

    // Pause AI: offline bundle prefers heuristic 7d before AI-only 14d, while keeping 14d populated via AI fallback
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);
    const pausedOffline = getCachedOfflineDigests(8, { now: now + 1_000 });
    expect(pausedOffline.map((d) => d.id)).toEqual([
      'briefing-7',
      'briefing-14',
    ]);
    expect(
      (
        pausedOffline[0]?.payload as {
          headline?: string;
          aiGenerated?: boolean;
        }
      ).headline,
    ).toBe('7d Shared Signature Heuristic');
    expect(
      (pausedOffline[0]?.payload as { aiGenerated?: boolean }).aiGenerated,
    ).toBe(false);
    expect(
      (
        pausedOffline[1]?.payload as {
          headline?: string;
          aiGenerated?: boolean;
        }
      ).headline,
    ).toBe('14d Preserved AI Only');
    expect(
      (pausedOffline[1]?.payload as { aiGenerated?: boolean }).aiGenerated,
    ).toBe(true);

    // Same-signature snapshot lookup preserves AI precedence when both slots match the exact same signature
    expect(
      getInitialDigestPageData({
        windowDays: 7,
        forceRefresh: false,
        signature: 'sig-shared-same',
      }),
    ).toMatchObject({
      headline: '7d Shared Signature AI',
      aiGenerated: true,
    });

    // Resume AI: offline bundle switches 7d back to AI without stale memo hit and orders newer 14d AI first
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now + 2_000);
    const resumedOffline = getCachedOfflineDigests(8, { now: now + 3_000 });
    expect(resumedOffline.map((d) => d.id)).toEqual([
      'briefing-14',
      'briefing-7',
    ]);
    expect(
      (
        resumedOffline[1]?.payload as {
          headline?: string;
          aiGenerated?: boolean;
        }
      ).headline,
    ).toBe('7d Shared Signature AI');
    expect(
      (resumedOffline[1]?.payload as { aiGenerated?: boolean }).aiGenerated,
    ).toBe(true);
  });

  it('passes 4096 max tokens to completeChatWithMeta for reasoning models and 1400 for non-reasoning models', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 10, 10, 0, 0);

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cap-cfg',
      'custom',
      'o4-mini',
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-cap', 'https://example.com/cap.xml', 'Cap Feed', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('cap-art-1', 'feed-cap', 'https://example.com/cap-1', 'Reasoning Token Budget', 'Ensures reasoning models have room to emit JSON.', 0, ?, ?, 90, 90, ?, ?)`,
    ).run(now - 2_000, now - 2_000, now, now);

    const makeValidJson = (headline: string) =>
      JSON.stringify({
        headline,
        summary: 'Valid digest synthesis.',
        takeaways: ['Takeaway one.'],
        themes: [
          {
            name: 'AI',
            summary: 'Reasoning budgets.',
            articleIds: ['cap-art-1'],
          },
        ],
        topSignal: [{ articleId: 'cap-art-1', reason: 'Key story.' }],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      });

    const reasoningComplete = vi.fn(async () => ({
      text: makeValidJson('Reasoning Briefing'),
      model: 'o4-mini',
      finishReason: 'stop',
    }));
    const standardComplete = vi.fn(async () => ({
      text: makeValidJson('Standard Briefing'),
      model: 'gpt-4o-mini',
      finishReason: 'stop',
    }));

    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockResolvedValueOnce({
        isReasoning: true,
        completeChatWithMeta: reasoningComplete,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >)
      .mockResolvedValueOnce({
        isReasoning: false,
        completeChatWithMeta: standardComplete,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >);

    try {
      const reasoningResult = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(reasoningResult.aiGenerated).toBe(true);
      expect(reasoningResult.headline).toBe('Reasoning Briefing');
      expect(reasoningComplete).toHaveBeenCalledTimes(1);
      expect(reasoningComplete).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        4096,
        expect.objectContaining({ jsonMode: true }),
      );

      const standardResult = await getWeeklyDigestArticles({
        now: now + 1_000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(standardResult.aiGenerated).toBe(true);
      expect(standardResult.headline).toBe('Standard Briefing');
      expect(standardComplete).toHaveBeenCalledTimes(1);
      expect(standardComplete).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        1400,
        expect.objectContaining({ jsonMode: true }),
      );
    } finally {
      clientSpy.mockRestore();
    }
  });

  it('logs a truncation warning, applies bounded cooldown backoff on finishReason length, prevents 5-minute retries, and clears immediately on config revision change', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { AiTruncationError } = await import('#lib/server/ai/client.ts');
    const {
      AI_DIGEST_COOLDOWN_TYPE,
      AI_PROCESS_JOB_TYPE,
      getProviderCooldown,
    } = await import('#lib/server/feed/job-queue.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'trunc-cfg',
      'custom',
      'deepseek-reasoner',
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-trunc',
      'https://example.com/trunc.xml',
      'Trunc Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('trunc-art-1', 'feed-trunc', 'https://example.com/trunc-1', 'Long Digest Input', 'Triggers truncated JSON output.', 0, ?, ?, 90, 90, ?, ?)`,
    ).run(now - 2_000, now - 2_000, now, now);

    const validJson = JSON.stringify({
      headline: 'Recovered After Model Switch',
      summary: 'Full valid briefing after switching models.',
      takeaways: ['Recovered cleanly.'],
      themes: [
        {
          name: 'Recovery',
          summary: 'Clean synthesis.',
          articleIds: ['trunc-art-1'],
        },
      ],
      topSignal: [{ articleId: 'trunc-art-1', reason: 'Lead story.' }],
      worthYourTime: [],
      whatChanged: [],
      uncertainty: [],
    });

    const completeChatWithMeta = vi
      .fn()
      // 1. Partial JSON with finishReason: 'length'
      .mockResolvedValueOnce({
        text: '{"headline":"Cut off mid-stream","summary":"incomplete',
        model: 'deepseek-reasoner',
        finishReason: 'length',
      })
      // 2. Recovered response after config change clears cooldown
      .mockResolvedValueOnce({
        text: validJson,
        model: 'gpt-4o-mini',
        finishReason: 'stop',
      })
      // 3. Direct AiTruncationError thrown by completeChatWithMeta
      .mockRejectedValueOnce(
        new AiTruncationError(
          'AI provider returned no final message content; reasoning consumed the output limit',
        ),
      )
      // 4. Stale mid-flight truncation after config revision advances must NOT set cooldown
      .mockImplementationOnce(async () => {
        db.prepare(
          'UPDATE provider_configs SET model_id = ? WHERE enabled = 1',
        ).run('claude-sonnet');
        advanceAiConfigRevision(now + 40 * 60 * 1000, db);
        return {
          text: '{"headline":"Stale truncated',
          model: 'deepseek-reasoner',
          finishReason: 'length',
        };
      });

    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockResolvedValue({
        isReasoning: true,
        completeChatWithMeta,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // 1. Partial JSON with finishReason === 'length' logs warning, sets 15m digest cooldown, leaves ai_process unset, and returns fallback
      const truncated = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(truncated.aiGenerated).toBe(false);
      expect(truncated.synthesisStatus).toBe('fallback');
      expect(completeChatWithMeta).toHaveBeenCalledTimes(1);
      expect(completeChatWithMeta.mock.calls[0]?.[2]).toBe(4096);
      expect(
        warnSpy.mock.calls.some(
          (args) =>
            typeof args[0] === 'string' &&
            args[0].includes('truncated') &&
            typeof args[1] === 'object' &&
            args[1] !== null &&
            (args[1] as { model?: string; finishReason?: string }).model ===
              'deepseek-reasoner' &&
            (args[1] as { finishReason?: string }).finishReason === 'length',
        ),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some((args) => args[1] instanceof AiTruncationError),
      ).toBe(true);

      const cooldownDue = getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now);
      expect(cooldownDue).toBe(now + 15 * 60 * 1000);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(0);

      // 2. Five minutes later (past FALLBACK_CACHE_RETRY_MS = 5m), digest cooldown still prevents another AI attempt
      const fiveMinLater = now + 5 * 60 * 1000 + 1;
      const blockedAtFiveMin = await getWeeklyDigestArticles({
        now: fiveMinLater,
        windowDays: 7,
        forceRefresh: false,
      });
      expect(blockedAtFiveMin.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(1);

      // 3. Changing model / advancing AI config revision immediately clears the digest cooldown
      const switchNow = now + 6 * 60 * 1000;
      db.prepare(
        'UPDATE provider_configs SET model_id = ? WHERE enabled = 1',
      ).run('gpt-4o-mini');
      advanceAiConfigRevision(switchNow, db);
      expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, switchNow)).toBe(
        0,
      );
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, switchNow)).toBe(0);

      const recovered = await getWeeklyDigestArticles({
        now: switchNow,
        windowDays: 7,
        forceRefresh: false,
      });
      expect(recovered.aiGenerated).toBe(true);
      expect(recovered.headline).toBe('Recovered After Model Switch');
      expect(completeChatWithMeta).toHaveBeenCalledTimes(2);

      // 4. Direct AiTruncationError from completeChatWithMeta also triggers 15m digest cooldown and blocks 5m retry
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%'",
      ).run();
      const directTruncNow = now + 10 * 60 * 1000;
      const directTruncFallback = await getWeeklyDigestArticles({
        now: directTruncNow,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(directTruncFallback.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(3);
      expect(
        getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, directTruncNow),
      ).toBe(directTruncNow + 15 * 60 * 1000);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, directTruncNow)).toBe(
        0,
      );

      const blockedAfterDirectTrunc = await getWeeklyDigestArticles({
        now: directTruncNow + 5 * 60 * 1000 + 1,
        windowDays: 7,
        forceRefresh: false,
      });
      expect(blockedAfterDirectTrunc.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(3);

      // 5. After 15m cooldown expires, stale mid-flight truncation after config revision change must NOT poison cooldown
      const afterExpiryNow = directTruncNow + 15 * 60 * 1000 + 1;
      const staleTrunc = await getWeeklyDigestArticles({
        now: afterExpiryNow,
        windowDays: 7,
        forceRefresh: false,
      });
      expect(staleTrunc.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(4);
      expect(
        getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, afterExpiryNow),
      ).toBe(0);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, afterExpiryNow)).toBe(
        0,
      );
    } finally {
      warnSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it('isolates unparseable JSON backoff to provider_cooldown_ai_digest while keeping HTTP 429 on provider_cooldown_ai_process', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const {
      AI_DIGEST_COOLDOWN_TYPE,
      AI_PROCESS_JOB_TYPE,
      getProviderCooldown,
    } = await import('#lib/server/feed/job-queue.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 10, 14, 0, 0);

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'malformed-cfg',
      'custom',
      'gpt-4o-mini',
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-malformed',
      'https://example.com/malformed.xml',
      'Malformed Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('malformed-art-1', 'feed-malformed', 'https://example.com/malformed-1', 'Digest Story', 'Summary text.', 0, ?, ?, 90, 90, ?, ?)`,
    ).run(now - 2_000, now - 2_000, now, now);

    const retryAt429 = now + 20 * 60 * 1000;
    const completeChatWithMeta = vi
      .fn()
      .mockResolvedValueOnce({
        text: 'Here is your weekly digest in plain prose without JSON.',
        model: 'gpt-4o-mini',
        finishReason: 'stop',
      })
      .mockRejectedValueOnce(
        new ProviderHttpError('Rate limited', 429, retryAt429),
      );

    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockResolvedValue({
        isReasoning: false,
        completeChatWithMeta,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // 1. Unparseable JSON sets provider_cooldown_ai_digest and leaves provider_cooldown_ai_process unset
      const malformed = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(malformed.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(1);
      expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(
        now + 15 * 60 * 1000,
      );
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, now)).toBe(0);

      // Subsequent digest call during the 15m digest backoff skips AI synthesis
      const skippedDuringDigestCooldown = await getWeeklyDigestArticles({
        now: now + 6 * 60 * 1000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(skippedDuringDigestCooldown.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(1);

      // 2. Advancing config revision clears digest cooldown; HTTP 429 still writes provider_cooldown_ai_process
      const rateLimitNow = now + 7 * 60 * 1000;
      advanceAiConfigRevision(rateLimitNow, db);
      expect(
        getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, rateLimitNow),
      ).toBe(0);

      const rateLimited = await getWeeklyDigestArticles({
        now: rateLimitNow,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(rateLimited.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(2);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, rateLimitNow)).toBe(
        retryAt429,
      );
      expect(
        getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, rateLimitNow),
      ).toBe(0);

      // Digest also respects provider_cooldown_ai_process
      const skippedDuringGlobalCooldown = await getWeeklyDigestArticles({
        now: rateLimitNow + 60_000,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(skippedDuringGlobalCooldown.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it('logs truncation warning, throws AiTruncationError, and applies 15-minute cooldown when truncated digest JSON contains a balanced nested topSignal story', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { AiTruncationError } = await import('#lib/server/ai/client.ts');
    const { AI_DIGEST_COOLDOWN_TYPE, getProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');
    const { extractDigestJson, getWeeklyDigestArticles } =
      await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 10, 14, 0, 0);

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'trunc-nested-cfg',
      'custom',
      'deepseek-reasoner',
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-trunc-nested',
      'https://example.com/trunc-nested.xml',
      'Trunc Nested Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, read, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES ('trunc-nested-art-1', 'feed-trunc-nested', 'https://example.com/trunc-nested-1', 'Nested Object Digest Input', 'Triggers truncated JSON containing a balanced nested story.', 0, ?, ?, 90, 90, ?, ?)`,
    ).run(now - 2_000, now - 2_000, now, now);

    const truncatedNestedJson =
      '{"headline":"Truncated after nested story","summary":"Cut off mid-stream","topSignal":[{"articleId":"trunc-nested-art-1","reason":"Balanced nested story object."}],"themes":[{"name":"Incomplete';
    expect(extractDigestJson(truncatedNestedJson)).toEqual({
      articleId: 'trunc-nested-art-1',
      reason: 'Balanced nested story object.',
    });

    const completeChatWithMeta = vi
      .fn()
      // 1. Complete response whose JSON fails briefing normalization keeps fallback without cooldown
      .mockResolvedValueOnce({
        text: JSON.stringify({
          articleId: 'trunc-nested-art-1',
          reason: 'Not a full briefing envelope.',
        }),
        model: 'deepseek-reasoner',
        finishReason: 'stop',
      })
      // 2. Truncated response with a balanced nested topSignal object must log, throw AiTruncationError, and set cooldown
      .mockResolvedValueOnce({
        text: truncatedNestedJson,
        model: 'deepseek-reasoner',
        finishReason: 'length',
      });

    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockResolvedValue({
        isReasoning: true,
        completeChatWithMeta,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // 1. Non-truncated schema mismatch falls back without truncation warning or cooldown
      const invalidComplete = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(invalidComplete.aiGenerated).toBe(false);
      expect(invalidComplete.synthesisStatus).toBe('fallback');
      expect(completeChatWithMeta).toHaveBeenCalledTimes(1);
      expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(0);
      expect(
        warnSpy.mock.calls.some(
          (args) =>
            typeof args[0] === 'string' && args[0].includes('truncated'),
        ),
      ).toBe(false);

      // 2. Truncated response with balanced nested story object logs warning, throws AiTruncationError, and sets 15m cooldown
      const truncNow = now + 60 * 1000;
      const truncated = await getWeeklyDigestArticles({
        now: truncNow,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(truncated.aiGenerated).toBe(false);
      expect(truncated.synthesisStatus).toBe('fallback');
      expect(completeChatWithMeta).toHaveBeenCalledTimes(2);
      expect(
        warnSpy.mock.calls.some(
          (args) =>
            args[0] ===
              '[digest] AI briefing response truncated at output token limit' &&
            typeof args[1] === 'object' &&
            args[1] !== null &&
            (args[1] as { model?: string; finishReason?: string }).model ===
              'deepseek-reasoner' &&
            (args[1] as { finishReason?: string }).finishReason === 'length',
        ),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some((args) => args[1] instanceof AiTruncationError),
      ).toBe(true);
      expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, truncNow)).toBe(
        truncNow + 15 * 60 * 1000,
      );

      // 3. Past FALLBACK_CACHE_RETRY_MS (5m), cooldown still blocks another AI attempt
      const fiveMinLater = truncNow + 5 * 60 * 1000 + 1;
      const blockedAtFiveMin = await getWeeklyDigestArticles({
        now: fiveMinLater,
        windowDays: 7,
        forceRefresh: false,
      });
      expect(blockedAtFiveMin.aiGenerated).toBe(false);
      expect(completeChatWithMeta).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      clientSpy.mockRestore();
    }
  });

  it('excludes actively snoozed articles from LLM prompts, live/cached digests, hydrated snapshots, and digest neighbors until expired or unsnoozed', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { getCachedDigestNeighbors, getWeeklyDigestArticles } =
      await import('./digest');
    const db = getDb();
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'snooze-digest-cfg',
      'custom',
      'gpt-4o-mini',
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-snooze-digest',
      'https://example.com/snooze-digest.xml',
      'Snooze Digest Feed',
      'Tech',
      now,
      now,
    );

    const insertArticle = (
      id: string,
      title: string,
      score: number,
      snoozedUntil: number | null,
    ) => {
      const publishedAt = now - 2 * hourMs;
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, read, saved, hidden, snoozed_until, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
         VALUES (?, 'feed-snooze-digest', ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        `https://example.com/${id}`,
        title,
        `Summary for ${title}`,
        snoozedUntil,
        publishedAt,
        publishedAt,
        score,
        score,
        now,
        now,
      );
    };

    insertArticle('art-top', 'Top Visible Story', 95, null);
    insertArticle(
      'art-snoozed',
      'Snoozed Story Should Hide',
      90,
      now + 24 * hourMs,
    );
    insertArticle('art-expired', 'Expired Snooze Story', 85, now);
    insertArticle('art-bottom', 'Bottom Visible Story', 80, null);

    const capturedPrompts: string[] = [];
    const completeChatWithMeta = vi.fn(
      async (_systemPrompt: string, userPrompt: string) => {
        capturedPrompts.push(userPrompt);
        const includeSnoozed = userPrompt.includes('art-snoozed');
        const storyIds = includeSnoozed
          ? ['art-top', 'art-snoozed', 'art-expired', 'art-bottom']
          : ['art-top', 'art-expired', 'art-bottom'];
        return {
          text: JSON.stringify({
            headline: 'Weekly Digest',
            summary: 'Digest summary.',
            takeaways: ['Key updates this week.'],
            topSignal: storyIds.map((articleId) => ({
              articleId,
              reason: `Reason for ${articleId}.`,
              status: 'new',
            })),
            worthYourTime: [],
            whatChanged: [],
            uncertainty: [],
            themes: [
              {
                name: 'Updates',
                summary: 'Key updates.',
                articleIds: storyIds,
              },
            ],
          }),
          model: 'gpt-4o-mini',
          finishReason: 'stop',
        };
      },
    );

    const clientSpy = vi
      .spyOn(aiRuntime, 'getConfiguredAiClient')
      .mockResolvedValue({
        isReasoning: false,
        completeChatWithMeta,
      } as unknown as Awaited<
        ReturnType<typeof aiRuntime.getConfiguredAiClient>
      >);

    try {
      // 1. Live global digest excludes actively snoozed article from LLM prompt and topStories,
      //    while keeping expired (snoozed_until === now) and unsnoozed articles.
      const liveGlobal = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(liveGlobal.aiGenerated).toBe(true);
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0]).not.toContain('art-snoozed');
      expect(capturedPrompts[0]).not.toContain('Snoozed Story Should Hide');
      expect(capturedPrompts[0]).toContain('art-top');
      expect(capturedPrompts[0]).toContain('art-expired');
      expect(capturedPrompts[0]).toContain('art-bottom');
      expect(liveGlobal.topStories.map((story) => story.article.id)).toEqual([
        'art-top',
        'art-expired',
        'art-bottom',
      ]);

      // Cached global digest also excludes the snoozed article.
      const cachedGlobal = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
      });
      expect(cachedGlobal.cacheHit).toBe(true);
      expect(cachedGlobal.topStories.map((story) => story.article.id)).toEqual([
        'art-top',
        'art-expired',
        'art-bottom',
      ]);

      // 2. Scoped (feed and category) digests also exclude the actively snoozed article.
      const scopedFeed = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        feedId: 'feed-snooze-digest',
        forceRefresh: true,
      });
      expect(scopedFeed.topStories.map((story) => story.article.id)).toEqual([
        'art-top',
        'art-expired',
        'art-bottom',
      ]);
      expect(capturedPrompts[1]).not.toContain('art-snoozed');

      const scopedCategory = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        category: 'Tech',
        forceRefresh: true,
      });
      expect(
        scopedCategory.topStories.map((story) => story.article.id),
      ).toEqual(['art-top', 'art-expired', 'art-bottom']);
      expect(capturedPrompts[2]).not.toContain('art-snoozed');

      // 3. Cached digest neighbors skip actively snoozed articles in both global and scoped caches.
      expect(getCachedDigestNeighbors('art-top', 7)).toEqual({
        previous: null,
        next: 'art-expired',
      });
      expect(getCachedDigestNeighbors('art-expired', 7)).toEqual({
        previous: 'art-top',
        next: 'art-bottom',
      });
      expect(
        getCachedDigestNeighbors('art-top', {
          windowDays: 7,
          feedId: 'feed-snooze-digest',
        }),
      ).toEqual({
        previous: null,
        next: 'art-expired',
      });
      expect(
        getCachedDigestNeighbors('art-top', {
          windowDays: 7,
          category: 'Tech',
        }),
      ).toEqual({
        previous: null,
        next: 'art-expired',
      });

      // 4. Snoozing an article AFTER snapshot creation removes it immediately from snapshot hydration
      //    and from cached digest neighbors.
      db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
        Date.now() + 24 * hourMs,
        'art-expired',
      );
      const hydratedAfterSnooze = await getWeeklyDigestArticles({
        windowDays: 7,
        signature: liveGlobal.signature,
      });
      expect(
        hydratedAfterSnooze.topStories.map((story) => story.article.id),
      ).toEqual(['art-top', 'art-bottom']);
      expect(getCachedDigestNeighbors('art-top', 7)).toEqual({
        previous: null,
        next: 'art-bottom',
      });

      // The offline pack is hydrated by a separate loader and must agree.
      const { getCachedOfflineDigests } = await import('./digest');
      const offline = JSON.stringify(getCachedOfflineDigests(8));
      expect(offline).toContain('art-top');
      expect(offline).not.toContain('art-expired');

      // Snoozing the article being read keeps its neighbors reachable.
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('open-snoozed', 'art-expired', 'open', ?, '{}')`,
      ).run(now - 1000);
      expect(getCachedDigestNeighbors('art-expired', 7)).toEqual({
        previous: 'art-top',
        next: 'art-bottom',
      });

      // 5. Unsnoozing art-expired and letting art-snoozed expire brings both back in snapshots,
      //    live digests, and digest neighbors.
      db.prepare('UPDATE articles SET snoozed_until = NULL WHERE id = ?').run(
        'art-expired',
      );
      const hydratedAfterUnsnooze = await getWeeklyDigestArticles({
        windowDays: 7,
        signature: liveGlobal.signature,
      });
      expect(
        hydratedAfterUnsnooze.topStories.map((story) => story.article.id),
      ).toEqual(['art-top', 'art-expired', 'art-bottom']);

      const laterNow = now + 25 * hourMs;
      db.prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?').run(
        now - 1000,
        'art-snoozed',
      );
      const liveAfterExpiry = await getWeeklyDigestArticles({
        now: laterNow,
        windowDays: 7,
        forceRefresh: true,
      });
      expect(capturedPrompts[3]).toContain('art-snoozed');
      expect(
        liveAfterExpiry.topStories.map((story) => story.article.id),
      ).toEqual(['art-top', 'art-snoozed', 'art-expired', 'art-bottom']);
      expect(getCachedDigestNeighbors('art-top', 7)).toEqual({
        previous: null,
        next: 'art-snoozed',
      });
      expect(getCachedDigestNeighbors('art-snoozed', 7)).toEqual({
        previous: 'art-top',
        next: 'art-expired',
      });
    } finally {
      clientSpy.mockRestore();
    }
  });

  it('excludes paused feeds, cleared articles, and excluded feedback states from getCachedOfflineDigests while keeping pure hide_on_open read items and accurate inclusionCounts', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getCachedOfflineDigests, getWeeklyDigestArticles } =
      await import('./digest');
    const db = getDb();
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-offline-active',
      'https://active.example.com/rss',
      'Active Feed',
      'Tech',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-offline-paused',
      'https://paused.example.com/rss',
      'Paused Feed',
      'Tech',
      now,
      now,
    );

    const seed = (
      id: string,
      feedId: string,
      title: string,
      score: number,
      saved = 0,
    ) => {
      db.prepare(
        `INSERT OR REPLACE INTO articles
           (id, feed_id, url, title, summary, hidden, read, saved, thumbs_down, rejected,
            published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?, ?, ?, '["tech"]', ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        title,
        `Summary for ${title}`,
        saved,
        now - 2 * hourMs,
        now - 2 * hourMs,
        score,
        score,
        now,
        now,
      );
    };

    seed(
      'off-visible-unread',
      'feed-offline-active',
      'Visible Unread Story',
      95,
      1,
    );
    seed(
      'off-hide-on-open-read',
      'feed-offline-active',
      'Opened Auto-Hidden Story',
      90,
    );
    seed('off-paused-feed', 'feed-offline-paused', 'Paused Feed Story', 88);
    seed('off-cleared', 'feed-offline-active', 'Cleared Story', 86);
    seed('off-thumbs-down', 'feed-offline-active', 'Thumbs Down Story', 84);
    seed('off-rejected', 'feed-offline-active', 'Rejected Story', 82);
    seed('off-hidden-unread', 'feed-offline-active', 'Hidden Unread Story', 80);
    seed(
      'off-manual-hidden-read',
      'feed-offline-active',
      'Manually Hidden Read Story',
      78,
    );

    // Generate cached digest while all 8 articles are eligible so the snapshot stores all 8 IDs.
    const live = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    expect(live.totalArticles).toBe(8);

    // Mutate feed/article state after snapshot creation.
    db.prepare('UPDATE feeds SET enabled = 0 WHERE id = ?').run(
      'feed-offline-paused',
    );
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now,
      'off-cleared',
    );
    db.prepare('UPDATE articles SET thumbs_down = 1 WHERE id = ?').run(
      'off-thumbs-down',
    );
    db.prepare('UPDATE articles SET rejected = 1 WHERE id = ?').run(
      'off-rejected',
    );
    db.prepare('UPDATE articles SET hidden = 1, read = 0 WHERE id = ?').run(
      'off-hidden-unread',
    );
    db.prepare('UPDATE articles SET hidden = 1, read = 1 WHERE id = ?').run(
      'off-manual-hidden-read',
    );
    db.prepare('UPDATE articles SET hidden = 1, read = 1 WHERE id = ?').run(
      'off-hide-on-open-read',
    );
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run('ui-off-hide-on-open', 'off-hide-on-open-read', now);

    const offlineDigests = getCachedOfflineDigests(8, { now });
    expect(offlineDigests.length).toBeGreaterThanOrEqual(1);
    const payload = offlineDigests[0]!.payload as {
      totalArticles: number;
      totalFeeds: number;
      unreadArticles: number;
      savedArticles: number;
      activeFeeds: Array<{ feedId: string; count: number }>;
      allArticles: Array<{ id: string }>;
      topStories: Array<{ article: { id: string } }>;
      inclusionCounts: {
        windowArticles: number;
        eligibleArticles: number;
        excludedArticles: number;
        excludedThumbsDown: number;
        excludedRejected: number;
        excludedHiddenUnread: number;
        visibleUnread: number;
        hiddenRead: number;
        read: number;
        unread: number;
        saved: number;
      };
    };

    expect(payload.allArticles.map((article) => article.id)).toEqual([
      'off-visible-unread',
      'off-hide-on-open-read',
    ]);
    expect(payload.totalArticles).toBe(2);
    expect(payload.totalFeeds).toBe(1);
    expect(payload.unreadArticles).toBe(1);
    expect(payload.savedArticles).toBe(1);
    expect(payload.activeFeeds).toEqual([
      expect.objectContaining({ feedId: 'feed-offline-active', count: 2 }),
    ]);
    expect(payload.inclusionCounts).toMatchObject({
      windowArticles: 6,
      eligibleArticles: 2,
      excludedArticles: 4,
      excludedThumbsDown: 1,
      excludedRejected: 1,
      excludedHiddenUnread: 2,
      visibleUnread: 1,
      hiddenRead: 1,
      read: 1,
      unread: 1,
      saved: 1,
    });
    const serialized = JSON.stringify(payload);
    for (const excludedId of [
      'off-paused-feed',
      'off-cleared',
      'off-thumbs-down',
      'off-rejected',
      'off-hidden-unread',
      'off-manual-hidden-read',
    ]) {
      expect(serialized).not.toContain(excludedId);
    }

    // When all remaining articles become excluded/cleared, no empty offline digest is emitted.
    db.prepare('UPDATE articles SET cleared_at = ? WHERE id = ?').run(
      now,
      'off-visible-unread',
    );
    db.prepare('UPDATE articles SET thumbs_down = 1 WHERE id = ?').run(
      'off-hide-on-open-read',
    );
    expect(getCachedOfflineDigests(8, { now })).toEqual([]);
  });

  it('excludes snoozed and globally hidden feeds from global cached snapshots across signature, initial page, offline, and neighbor lookups while preserving scoped snapshots and hide_on_open navigation', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      getCachedDigestNeighbors,
      getCachedOfflineDigests,
      getInitialDigestPageData,
      getWeeklyDigestArticles,
    } = await import('./digest');
    const db = getDb();
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;

    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, hide_globally, snoozed_until, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, NULL, ?, ?)',
    ).run(
      'feed-vis-normal',
      'https://normal.example.com/rss',
      'Normal Feed',
      'Engineering',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, hide_globally, snoozed_until, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, NULL, ?, ?)',
    ).run(
      'feed-vis-hidden',
      'https://hidden.example.com/rss',
      'Globally Hidden Feed',
      'Engineering',
      now,
      now,
    );
    db.prepare(
      'INSERT OR REPLACE INTO feeds (id, url, title, category, enabled, hide_globally, snoozed_until, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, NULL, ?, ?)',
    ).run(
      'feed-vis-snoozed',
      'https://snoozed.example.com/rss',
      'Snoozed Feed',
      'Engineering',
      now,
      now,
    );

    const seed = (id: string, feedId: string, title: string, score: number) => {
      db.prepare(
        `INSERT OR REPLACE INTO articles
           (id, feed_id, url, title, summary, hidden, read, saved, thumbs_down, rejected,
            published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, ?, '["engineering"]', ?, ?)`,
      ).run(
        id,
        feedId,
        `https://example.com/${id}`,
        title,
        `Summary for ${title}`,
        now - 2 * hourMs,
        now - 2 * hourMs,
        score,
        score,
        now,
        now,
      );
    };

    seed('vis-normal-top', 'feed-vis-normal', 'Normal Top Story', 96);
    seed(
      'vis-hidden-feed',
      'feed-vis-hidden',
      'Globally Hidden Feed Story',
      94,
    );
    seed('vis-normal-mid', 'feed-vis-normal', 'Normal Opened Story', 92);
    seed('vis-snoozed-feed', 'feed-vis-snoozed', 'Snoozed Feed Story', 90);
    seed('vis-normal-bottom', 'feed-vis-normal', 'Normal Bottom Story', 88);

    // Build global and scoped snapshots before hiding/snoozing feeds.
    const liveGlobal = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });
    const liveCategory = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      category: 'Engineering',
      forceRefresh: true,
    });
    const liveScopedHidden = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      feedId: 'feed-vis-hidden',
      forceRefresh: true,
    });
    const liveScopedSnoozed = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      feedId: 'feed-vis-snoozed',
      forceRefresh: true,
    });

    // Apply global feed visibility restrictions and mark middle story as pure hide_on_open read.
    db.prepare('UPDATE feeds SET hide_globally = 1 WHERE id = ?').run(
      'feed-vis-hidden',
    );
    db.prepare('UPDATE feeds SET snoozed_until = ? WHERE id = ?').run(
      now + 24 * hourMs,
      'feed-vis-snoozed',
    );
    db.prepare('UPDATE articles SET hidden = 1, read = 1 WHERE id = ?').run(
      'vis-normal-mid',
    );
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run('ui-vis-normal-mid', 'vis-normal-mid', now);

    // 1. Global snapshot hydration by signature excludes globally hidden and snoozed feeds.
    const hydratedGlobal = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      signature: liveGlobal.signature,
    });
    expect(hydratedGlobal.allArticles.map((article) => article.id)).toEqual([
      'vis-normal-top',
      'vis-normal-mid',
      'vis-normal-bottom',
    ]);

    // 2. Initial page data hydration for the global snapshot agrees.
    const initialGlobal = getInitialDigestPageData({
      windowDays: 7,
      forceRefresh: false,
      signature: liveGlobal.signature,
    });
    expect('allArticles' in initialGlobal).toBe(true);
    if ('allArticles' in initialGlobal) {
      expect(initialGlobal.allArticles.map((article) => article.id)).toEqual([
        'vis-normal-top',
        'vis-normal-mid',
        'vis-normal-bottom',
      ]);
    }

    // 3. Cached digest neighbors on the global snapshot skip hidden/snoozed feeds while preserving hide_on_open navigation.
    expect(
      getCachedDigestNeighbors('vis-normal-mid', {
        signature: liveGlobal.signature,
        showAll: true,
      }),
    ).toEqual({
      previous: 'vis-normal-top',
      next: 'vis-normal-bottom',
    });

    // 4. Scoped category and feed snapshots remain unfiltered by hide_globally and feed snoozed_until.
    const hydratedCategory = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      signature: liveCategory.signature,
    });
    expect(hydratedCategory.allArticles.map((article) => article.id)).toEqual([
      'vis-normal-top',
      'vis-hidden-feed',
      'vis-normal-mid',
      'vis-snoozed-feed',
      'vis-normal-bottom',
    ]);

    const hydratedScopedHidden = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      signature: liveScopedHidden.signature,
    });
    expect(
      hydratedScopedHidden.allArticles.map((article) => article.id),
    ).toEqual(['vis-hidden-feed']);

    const hydratedScopedSnoozed = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      signature: liveScopedSnoozed.signature,
    });
    expect(
      hydratedScopedSnoozed.allArticles.map((article) => article.id),
    ).toEqual(['vis-snoozed-feed']);

    // 5. Offline cached digests enforce the same global vs scoped feed visibility rules.
    const offlineDigests = getCachedOfflineDigests(8, { now });
    const offlineBySig = new Map(
      offlineDigests.map((item) => [
        (item.payload as { signature?: string }).signature,
        item.payload as { allArticles: Array<{ id: string }> },
      ]),
    );

    expect(
      offlineBySig
        .get(liveGlobal.signature)
        ?.allArticles.map((article) => article.id),
    ).toEqual(['vis-normal-top', 'vis-normal-mid', 'vis-normal-bottom']);
    expect(
      offlineBySig
        .get(liveCategory.signature)
        ?.allArticles.map((article) => article.id),
    ).toEqual([
      'vis-normal-top',
      'vis-hidden-feed',
      'vis-normal-mid',
      'vis-snoozed-feed',
      'vis-normal-bottom',
    ]);
    expect(
      offlineBySig
        .get(liveScopedHidden.signature)
        ?.allArticles.map((article) => article.id),
    ).toEqual(['vis-hidden-feed']);
    expect(
      offlineBySig
        .get(liveScopedSnoozed.signature)
        ?.allArticles.map((article) => article.id),
    ).toEqual(['vis-snoozed-feed']);
  });

  it('applies AI_BILLING_COOLDOWN_MS on HTTP 402 synthesis errors and activates cooldown on cold-start catalog 503 outages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { ProviderHttpError } =
      await import('#lib/server/ai/provider-error.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const {
      AI_BILLING_COOLDOWN_MS,
      AI_PROCESS_JOB_TYPE,
      claimNextJob,
      enqueueAiProcess,
      getProviderCooldown,
    } = await import('#lib/server/feed/job-queue.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    try {
      const db = getDb();
      const now = Date.now();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-402-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'digest-402-cfg',
        'openai',
        'gpt-4o-mini',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      db.prepare(
        'INSERT OR REPLACE INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        'feed-402',
        'https://example.com/402.xml',
        'Billing Feed',
        now,
        now,
      );
      db.prepare(
        'INSERT OR REPLACE INTO articles (id, feed_id, url, title, summary, hidden, read, saved, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 80, 80, ?, ?, ?)',
      ).run(
        'art-402',
        'feed-402',
        'https://example.com/art-402',
        'Billing Cooldown Story',
        'Sufficient readable summary content for AI digest synthesis and job queueing.',
        now - 1000,
        now - 1000,
        '["news"]',
        now,
        now,
      );

      // 1. HTTP 402 during digest synthesis sets 1-hour cooldown and blocks queued ai_process jobs past 61 seconds
      const clientSpy = vi
        .spyOn(aiRuntime, 'getConfiguredAiClient')
        .mockResolvedValueOnce({
          completeChatWithMeta: vi
            .fn()
            .mockRejectedValueOnce(
              new ProviderHttpError('Insufficient credits', 402),
            ),
        } as unknown as Awaited<
          ReturnType<typeof aiRuntime.getConfiguredAiClient>
        >);
      try {
        const billingFallback = await getWeeklyDigestArticles({
          now,
          forceRefresh: true,
        });
        expect(billingFallback.aiGenerated).toBe(false);
      } finally {
        clientSpy.mockRestore();
      }

      const billingCooldownUntil = getProviderCooldown(
        AI_PROCESS_JOB_TYPE,
        db,
        now,
      );
      expect(billingCooldownUntil).toBe(now + AI_BILLING_COOLDOWN_MS);

      const queuedJob = enqueueAiProcess('art-402', {
        feedId: 'feed-402',
        now,
      });
      expect(queuedJob).not.toBeNull();
      expect(claimNextJob(now + 61_000)).toBeNull();
      expect(claimNextJob(billingCooldownUntil + 1)?.id).toBe(queuedJob?.id);

      // 2. Cold-start models.dev outage during digest client lookup activates provider_cooldown_ai_process
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key = 'provider_cooldown_ai_process'",
      ).run();
      mocks.getProvider.mockClear();
      mocks.getProvider.mockRejectedValue(
        new Error('Failed to fetch models.dev: Service Unavailable'),
      );

      const outageNow = now + 10_000;
      const firstOutage = await getWeeklyDigestArticles({
        now: outageNow,
        forceRefresh: true,
      });
      expect(firstOutage.aiGenerated).toBe(false);
      expect(mocks.getProvider).toHaveBeenCalledTimes(1);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, outageNow)).toBe(
        outageNow + 60_000,
      );

      // Repeated digest refresh during the active cooldown does not hammer models.dev again
      const secondOutage = await getWeeklyDigestArticles({
        now: outageNow + 5_000,
        forceRefresh: true,
      });
      expect(secondOutage.aiGenerated).toBe(false);
      expect(mocks.getProvider).toHaveBeenCalledTimes(1);

      // 3. Stale in-flight catalog outage after an AI config revision bump must not write cooldown
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key = 'provider_cooldown_ai_process'",
      ).run();
      mocks.getProvider.mockReset();
      let rejectStaleLookup!: (reason?: unknown) => void;
      mocks.getProvider.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectStaleLookup = reject;
          }),
      );
      const staleNow = outageNow + 120_000;
      const staleFlight = getWeeklyDigestArticles({
        now: staleNow,
        forceRefresh: true,
      });
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_config_revision', '99', ?)",
      ).run(staleNow + 1);
      rejectStaleLookup(new Error('models.dev unreachable'));
      const staleResult = await staleFlight;
      expect(staleResult.aiGenerated).toBe(false);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, staleNow)).toBe(0);
    } finally {
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });
});
