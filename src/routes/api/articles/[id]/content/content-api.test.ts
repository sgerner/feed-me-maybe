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

vi.mock('#lib/server/archive.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/archive.ts')>();
  return {
    ...actual,
    fetchPublisherArticle: vi.fn(),
  };
});
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));
vi.mock('#lib/server/ai/runtime.ts', () => ({
  isAiProcessingConfigured: vi.fn(() => true),
  getConfiguredAiClient: vi.fn(),
}));

import { POST } from './+server';

describe('POST /api/articles/[id]/content', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-content-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(fetchPublisherArticle).mockReset();
    vi.mocked(wakePoller).mockClear();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('upgrades visible content, resets ready AI metadata to pending, returns null ai_summary, refreshes ranking, and queues AI', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-c', 'https://example.com/rss', 'Example Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 40, 0.9, 85, ?, ?, ?)`,
    ).run(
      'art-upgrade',
      'feed-c',
      'https://example.com/post',
      'Post Title',
      'Short stub',
      '<p>Short stub</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES (?, ?, ?, 0.9, 'ready', ?, ?)`,
    ).run('meta-upgrade', 'art-upgrade', 'Old AI summary', now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Post Title',
      content:
        '<p>Full extracted article body with plenty of substantive content for analysis and ranking.</p>',
      imageUrl: 'https://example.com/hero.jpg',
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-upgrade' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      content: string;
      ai_summary: string | null;
    };
    expect(body.ai_summary).toBeNull();

    const art = db
      .prepare(
        'SELECT content, image_url, heuristic_score, jev_score, combined_score FROM articles WHERE id = ?',
      )
      .get('art-upgrade') as {
      content: string;
      image_url: string;
      heuristic_score: number;
      jev_score: number | null;
      combined_score: number | null;
    };
    expect(art.content).toContain('Full extracted article body');
    expect(art.image_url).toBe('https://example.com/hero.jpg');
    expect(art.heuristic_score).toBe(50);
    expect(art.jev_score).toBeNull();
    expect(art.combined_score).toBeNull();

    const meta = db
      .prepare(
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-upgrade') as {
      analysis_status: string;
      processed_at: number | null;
    };
    expect(meta).toEqual({ analysis_status: 'pending', processed_at: null });

    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('art-upgrade'),
    ).toEqual({ article_id: 'art-upgrade' });

    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-upgrade'),
    ).toEqual({ status: 'queued' });
  });

  it('refuses to overwrite an article when extracted content is shorter than the existing summary', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-s', 'https://example.com/rss', 'Example Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
    ).run(
      'art-summary-longer',
      'feed-s',
      'https://example.com/paywalled',
      'Paywalled Story',
      'This existing feed summary contains a substantial multi-sentence overview of the story that is much longer than a paywall teaser.',
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Paywalled Story',
      content: '<p>Subscribe now to read.</p>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-summary-longer' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      error: string;
      alreadyFullText?: boolean;
    };
    expect(body.alreadyFullText).toBe(true);

    const art = db
      .prepare('SELECT content, summary FROM articles WHERE id = ?')
      .get('art-summary-longer') as { content: string; summary: string };
    expect(art.content).toBe('');
    expect(art.summary).toContain('substantial multi-sentence overview');
  });

  it('passes configured feed css_selector to fetchPublisherArticle and settles queued article_crawl jobs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-css-manual',
      'https://example.com/css-rss',
      'CSS Feed',
      'article .story-body',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-css-manual',
      'feed-css-manual',
      'https://example.com/css-story',
      'CSS Story',
      'Short teaser',
      '<p>Short teaser</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-manual-1', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-css-manual',
        feedId: 'feed-css-manual',
      }),
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'CSS Story',
      content:
        '<p>Full body extracted using configured CSS selector rule from publisher page.</p>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-css-manual' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(200);
    expect(fetchPublisherArticle).toHaveBeenCalledWith(
      'https://example.com/css-story',
      undefined,
      'article .story-body',
    );
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-manual-1'").get(),
    ).toEqual({ status: 'completed' });
  });

  it('restores stripped user-content- footnote IDs on full-text reload when plain-text length matches', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-fn', 'https://example.com/rss', 'Footnote Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-footnotes',
      'feed-fn',
      'https://example.com/footnotes',
      'Footnotes Story',
      'Short summary',
      '<p>Body claim<a href="#fn1" target="_blank" rel="noopener noreferrer">1</a></p><ol><li>Footnote source details</li></ol>',
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Footnotes Story',
      content:
        '<p>Body claim<a id="user-content-fnref1" href="#user-content-fn1">1</a></p><ol><li id="user-content-fn1">Footnote source details</li></ol>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-footnotes' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { content?: string };
    expect(body.content).toContain('id="user-content-fn1"');
    expect(body.content).toContain('href="#user-content-fn1"');

    const stored = db
      .prepare('SELECT content FROM articles WHERE id = ?')
      .get('art-footnotes') as { content: string };
    expect(stored.content).toContain('id="user-content-fn1"');
  });

  it('does not replace equal-length article text just because the reload has more IDs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-equal-length',
      'https://example.com/rss',
      'Example Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)`,
    ).run(
      'art-equal-length',
      'feed-equal-length',
      'https://example.com/post',
      'Post Title',
      '<p>Original story body.</p>',
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Post Title',
      content:
        '<p>Different text <span id="user-content-body">body.</span></p>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-equal-length' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(422);
    const body = (await response.json()) as { alreadyFullText?: boolean };
    expect(body.alreadyFullText).toBe(true);
    expect(
      db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .get('art-equal-length'),
    ).toEqual({ content: '<p>Original story body.</p>' });
  });

  it('preserves existing ready AI metadata when AI processing is unconfigured or disabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { isAiProcessingConfigured } =
      await import('#lib/server/ai/runtime.ts');
    const db = getDb();
    const now = Date.now();

    vi.mocked(isAiProcessingConfigured).mockReturnValueOnce(false);

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-no-ai', 'https://example.com/rss', 'No AI Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-no-ai', 'feed-no-ai', 'https://example.com/no-ai', 'Story', 'Stub', '<p>Stub</p>', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-no-ai', 'art-no-ai', 'Completed summary', '["tech"]', 0.85, 'ready', ?, ?)`,
    ).run(now - 500, now - 500);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Story',
      content:
        '<p>Much longer publisher full article text loaded when AI is unconfigured.</p>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-no-ai' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ai_summary: 'Completed summary',
    });
    expect(
      db
        .prepare(
          'SELECT summary, topics, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-no-ai'),
    ).toEqual({
      summary: 'Completed summary',
      topics: '["tech"]',
      analysis_status: 'ready',
      processed_at: now - 500,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-no-ai'),
    ).toEqual({ count: 0 });
  });

  it('preserves jev_score, combined_score, and ready AI metadata when upgrading a hide_on_open article', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-hoo', 'https://example.com/hoo-rss', 'HOO Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 60, 0.88, 86, ?, ?, ?)`,
    ).run(
      'art-hoo-scored',
      'feed-hoo',
      'https://example.com/hoo-post',
      'Already Scored Story',
      'Short teaser',
      '<p>Short teaser</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, entities, signals, ai_relevance_score, novelty_score, quality_score, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Cached AI summary', '["compilers"]', '["llvm"]', '["benchmark"]', 0.9, 0.8, 0.85, 'ready', ?, ?)`,
    ).run('meta-hoo-scored', 'art-hoo-scored', now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('crawl-hoo-scored', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-hoo-scored', feedId: 'feed-hoo' }),
      now,
    );

    recordInteraction('art-hoo-scored', 'open');
    vi.mocked(wakePoller).mockClear();

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Already Scored Story',
      content:
        '<p>Expanded full article body after opening in reader under hide_on_open without losing cached scores.</p>',
      imageUrl: 'https://example.com/hoo.jpg',
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hoo-scored' },
    } as Parameters<typeof POST>[0]);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ai_summary: 'Cached AI summary',
    });

    const updated = db
      .prepare(
        'SELECT hidden, read, jev_score, combined_score FROM articles WHERE id = ?',
      )
      .get('art-hoo-scored') as {
      hidden: number;
      read: number;
      jev_score: number | null;
      combined_score: number | null;
    };
    expect(updated.hidden).toBe(1);
    expect(updated.read).toBe(1);
    expect(updated.jev_score).toBe(0.88);
    expect(updated.combined_score).not.toBeNull();
    expect(updated.combined_score!).toBeGreaterThan(80);

    expect(
      db
        .prepare(
          'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-scored'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Cached AI summary',
    });
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('art-hoo-scored'),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-hoo-scored'),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-hoo-scored'").get(),
    ).toEqual({ status: 'completed' });
    expect(wakePoller).not.toHaveBeenCalled();
  });

  it('queues one ai_process job when upgrading an unanalyzed hide_on_open article and leaves zero stranded pending rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const runtimeMod = await import('#lib/server/ai/runtime.ts');
    const { recordInteraction } = await import('#lib/server/interactions.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { GET: getAiConfig } = await import('../../../ai/config/+server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-unanalyzed', 'https://example.com/u-rss', 'U Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', '', ?, ?, ?)`,
    ).run(
      'art-hoo-unanalyzed',
      'feed-unanalyzed',
      'https://example.com/u-post',
      'Summaryless Story',
      now,
      now,
      now,
    );

    recordInteraction('art-hoo-unanalyzed', 'open');

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Summaryless Story',
      content:
        '<p>Newly fetched full body text for an article that initially had no summary at ingestion time.</p>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hoo-unanalyzed' },
    } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);

    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-hoo-unanalyzed'),
    ).toEqual({ status: 'queued' });

    vi.mocked(runtimeMod.getConfiguredAiClient).mockResolvedValueOnce({
      analyzeArticle: async () => ({
        summary: 'Analyzed after open upgrade',
        topics: ['distributed-systems'],
        entities: ['raft'],
        signals: ['deep_dive'],
        contentType: 'technical',
        relevanceScore: 0.91,
        noveltyScore: 0.82,
        qualityScore: 0.88,
      }),
    } as never);

    const jobRun = await runDueJobs({ now: Date.now() + 10, maxJobs: 4 });
    expect(jobRun.completed).toBe(1);

    const aiConfigRes = await getAiConfig({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof getAiConfig>[0]);
    const aiConfigJson = (await aiConfigRes.json()) as {
      analysisCounts: { pending: number; ready: number };
    };
    expect(aiConfigJson.analysisCounts.pending).toBe(0);
    expect(aiConfigJson.analysisCounts.ready).toBe(1);

    const scored = db
      .prepare(
        'SELECT combined_score, heuristic_score FROM articles WHERE id = ?',
      )
      .get('art-hoo-unanalyzed') as {
      combined_score: number | null;
      heuristic_score: number | null;
    };
    expect(scored.combined_score).not.toBeNull();
    expect(scored.combined_score!).toBeGreaterThan(50);
  });
});
