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
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

const mocks = vi.hoisted(() => ({
  getProvider: vi.fn(async (id: string) =>
    id === 'openai'
      ? {
          id: 'openai',
          name: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          requiredEnvVars: ['OPENAI_API_KEY'],
          models: [{ id: 'gpt-4o-mini', temperature: true }],
        }
      : undefined,
  ),
}));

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
    mocks.getProvider.mockImplementation(async (id: string) =>
      id === 'openai'
        ? {
            id: 'openai',
            name: 'OpenAI',
            baseUrl: 'https://api.openai.com/v1',
            requiredEnvVars: ['OPENAI_API_KEY'],
            models: [{ id: 'gpt-4o-mini', temperature: true }],
          }
        : undefined,
    );
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key LIKE 'provider_cooldown_%' OR key IN ('calm_daily_briefing_history', 'ai_enabled', 'ai_config_revision')",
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

      // Verify aborting while getConfiguredAiClient is pending rejects promptly with AbortError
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

    // Score-only updates keep the digest cache warm, while read/saved triage on a prompted story invalidates it
    db.prepare(
      'UPDATE articles SET heuristic_score = 99, combined_score = 99 WHERE id = ?',
    ).run('eligible-1');

    const afterScoreOnly = await getWeeklyDigestArticles({ now: now + 500 });
    expect(afterScoreOnly.cacheHit).toBe(true);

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

    const expectedEligibleIds = cases
      .filter(
        (item) =>
          !item.thumbsDown &&
          !item.rejected &&
          (!item.hidden ||
            (Boolean(item.read) && !preferences.hasExplicitHide(item.id))),
      )
      .map((item) => item.id)
      .sort();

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
          excludedHiddenUnread: 3,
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

        // Verify getCachedDigestNeighbors also batches explicit-hide checks without calling hasExplicitHide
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
      } finally {
        prepareSpy.mockRestore();
      }
    } finally {
      explicitHideSpy.mockRestore();
    }
  });

  it('projects GET /api/digest articles to 12 compact fields with 300-char summaries and finite rank_score, caps theme articles to 3, omits clusters, and shrinks payload bytes by >75%', async () => {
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
      'feed_id',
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

  it('reuses cached AI briefing across default settings, explicit enable, AI pause, and resume with one LLM call', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const modelsDev = await import('#lib/server/ai/models-dev.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const providerSpy = vi.spyOn(modelsDev, 'getProvider').mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: 128_000,
          inputPrice: 0.15,
          outputPrice: 0.6,
          temperature: true,
        },
      ],
    });
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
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
                      summary: 'Two articles cover storage rollouts.',
                      articleIds: ['pause-1', 'pause-2'],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      const db = getDb();
      const now = Date.now();
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
      ).run();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-key' }));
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

      // 1. Default settings (no ai_enabled row in app_settings): synthesizes once
      const initial = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(initial.aiEnabled).toBe(true);
      expect(initial.aiGenerated).toBe(true);
      expect(initial.cacheHit).toBe(false);
      expect(initial.headline).toBe('Paid AI synthesis headline');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. Explicitly enabling AI from default settings ('ai_enabled' = 'true') reuses cache
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 100);
      const afterEnable = await getWeeklyDigestArticles({
        now: now + 200,
        windowDays: 7,
      });
      expect(afterEnable.aiEnabled).toBe(true);
      expect(afterEnable.aiGenerated).toBe(true);
      expect(afterEnable.cacheHit).toBe(true);
      expect(afterEnable.headline).toBe('Paid AI synthesis headline');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 3. Pausing AI ('ai_enabled' = 'false') shows heuristic mode without overwriting cached AI briefing
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 300);
      const duringPause = await getWeeklyDigestArticles({
        now: now + 400,
        windowDays: 7,
      });
      expect(duringPause.aiEnabled).toBe(false);
      expect(duringPause.aiGenerated).toBe(false);
      expect(duringPause.headline).toBe('A calm look at your reading');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const persistedRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
        )
        .get() as { value: string };
      expect(JSON.parse(persistedRow.value)).toMatchObject({
        source: 'ai',
        raw: expect.objectContaining({
          headline: 'Paid AI synthesis headline',
        }),
      });

      // 4. Resuming AI ('ai_enabled' = 'true') restores cached AI briefing immediately with zero new LLM calls
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 500);
      const afterResume = await getWeeklyDigestArticles({
        now: now + 600,
        windowDays: 7,
      });
      expect(afterResume.aiEnabled).toBe(true);
      expect(afterResume.aiGenerated).toBe(true);
      expect(afterResume.cacheHit).toBe(true);
      expect(afterResume.headline).toBe('Paid AI synthesis headline');
      expect(afterResume.history[0]?.headline).toBe(
        'Paid AI synthesis headline',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      providerSpy.mockRestore();
      vi.unstubAllGlobals();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('synthesizes immediately when enabling AI after viewing heuristic mode while paused', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const modelsDev = await import('#lib/server/ai/models-dev.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const providerSpy = vi.spyOn(modelsDev, 'getProvider').mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: 128_000,
          inputPrice: 0.15,
          outputPrice: 0.6,
          temperature: true,
        },
      ],
    });
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Fresh AI briefing after unpause',
                  summary: 'Grounded summary.',
                  takeaways: ['Key point.'],
                  topSignal: [
                    {
                      articleId: 'unpause-1',
                      reason: 'Top development.',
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
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      const db = getDb();
      const now = Date.now();
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
      ).run();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'unpause-cfg',
        'openai',
        'gpt-4o-mini',
        'https://1.1.1.1/v1',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-unpause',
        'https://example.com/unpause.xml',
        'Unpause Feed',
        now,
        now,
      );
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, summary, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 80, 80, ?, ?, ?)',
      ).run(
        'unpause-1',
        'feed-unpause',
        'https://example.com/unpause-1',
        'Unpause story',
        'Unpause summary',
        now - 1_000,
        now - 1_000,
        '["news"]',
        now,
        now,
      );

      const pausedView = await getWeeklyDigestArticles({ now, windowDays: 7 });
      expect(pausedView.aiEnabled).toBe(false);
      expect(pausedView.aiGenerated).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(0);

      // Enabling AI 1 second later must synthesize rather than waiting 5 minutes on non-AI fallback cache
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 1_000);
      const enabledView = await getWeeklyDigestArticles({
        now: now + 1_000,
        windowDays: 7,
      });
      expect(enabledView.aiEnabled).toBe(true);
      expect(enabledView.aiGenerated).toBe(true);
      expect(enabledView.headline).toBe('Fresh AI briefing after unpause');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      providerSpy.mockRestore();
      vi.unstubAllGlobals();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('coalesces concurrent forceRefresh requests into one LLM call and keeps flights alive until the last waiter cancels', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const modelsDev = await import('#lib/server/ai/models-dev.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const providerSpy = vi.spyOn(modelsDev, 'getProvider').mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: 128_000,
          inputPrice: 0.15,
          outputPrice: 0.6,
          temperature: true,
        },
      ],
    });
    let resolveLlm!: (value: Response) => void;
    let upstreamSignalSeen: AbortSignal | null | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      upstreamSignalSeen = init?.signal;
      return new Promise<Response>((resolve) => {
        resolveLlm = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const db = getDb();
      const now = Date.now();
      db.prepare(
        "DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
      ).run();
      const creds = encrypt(JSON.stringify({ apiKey: 'digest-key' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'coalesce-cfg',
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
        'feed-coalesce',
        'https://example.com/coalesce.xml',
        'Coalesce Feed',
        now,
        now,
      );
      db.prepare(
        'INSERT INTO articles (id, feed_id, url, title, summary, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 90, 90, ?, ?, ?)',
      ).run(
        'coalesce-1',
        'feed-coalesce',
        'https://example.com/coalesce-1',
        'Coalesced briefing story',
        'Coalesced summary',
        now - 2_000,
        now - 2_000,
        '["news"]',
        now,
        now,
      );

      const cancelFirst = new AbortController();
      const req1 = getWeeklyDigestArticles({
        now,
        windowDays: 30,
        forceRefresh: true,
        signal: cancelFirst.signal,
      });
      const req2 = getWeeklyDigestArticles({
        now: now + 5,
        windowDays: 30,
        forceRefresh: true,
      });
      const req3 = getWeeklyDigestArticles({
        now: now + 10,
        windowDays: 30,
        forceRefresh: true,
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });

      // Canceling one caller rejects only that caller while keeping the active flight alive
      cancelFirst.abort();
      await expect(req1).rejects.toThrow(/abort/i);
      expect(upstreamSignalSeen?.aborted).toBe(false);

      resolveLlm(
        Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Shared refresh synthesis',
                  summary: 'One completion shared across concurrent refreshes.',
                  takeaways: ['Single completion executed.'],
                  topSignal: [
                    {
                      articleId: 'coalesce-1',
                      reason: 'Shared result.',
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

      const [res2, res3] = await Promise.all([req2, req3]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res2.aiGenerated).toBe(true);
      expect(res3.aiGenerated).toBe(true);
      expect(res2.headline).toBe('Shared refresh synthesis');
      expect(res3.headline).toBe('Shared refresh synthesis');
    } finally {
      providerSpy.mockRestore();
      vi.unstubAllGlobals();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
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

    const completeChat = vi.fn(async () =>
      JSON.stringify({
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
    );
    const clientSpy = vi
      .spyOn(clientModule, 'createAiClient')
      .mockReturnValue({ completeChat } as never);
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

      // 2. Rotate API key via POST /api/ai/config on the same provider, model, and base URL -> persistent cache stays valid!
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
      completeChat.mockImplementationOnce(async () =>
        JSON.stringify({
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
      );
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

  it('scopes in-flight coalescing to a non-secret configRevision so rotating credentials during an active request starts a fresh flight without cooldown or cache poisoning', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { AI_PROCESS_JOB_TYPE, getProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');
    const { getWeeklyDigestArticles } = await import('./digest');
    const originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const db = getDb();
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);

    const seenAuthHeaders: string[] = [];
    const pendingByAuth = new Map<
      string,
      { resolve: (res: Response) => void; reject: (err: unknown) => void }
    >();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization') ?? '';
      seenAuthHeaders.push(auth);
      return new Promise<Response>((resolve, reject) => {
        pendingByAuth.set(auth, { resolve, reject });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    mocks.getProvider.mockImplementation(async (id: string) =>
      id === 'openai'
        ? {
            id: 'openai',
            name: 'OpenAI',
            baseUrl: 'https://1.1.1.1/v1',
            requiredEnvVars: ['OPENAI_API_KEY'],
            models: [{ id: 'gpt-4o-mini', temperature: true }],
          }
        : undefined,
    );

    try {
      const oldCreds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-old-revoked' }),
      );
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'rotate-cfg',
        'openai',
        'gpt-4o-mini',
        'https://1.1.1.1/v1',
        oldCreds.encrypted,
        oldCreds.nonce,
        now,
        now,
      );
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now);
      db.prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-rot',
        'https://example.com/rot.xml',
        'Rotation Feed',
        now,
        now,
      );
      db.prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES ('rot-1', 'feed-rot', 'https://example.com/rot-1',
                 'Credential rotation resilience', 'Key rotation test summary.',
                 ?, ?, 92, 92, '["security"]', ?, ?)`,
      ).run(now - 5_000, now - 5_000, now, now);

      // 1. Start two requests BEFORE key rotation -> they coalesce onto the sk-old flight.
      const oldFlightPrimary = getWeeklyDigestArticles({
        now,
        windowDays: 7,
      });
      const oldFlightJoined = getWeeklyDigestArticles({
        now: now + 5,
        windowDays: 7,
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      expect(seenAuthHeaders).toEqual(['Bearer sk-old-revoked']);

      // 2. Rotate credentials in provider_configs WHILE sk-old is still in flight (even at the same millisecond updated_at).
      const newCreds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-new-valid' }),
      );
      db.prepare(
        'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, updated_at = ? WHERE id = ?',
      ).run(newCreds.encrypted, newCreds.nonce, now, 'rotate-cfg');
      advanceAiConfigRevision(now, db);

      // 3. Issue a new request after key rotation -> MUST NOT join sk-old flight; starts a fresh sk-new flight!
      const newFlightPrimary = getWeeklyDigestArticles({
        now: now + 10,
        windowDays: 7,
      });
      const newFlightJoined = getWeeklyDigestArticles({
        now: now + 15,
        windowDays: 7,
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
      expect(seenAuthHeaders).toEqual([
        'Bearer sk-old-revoked',
        'Bearer sk-new-valid',
      ]);

      // 4. Have the superseded sk-old flight fail with HTTP 401 first:
      //    it must NOT poison provider cooldown or write a fallback cache entry for sk-new.
      pendingByAuth.get('Bearer sk-old-revoked')!.resolve(
        new Response(
          JSON.stringify({ error: { message: 'Invalid API key' } }),
          {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );

      const [oldRes1, oldRes2] = await Promise.all([
        oldFlightPrimary,
        oldFlightJoined,
      ]);
      expect(oldRes1.aiGenerated).toBe(false);
      expect(oldRes2.aiGenerated).toBe(false);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db)).toBeLessThanOrEqual(
        now,
      );
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
          )
          .get(),
      ).toBeUndefined();

      // 5. Resolve sk-new flight with valid AI synthesis -> succeeds and populates persistent cache!
      pendingByAuth.get('Bearer sk-new-valid')!.resolve(
        Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Rotated Key AI Briefing',
                  summary: 'Synthesized cleanly with rotated credentials.',
                  takeaways: ['Zero stale-flight leakage.'],
                  topSignal: [
                    {
                      articleId: 'rot-1',
                      reason: 'Verified active credential isolation.',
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

      const [newRes1, newRes2] = await Promise.all([
        newFlightPrimary,
        newFlightJoined,
      ]);
      expect(newRes1.aiGenerated).toBe(true);
      expect(newRes1.synthesisStatus).toBe('ai');
      expect(newRes1.headline).toBe('Rotated Key AI Briefing');
      expect(newRes2.headline).toBe('Rotated Key AI Briefing');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 6. Subsequent request hits persistent cache without calling AI again, even after another credential rotation.
      const thirdCreds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-third-valid' }),
      );
      db.prepare(
        'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, updated_at = ? WHERE id = ?',
      ).run(thirdCreds.encrypted, thirdCreds.nonce, now + 200, 'rotate-cfg');
      advanceAiConfigRevision(now + 200, db);

      const warmAfterRotation = await getWeeklyDigestArticles({
        now: now + 500,
        windowDays: 7,
      });
      expect(warmAfterRotation.cacheHit).toBe(true);
      expect(warmAfterRotation.aiGenerated).toBe(true);
      expect(warmAfterRotation.headline).toBe('Rotated Key AI Briefing');
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 7. If a cold cache stores a 'fallback' entry from an upstream failure, rotating credentials
      //    immediately bypasses the 5-minute FALLBACK_CACHE_RETRY_MS window without forceRefresh,
      //    and the stored cache payload never contains raw or encrypted secret strings.
      db.prepare(
        "DELETE FROM app_settings WHERE key = 'weekly_digest_cache'",
      ).run();
      fetchMock.mockImplementationOnce(
        async () => new Response('upstream error', { status: 502 }),
      );
      const fallbackBeforeRotate = await getWeeklyDigestArticles({
        now: now + 1_000,
        windowDays: 7,
      });
      expect(fallbackBeforeRotate.synthesisStatus).toBe('fallback');
      expect(fetchMock).toHaveBeenCalledTimes(3);

      const rawCacheJson =
        (
          db
            .prepare(
              "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
            )
            .get() as { value: string } | undefined
        )?.value ?? '';
      expect(rawCacheJson).not.toContain('sk-third-valid');
      expect(rawCacheJson).not.toContain(thirdCreds.encrypted);

      // Within 5 minutes WITHOUT key rotation -> still suppressed by FALLBACK_CACHE_RETRY_MS
      const suppressedWithinWindow = await getWeeklyDigestArticles({
        now: now + 2_000,
        windowDays: 7,
      });
      expect(suppressedWithinWindow.cacheHit).toBe(true);
      expect(suppressedWithinWindow.synthesisStatus).toBe('fallback');
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Rotate key within the 5-minute window -> normal load immediately retries with sk-fourth-valid!
      const fourthCreds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-fourth-valid' }),
      );
      db.prepare(
        'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, updated_at = ? WHERE id = ?',
      ).run(
        fourthCreds.encrypted,
        fourthCreds.nonce,
        now + 2_500,
        'rotate-cfg',
      );
      advanceAiConfigRevision(now + 2_500, db);

      fetchMock.mockImplementationOnce(
        async (_url: string, init?: RequestInit) => {
          seenAuthHeaders.push(
            new Headers(init?.headers).get('Authorization') ?? '',
          );
          return Response.json({
            model: 'gpt-4o-mini',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    headline: 'Recovered After Key Rotation',
                    summary: 'Bypassed stale fallback suppression immediately.',
                    takeaways: [
                      'Immediate recovery after rotating credentials.',
                    ],
                    topSignal: [
                      {
                        articleId: 'rot-1',
                        reason: 'Synthesized with fourth key.',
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
          });
        },
      );

      const recoveredAfterRotate = await getWeeklyDigestArticles({
        now: now + 3_000,
        windowDays: 7,
      });
      expect(recoveredAfterRotate.cacheHit).toBe(false);
      expect(recoveredAfterRotate.aiGenerated).toBe(true);
      expect(recoveredAfterRotate.headline).toBe(
        'Recovered After Key Rotation',
      );
      expect(seenAuthHeaders.at(-1)).toBe('Bearer sk-fourth-valid');
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
      if (originalSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = originalSecret;
    }
  });

  it('reconstructs offline digests and historical snapshots with preserved saved-issue membership and live triage overlay across visibility changes and later arrivals', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const runtimeModule = await import('#lib/server/ai/runtime.ts');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const {
      DigestSnapshotNotFoundError,
      getCachedOfflineDigests,
      getInitialDigestPageData,
      getWeeklyDigestArticles,
      parseDigestQuery,
    } = await import('./digest');
    const db = getDb();
    const now = Date.UTC(2026, 11, 2, 14, 0, 0);

    try {
      db.prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'feed-member',
        'https://example.com/member.xml',
        'Membership Feed',
        'Work',
        now,
        now,
      );

      const insertStory = (
        id: string,
        title: string,
        score: number,
        offsetMs: number,
      ) => {
        db.prepare(
          `INSERT INTO articles
             (id, feed_id, url, title, summary, published_at, fetched_at,
              heuristic_score, combined_score, categories, created_at, updated_at)
           VALUES (?, 'feed-member', ?, ?, ?, ?, ?, ?, ?, '["work"]', ?, ?)`,
        ).run(
          id,
          `https://example.com/${id}`,
          title,
          `${title} summary`,
          now - offsetMs,
          now - offsetMs,
          score,
          score,
          now,
          now,
        );
      };

      insertStory('mem-1', 'First saved issue story', 95, 3_000);
      insertStory('mem-2', 'Second saved issue story', 85, 4_000);
      insertStory('mem-3', 'Third saved issue story', 75, 5_000);

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now);

      const savedIssue = await getWeeklyDigestArticles({
        now,
        windowDays: 7,
        category: 'Work',
      });
      expect(savedIssue.allArticles.map((a) => a.id)).toEqual([
        'mem-1',
        'mem-2',
        'mem-3',
      ]);

      // Later changes:
      // 1. A brand-new higher-scored story arrives in the same 7-day Work window (mem-late).
      // 2. mem-3's score jumps above mem-1 and is cleared from the inbox (saved-issue order & membership must still keep mem-1, mem-2, mem-3!).
      // 3. mem-1 is marked read + saved (triage state must overlay live!).
      // 4. mem-2 is disliked/hidden (original saved-issue member must NOT be dropped, and present triage state must overlay!).
      insertStory('mem-late', 'Later arrival outside saved issue', 99, 500);
      db.prepare(
        'UPDATE articles SET heuristic_score = 99, combined_score = 99, cleared_at = ? WHERE id = ?',
      ).run(now + 500, 'mem-3');
      db.prepare('UPDATE articles SET read = 1, saved = 1 WHERE id = ?').run(
        'mem-1',
      );
      db.prepare(
        'UPDATE articles SET thumbs_down = 1, hidden = 1 WHERE id = ?',
      ).run('mem-2');

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 1_000);
      aiSpy.mockClear();

      // Offline cache hydration preserves exact saved-issue membership & order (mem-1, mem-2, mem-3),
      // excludes later arrival mem-late, overlays read/saved/hidden/thumbs_down, and makes 0 AI calls.
      const offlineDigests = getCachedOfflineDigests(8);
      expect(aiSpy).not.toHaveBeenCalled();
      expect(offlineDigests).toHaveLength(1);
      expect(offlineDigests[0]?.id).toBe('briefing-cat-Work-7');
      const offlinePayload = offlineDigests[0]?.payload as {
        allArticles: Array<{
          id: string;
          read: number;
          saved: number;
          hidden: number;
          thumbs_down?: number;
        }>;
        totalArticles: number;
      };
      expect(offlinePayload.allArticles.map((a) => a.id)).toEqual([
        'mem-1',
        'mem-2',
        'mem-3',
      ]);
      expect(offlinePayload.allArticles[0]).toMatchObject({
        id: 'mem-1',
        read: 1,
        saved: 1,
      });
      expect(offlinePayload.allArticles[1]).toMatchObject({
        id: 'mem-2',
        hidden: 1,
        thumbs_down: 1,
      });
      expect(offlinePayload.totalArticles).toBe(3);

      // Historical snapshot reopening shares the identical membership & triage contract with 0 AI calls.
      const reopened = await getWeeklyDigestArticles({
        now: now + 2_000,
        signature: savedIssue.signature,
      });
      expect(aiSpy).not.toHaveBeenCalled();
      expect(reopened.isHistorical).toBe(true);
      expect(reopened.allArticles.map((a) => a.id)).toEqual([
        'mem-1',
        'mem-2',
        'mem-3',
      ]);
      expect(reopened.allArticles[0]).toMatchObject({
        id: 'mem-1',
        read: 1,
        saved: 1,
      });
      expect(reopened.allArticles[1]).toMatchObject({
        id: 'mem-2',
        hidden: 1,
        thumbs_down: 1,
      });

      // Unknown historical signature (with or without forceRefresh) throws DigestSnapshotNotFoundError and returns signatureUnavailable on SSR with 0 AI calls.
      await expect(
        getWeeklyDigestArticles({
          now: now + 3_000,
          signature: 'expired-unknown-signature',
        }),
      ).rejects.toBeInstanceOf(DigestSnapshotNotFoundError);
      await expect(
        getWeeklyDigestArticles({
          now: now + 3_000,
          signature: 'expired-unknown-signature',
          forceRefresh: true,
        }),
      ).rejects.toBeInstanceOf(DigestSnapshotNotFoundError);
      const ssrMissing = await getInitialDigestPageData(
        parseDigestQuery(
          new URL(
            'http://localhost/digest?category=Work&signature=expired-unknown-signature',
          ),
        ),
      );
      expect(ssrMissing).toMatchObject({
        signatureUnavailable: true,
        requestedSignature: 'expired-unknown-signature',
        category: 'Work',
      });
      expect(aiSpy).not.toHaveBeenCalled();

      // Generate 12 newer Work issues so savedIssue.signature is genuinely evicted/expired from the 12-entry history and overwritten in cache.
      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      ).run(now + 4_000);
      for (let idx = 1; idx <= 12; idx += 1) {
        insertStory(
          `mem-roll-${idx}`,
          `Rolling Work story ${idx}`,
          90,
          100 + idx,
        );
        await getWeeklyDigestArticles({
          now: now + 4_000 + idx * 1_000,
          windowDays: 7,
          category: 'Work',
          forceRefresh: true,
        });
      }

      // Inject a pre-upgrade metadata-only history row (real hex signature, no raw snapshot) to verify hasSnapshot=false projection.
      const historyRow = db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'calm_daily_briefing_history'",
        )
        .get() as { value: string };
      const parsedHistory = JSON.parse(historyRow.value) as Array<
        Record<string, unknown>
      >;
      parsedHistory[parsedHistory.length - 1] = {
        generatedAt: now - 50_000,
        windowDays: 3,
        headline: 'Pre-upgrade metadata-only briefing',
        totalArticles: 4,
        deduplicatedArticles: 4,
        signature: 'deadbeef0123456789abcdef',
      };
      db.prepare(
        "UPDATE app_settings SET value = ? WHERE key = 'calm_daily_briefing_history'",
      ).run(JSON.stringify(parsedHistory));

      db.prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      ).run(now + 20_000);
      aiSpy.mockClear();

      // Expired (evicted) savedIssue.signature now rejects with DigestSnapshotNotFoundError and returns signatureUnavailable on SSR with 0 AI calls.
      await expect(
        getWeeklyDigestArticles({
          now: now + 21_000,
          category: 'Work',
          signature: savedIssue.signature,
        }),
      ).rejects.toBeInstanceOf(DigestSnapshotNotFoundError);
      const ssrExpired = getInitialDigestPageData(
        parseDigestQuery(
          new URL(
            `http://localhost/digest?category=Work&signature=${encodeURIComponent(savedIssue.signature ?? '')}`,
          ),
        ),
      ) as {
        signatureUnavailable?: boolean;
        requestedSignature?: string;
        history?: Array<{ signature: string; hasSnapshot?: boolean }>;
      };
      expect(ssrExpired.signatureUnavailable).toBe(true);
      expect(ssrExpired.requestedSignature).toBe(savedIssue.signature);
      expect(
        ssrExpired.history?.find(
          (entry) => entry.signature === 'deadbeef0123456789abcdef',
        )?.hasSnapshot,
      ).toBe(false);
      expect(aiSpy).not.toHaveBeenCalled();
    } finally {
      aiSpy.mockRestore();
    }
  });

  it('reserves global prompt slots across categories so 20 News feeds never crowd out 3 Work feeds, and isolates category and feed scopes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      deduplicateDigestArticles,
      getWeeklyDigestArticles,
      getWeeklyDigestSelectionPreview,
    } = await import('./digest');
    const db = getDb();
    const now = Date.now();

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
    expect(globalResult.limit).toBe(60);
    expect(globalResult.totalArticles).toBe(86);
    expect(globalResult.category).toBeNull();
    expect(globalResult.feedId).toBeNull();

    const { representatives } = deduplicateDigestArticles(
      globalResult.allArticles,
    );
    const selectedPromptItems =
      getWeeklyDigestSelectionPreview(representatives);
    expect(selectedPromptItems).toHaveLength(60);
    const selectedWorkItems = selectedPromptItems.filter((item) =>
      item.id.startsWith('work-'),
    );
    expect(selectedWorkItems).toHaveLength(6);
    expect(
      globalResult.topStories.some(
        (story) => story.article.feed_category === 'Work',
      ),
    ).toBe(true);

    const workResult = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      category: 'Work',
    });
    expect(workResult.category).toBe('Work');
    expect(workResult.feedId).toBeNull();
    expect(workResult.totalFeeds).toBe(3);
    expect(workResult.totalArticles).toBe(6);
    expect(
      workResult.allArticles.every((item) => item.feed_category === 'Work'),
    ).toBe(true);

    const feedResult = await getWeeklyDigestArticles({
      now,
      windowDays: 7,
      feedId: 'work-feed-2',
    });
    expect(feedResult.feedId).toBe('work-feed-2');
    expect(feedResult.category).toBeNull();
    expect(feedResult.totalFeeds).toBe(1);
    expect(feedResult.totalArticles).toBe(2);
    expect(
      feedResult.allArticles.every((item) => item.feed_id === 'work-feed-2'),
    ).toBe(true);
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
    expect(singleStoryBriefing.history[0]).toMatchObject({
      windowDays: 7,
      totalArticles: 1,
    });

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
});
