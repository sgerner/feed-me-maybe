import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

describe('weekly digest', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-digest-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key IN ('calm_daily_briefing_history', 'ai_enabled')",
      )
      .run();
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
    expect(first.themes.length).toBeGreaterThan(0);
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
      '[{"label":"ai"},{"name":"release"}]',
      now,
      now,
    );

    const result = await getWeeklyDigestArticles(now);
    const themeNames = result.themes.map((theme) => theme.name);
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

      const ac = new AbortController();
      ac.abort();
      await expect(
        getWeeklyDigestArticles({ now, signal: ac.signal }),
      ).rejects.toThrow(/abort/i);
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

    // Marking an article read/saved and changing its score should NOT thrash the digest cache
    db.prepare(
      'UPDATE articles SET read = 1, saved = 1, heuristic_score = 99, combined_score = 99 WHERE id = ?',
    ).run('eligible-1');

    const second = await getWeeklyDigestArticles({ now: now + 1000 });
    expect(second.cacheHit).toBe(true);
    expect(second.inclusionCounts.read).toBe(2);
    expect(second.inclusionCounts.saved).toBe(1);

    const empty = createEmptyDigest(now);
    expect(empty.aiEnabled).toBe(false);
    expect(empty.aiGenerated).toBe(false);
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
      } finally {
        prepareSpy.mockRestore();
      }
    } finally {
      explicitHideSpy.mockRestore();
    }
  });

  it('projects GET /api/digest articles to 9 UI fields, caps theme articles to 3, omits clusters, and shrinks payload bytes by >75%', async () => {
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
      expect(theme.articles.length).toBeLessThanOrEqual(3);
    }

    const expectedKeys = [
      'feed_title',
      'fetched_at',
      'hidden',
      'id',
      'published_at',
      'read',
      'saved',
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
      expect(Object.keys(article as object).sort()).toEqual(expectedKeys);
    }

    const unprojectedBytes = Buffer.byteLength(JSON.stringify(unprojected));
    const projectedBytes = Buffer.byteLength(projectedText);
    expect(projectedBytes).toBeLessThan(unprojectedBytes * 0.25);
  });
});
