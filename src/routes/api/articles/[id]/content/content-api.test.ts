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
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));
vi.mock('#lib/server/ai/runtime.ts', () => ({
  isAiProcessingConfigured: vi.fn(() => true),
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
    vi.mocked(fetchPublisherArticle).mockReset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('upgrades content, keeps ready AI metadata readable while queueing re-analysis, and refreshes ranking', async () => {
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
    expect(art.combined_score).toBe(55);

    const meta = db
      .prepare(
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-upgrade') as {
      summary: string;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(meta).toEqual({
      summary: 'Old AI summary',
      analysis_status: 'ready',
      processed_at: null,
    });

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

  it('preserves already-ready AI metadata and jev_score on unsaved hide_on_open reloads while enriching unanalyzed hide_on_open articles and saved bookmarks', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-hidden-open',
      'https://example.com/hidden-rss',
      'Hidden Open Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0, 0.88, 79, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, 1, 1, 0, 0.77, 72, ?, ?, ?),
              (?, ?, ?, ?, ?, ?, 1, 1, 1, 0.91, 84, ?, ?, ?)`,
    ).run(
      'art-hidden-open',
      'feed-hidden-open',
      'https://example.com/hidden-post',
      'Opened Story',
      'Teaser',
      '<p>Teaser</p>',
      now,
      now,
      now,
      'art-hidden-unready',
      'feed-hidden-open',
      'https://example.com/hidden-unready',
      'Opened Unanalyzed Story',
      'Teaser',
      '<p>Teaser</p>',
      now,
      now,
      now,
      'art-hidden-saved',
      'feed-hidden-open',
      'https://example.com/hidden-saved',
      'Saved Hidden Story',
      'Teaser',
      '<p>Teaser</p>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-hidden-open', 'art-hidden-open', 'Preserved summary', '["systems","sqlite"]', 0.85, 'ready', ?, ?),
              ('meta-hidden-saved', 'art-hidden-saved', 'Saved ready summary', '["bookmarks"]', 0.9, 'ready', ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('stale-jev-1', 'jev_process', 'queued', ?, 0, 4, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-hidden-open',
        feedId: 'feed-hidden-open',
      }),
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Opened Story',
      content:
        '<p>Full extracted publisher body for an article opened under default hide_on_open.</p>',
      imageUrl: undefined,
    });

    const response = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hidden-open' },
    } as Parameters<typeof POST>[0]);
    expect(response.status).toBe(200);

    // Already-ready unsaved hide_on_open article keeps ready metadata, processed_at, and jev_score intact without redundant ai_process or ranking_refresh_queue work
    expect(
      db
        .prepare(
          'SELECT summary, topics, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hidden-open'),
    ).toEqual({
      summary: 'Preserved summary',
      topics: '["systems","sqlite"]',
      analysis_status: 'ready',
      processed_at: now,
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-hidden-open'),
    ).toEqual({ jev_score: 0.88 });
    expect(
      db.prepare("SELECT id FROM jobs WHERE id = 'stale-jev-1'").get(),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          'SELECT article_id FROM ranking_refresh_queue WHERE article_id = ?',
        )
        .get('art-hidden-open'),
    ).toBeUndefined();
    const settledReadyCrawl = db
      .prepare(
        "SELECT status, completed_at, json_extract(result, '$.upgraded') AS upgraded FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ?",
      )
      .get('art-hidden-open') as {
      status: string;
      completed_at: number;
      upgraded: number;
    };
    expect(settledReadyCrawl.status).toBe('completed');
    expect(settledReadyCrawl.upgraded).toBe(1);
    expect(settledReadyCrawl.completed_at).toBeGreaterThan(now);
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-hidden-open'),
    ).toBeUndefined();

    // Unanalyzed hide_on_open article DOES queue interactive initial ai_process enrichment while preserving jev_score
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Opened Unanalyzed Story',
      content:
        '<p>Full extracted publisher body for an unanalyzed hide_on_open article.</p>',
      imageUrl: undefined,
    });
    const unreadyRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hidden-unready' },
    } as Parameters<typeof POST>[0]);
    expect(unreadyRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-hidden-unready'),
    ).toEqual({ jev_score: 0.77 });
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-hidden-unready'),
    ).toEqual({ status: 'queued', interactive: 1 });

    // Saved hidden bookmark ALWAYS queues upgrade re-enrichment while keeping ready metadata readable (processed_at = null) and preserving jev_score
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Saved Hidden Story',
      content:
        '<p>Full extracted publisher body for a saved bookmark that is also hidden.</p>',
      imageUrl: undefined,
    });
    const savedRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hidden-saved' },
    } as Parameters<typeof POST>[0]);
    expect(savedRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .get('art-hidden-saved'),
    ).toEqual({ jev_score: 0.91 });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hidden-saved'),
    ).toEqual({
      summary: 'Saved ready summary',
      analysis_status: 'ready',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-hidden-saved'),
    ).toEqual({ status: 'queued', interactive: 1 });
  });
});
