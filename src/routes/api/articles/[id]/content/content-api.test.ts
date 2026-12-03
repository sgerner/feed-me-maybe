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

  it('upgrades content, preserves last-good ready AI metadata as stale, refreshes ranking, and queues AI', async () => {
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
        'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-upgrade') as {
      analysis_status: string;
      summary: string;
      processed_at: number | null;
    };
    expect(meta).toEqual({
      analysis_status: 'ready',
      summary: 'Old AI summary',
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

  it('preserves ready AI metadata and Jev score across cosmetic footnote-ID reloads, keeps ready metadata when AI is disabled, and queues AI interactively for read=1 articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { isAiProcessingConfigured } =
      await import('#lib/server/ai/runtime.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-content-equiv',
      'https://example.com/rss',
      'Equiv Feed',
      now,
      now,
    );

    // 1. Cosmetic footnote-ID restoration preserves analysis_status='ready', processed_at, and jev_score without queueing AI or ranking refresh.
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 60, 0.91, 88, ?, ?, ?)`,
    ).run(
      'art-cosmetic-fn',
      'feed-content-equiv',
      'https://example.com/fn-equiv',
      'Footnote Equivalence',
      'Short summary',
      '<p>Body claim<a href="#fn1" target="_blank" rel="noopener noreferrer">1</a></p><ol><li>Footnote source details</li></ol>',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-cosmetic-fn', 'art-cosmetic-fn', 'Existing grounded summary', 0.9, 'ready', ?, ?)`,
    ).run(now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Footnote Equivalence',
      content:
        '<p>Body claim<a id="user-content-fnref1" href="#user-content-fn1">1</a></p><ol><li id="user-content-fn1">Footnote source details</li></ol>',
      imageUrl: undefined,
    });

    const cosmeticRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-cosmetic-fn' },
    } as Parameters<typeof POST>[0]);
    expect(cosmeticRes.status).toBe(200);

    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-cosmetic-fn'),
    ).toEqual({
      analysis_status: 'ready',
      processed_at: now,
      summary: 'Existing grounded summary',
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-cosmetic-fn'),
    ).toBe(0.91);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE type = 'ai_process'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db.prepare('SELECT COUNT(*) FROM ranking_refresh_queue').pluck().get(),
    ).toBe(0);

    // 2. Full-text upgrade while AI is disabled preserves analysis_status='ready' with processed_at=NULL.
    vi.mocked(isAiProcessingConfigured).mockReturnValueOnce(false);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, fetched_at, created_at, updated_at)
       VALUES ('art-ai-off', 'feed-content-equiv', 'https://example.com/ai-off', 'AI Off Story', 'Teaser', '<p>Teaser</p>', 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-ai-off', 'art-ai-off', 'Prior summary', 'ready', ?, ?)`,
    ).run(now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'AI Off Story',
      content:
        '<p>Expanded full-text publisher body fetched while AI is disabled.</p>',
      imageUrl: undefined,
    });

    const aiOffRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-ai-off' },
    } as Parameters<typeof POST>[0]);
    expect(aiOffRes.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at, summary FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-ai-off'),
    ).toEqual({
      analysis_status: 'ready',
      processed_at: null,
      summary: 'Prior summary',
    });

    // 3. Interactive reload on a visible read=1 article still queues ai_process when AI is enabled.
    vi.mocked(isAiProcessingConfigured).mockReturnValue(true);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-read-open', 'feed-content-equiv', 'https://example.com/read-open', 'Read Story', 'Short', '<p>Short</p>', 1, 0, ?, ?, ?)`,
    ).run(now, now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Read On Open Story',
      content:
        '<p>Substantive full-text body loaded interactively by the reader after opening.</p>',
      imageUrl: undefined,
    });

    const readOpenRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-read-open' },
    } as Parameters<typeof POST>[0]);
    expect(readOpenRes.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process'",
        )
        .pluck()
        .all(),
    ).toEqual(['art-read-open']);

    // 4. Interactive reload on an unanalyzed hide_on_open auto-hidden article queues initial AI enrichment while preserving jev_score,
    // whereas already-ready hide_on_open, preference_model auto-hide, and explicit hide do NOT queue ai_process.
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, read, hidden, jev_score, fetched_at, created_at, updated_at)
       VALUES
         ('art-hide-on-open', 'feed-content-equiv', 'https://example.com/hoo', 'Hide On Open Story', 'Short', '<p>Short</p>', 1, 1, 0.77, ?, ?, ?),
         ('art-hoo-ready', 'feed-content-equiv', 'https://example.com/hoo-ready', 'Ready Hide On Open Story', 'Short', '<p>Short</p>', 1, 1, 0.88, ?, ?, ?),
         ('art-pref-hide', 'feed-content-equiv', 'https://example.com/pref-hide', 'Pref Auto Hide Story', 'Short', '<p>Short</p>', 1, 1, 0.21, ?, ?, ?),
         ('art-explicit-hide', 'feed-content-equiv', 'https://example.com/eh', 'Explicit Hide Story', 'Short', '<p>Short</p>', 1, 1, 0.65, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, topics, ai_relevance_score, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-hoo-ready', 'art-hoo-ready', 'Settled summary', '["news"]', 0.88, 'ready', '', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, metadata, timestamp)
       VALUES
         ('int-hoo', 'art-hide-on-open', 'hide', '{"auto":true,"reason":"hide_on_open"}', ?),
         ('int-hoo-ready', 'art-hoo-ready', 'hide', '{"auto":true,"reason":"hide_on_open"}', ?),
         ('int-pref', 'art-pref-hide', 'hide', '{"auto":true,"reason":"preference_model"}', ?),
         ('int-eh', 'art-explicit-hide', 'hide', '{"auto":false}', ?)`,
    ).run(now, now, now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Hide On Open Story',
      content:
        '<p>Expanded full-text publisher body loaded while reading a hide-on-open article.</p>',
      imageUrl: undefined,
    });
    const hooRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hide-on-open' },
    } as Parameters<typeof POST>[0]);
    expect(hooRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-hide-on-open'),
    ).toBe(0.77);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Ready Hide On Open Story',
      content:
        '<p>Expanded full-text publisher body loaded for an already-ready hide-on-open article.</p>',
      imageUrl: undefined,
    });
    const hooReadyRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hoo-ready' },
    } as Parameters<typeof POST>[0]);
    expect(hooReadyRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-hoo-ready'),
    ).toBe(0.88);
    expect(
      db
        .prepare(
          'SELECT analysis_status, processed_at IS NOT NULL AS has_processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-ready'),
    ).toEqual({
      analysis_status: 'ready',
      has_processed_at: 1,
    });

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Pref Auto Hide Story',
      content:
        '<p>Expanded full-text publisher body loaded for a preference-model auto-hidden article.</p>',
      imageUrl: undefined,
    });
    const prefRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-pref-hide' },
    } as Parameters<typeof POST>[0]);
    expect(prefRes.status).toBe(200);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Explicit Hide Story',
      content:
        '<p>Expanded full-text publisher body loaded for an explicitly hidden article.</p>',
      imageUrl: undefined,
    });
    const ehRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-explicit-hide' },
    } as Parameters<typeof POST>[0]);
    expect(ehRes.status).toBe(200);

    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') FROM jobs WHERE type = 'ai_process' ORDER BY created_at ASC, id ASC",
        )
        .pluck()
        .all(),
    ).toEqual(['art-read-open', 'art-hide-on-open']);
  });
});
