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

  it('upgrades content, preserves last-good ready AI metadata as stale, refreshes ranking, and queues interactive AI', async () => {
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
          "SELECT status, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-upgrade'),
    ).toEqual({ status: 'queued', interactive: 1 });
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

  it('returns an actionable non-locking 422 error when a feed CSS selector matches short text, allowing retry after selector fix', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-short-sel',
      'https://example.com/short-sel.xml',
      'Short Selector Feed',
      '.tiny-badge',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
    ).run(
      'art-short-sel',
      'feed-short-sel',
      'https://example.com/short-sel-story',
      'Short Selector Story',
      'Feed summary with two clear sentences describing the announcement before full extraction.',
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Short Selector Story',
      content: '<span class="tiny-badge">LIVE</span>',
      imageUrl: undefined,
    });

    const firstAttempt = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-short-sel' },
    } as Parameters<typeof POST>[0]);

    expect(firstAttempt.status).toBe(422);
    const errBody = (await firstAttempt.json()) as {
      error: string;
      alreadyFullText?: boolean;
    };
    expect(errBody.alreadyFullText).toBe(false);
    expect(errBody.error).toContain('CSS selector');
    expect(errBody.error).not.toContain('more text than is already available');

    // Also refuses to save a 4-char stub onto an empty-summary article
    db.prepare('UPDATE articles SET summary = ? WHERE id = ?').run(
      '',
      'art-short-sel',
    );
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Short Selector Story',
      content: '<span class="tiny-badge">LIVE</span>',
      imageUrl: undefined,
    });
    const emptySummaryAttempt = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-short-sel' },
    } as Parameters<typeof POST>[0]);
    expect(emptySummaryAttempt.status).toBe(422);
    const emptyErrBody = (await emptySummaryAttempt.json()) as {
      error: string;
      alreadyFullText?: boolean;
    };
    expect(emptyErrBody.alreadyFullText).toBe(false);
    expect(
      db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .pluck()
        .get('art-short-sel'),
    ).toBe('');
  });

  it('replaces bloated feed HTML with a shorter selector-matched body on { force: true } (#170) and returns 502 on transient publisher errors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-bloated',
      'https://example.com/bloated.xml',
      'Bloated Feed',
      'article .clean-prose',
      now,
      now,
    );
    const bloatedHtml = `<p>${'Newsletter footer promo and related links bloat. '.repeat(20)}</p>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('art-bloated', 'feed-bloated', 'https://example.com/bloated-post', 'Bloated Story', 'Deck', ?, 'full', ?, ?, ?)`,
    ).run(bloatedHtml, now, now, now);

    vi.mocked(archiveMod.fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Bloated Story',
      content:
        '<p>Concise clean publisher prose matched directly by the configured CSS selector.</p>',
      imageUrl: undefined,
      selectorMatched: true,
    });

    const forcedRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-bloated' },
      request: new Request(
        'http://localhost/api/articles/art-bloated/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);

    expect(forcedRes.status).toBe(200);
    const stored = db
      .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
      .get('art-bloated') as { content: string; body_origin: string };
    expect(stored.body_origin).toBe('crawled');
    expect(stored.content).toContain(
      'Concise clean publisher prose matched directly',
    );

    // Transient publisher 503 surfaces HTTP 502 with upstream diagnostic message
    vi.mocked(archiveMod.fetchPublisherArticle).mockRejectedValueOnce(
      Object.assign(new Error('Publisher returned HTTP 503'), {
        httpStatus: 503,
        retryable: true,
      }),
    );
    const transientRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-bloated' },
      request: new Request(
        'http://localhost/api/articles/art-bloated/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(transientRes.status).toBe(502);
    const transientBody = (await transientRes.json()) as { error: string };
    expect(transientBody.error).toContain('503');
  });

  it('keeps ready AI on matching 1,600-char prefixes, scopes ranking refresh to the target unread article without bumping feedback revision, and skips read items', async () => {
    const routeModule = await import('./+server');
    expect(Object.keys(routeModule)).toEqual(['POST']);

    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { getRankingFeedbackRevision } =
      await import('#lib/server/ranking-freshness.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('feed-eq-manual', 'https://example.com/rss', 'Manual Feed', now, now);

    const prefix1700 =
      'Deep systems architecture analysis lead paragraph. '.repeat(34);
    const body2300 = `${prefix1700}${'Additional ranking context paragraph. '.repeat(18)}`;
    expect(prefix1700.length).toBeGreaterThan(1600);
    expect(prefix1700.length).toBeLessThan(2100);
    expect(body2300.length).toBeGreaterThan(2200);

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, heuristic_score, jev_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-eq-manual', ?, ?, 'Lead summary', ?, ?, 50, 0.87, 80, ?, ?, ?)`,
    );
    const insertAi = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Ready AI summary', 0.9, 0.8, 0.8, 'ready', ?, ?)`,
    );

    insertArticle.run(
      'art-prefix-rank-change',
      'https://example.com/p-rank',
      'Prefix Match Rank Change',
      `<p>${prefix1700}</p>`,
      0,
      now,
      now,
      now,
    );
    insertAi.run('m-p-rank', 'art-prefix-rank-change', now, now);

    insertArticle.run(
      'art-prefix-both-same',
      'https://example.com/p-same',
      'Prefix Match Both Same',
      `<p>${body2300}</p>`,
      0,
      now,
      now,
      now,
    );
    insertAi.run('m-p-same', 'art-prefix-both-same', now, now);

    insertArticle.run(
      'art-read-manual',
      'https://example.com/p-read',
      'Read Manual Fetch',
      '<p>Short stub before reading</p>',
      1,
      now,
      now,
      now,
    );
    insertAi.run('m-p-read', 'art-read-manual', now, now);

    insertArticle.run(
      'art-sibling-untouched',
      'https://example.com/p-sibling',
      'Sibling Article',
      '<p>Sibling text</p>',
      0,
      now,
      now,
      now,
    );
    insertAi.run('m-p-sib', 'art-sibling-untouched', now, now);

    const revBefore = getRankingFeedbackRevision();

    // 1. Unchanged 1,600-char prefix, changed 2,200-char excerpt -> keeps ready AI, refreshes ranking ONLY for target
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Prefix Match Rank Change',
      content: `<article><p>${body2300} Publisher conclusion paragraph.</p></article>`,
      imageUrl: undefined,
    });
    const res1 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-prefix-rank-change' },
    } as Parameters<typeof POST>[0]);
    expect(res1.status).toBe(200);
    expect(getRankingFeedbackRevision()).toBe(revBefore);
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-prefix-rank-change'),
    ).toBe('ready');
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-prefix-rank-change'),
    ).toBeNull();
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-sibling-untouched'),
    ).toBe(0.87);
    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').pluck().all(),
    ).toEqual(['art-prefix-rank-change']);

    // 2. Unchanged 2,200-char excerpt -> keeps BOTH ready AI and jev_score
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Prefix Match Both Same',
      content: `<article><p>${body2300} Extra appendix past 2,200 chars.</p></article>`,
      imageUrl: undefined,
    });
    const res2 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-prefix-both-same' },
    } as Parameters<typeof POST>[0]);
    expect(res2.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-prefix-both-same'),
    ).toBe('ready');
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-prefix-both-same'),
    ).toBe(0.87);

    // 3. Interactive manual fetch on a read article preserves ready summary as stale, keeps jev_score, indexes FTS5, and queues interactive AI without ranking refresh
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Read Manual Fetch',
      content:
        '<article><p>Complete publisher text Manualreadftstoken extracted after opening.</p></article>',
      imageUrl: undefined,
    });
    const res3 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-read-manual' },
    } as Parameters<typeof POST>[0]);
    expect(res3.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-read-manual'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Ready AI summary',
      processed_at: null,
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-read-manual'),
    ).toBe(0.87);
    expect(
      db
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'Manualreadftstoken'",
        )
        .all(),
    ).toEqual([{ article_id: 'art-read-manual' }]);

    // Prefix-equivalent cases queued 0 AI jobs; interactive read upgrade queued 1 interactive AI job; only art-prefix-rank-change is in ranking_refresh_queue
    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') as articleId, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process'",
        )
        .all(),
    ).toEqual([{ articleId: 'art-read-manual', interactive: 1 }]);
    expect(
      db.prepare('SELECT article_id FROM ranking_refresh_queue').pluck().all(),
    ).toEqual(['art-prefix-rank-change']);
  });

  it('enforces session auth, aligns interactive hide_on_open with #219/#221, blocks manual_hide and background preference_model auto-hide, and marks ready metadata stale when AI is disabled', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { isAiProcessingConfigured } =
      await import('#lib/server/ai/runtime.ts');
    const { canAnalyzeExistingArticle } =
      await import('#lib/server/ai/eligibility.ts');
    const { enqueueAiBackfill } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    const unauthRes = await POST({
      locals: {},
      params: { id: 'missing-auth' },
    } as Parameters<typeof POST>[0]);
    expect(unauthRes.status).toBe(401);

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-int', 'https://example.com/int.xml', 'Interactive', now, now);

    // 1a. Unanalyzed hide_on_open article (read = 1, hidden = 1, saved = 0) -> queues interactive AI enrichment
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-hide-open', 'feed-int', 'https://example.com/ho', 'Hide On Open', 'Short stub', '<p>Short stub</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-ho', 'art-hide-open', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Hide On Open',
      content:
        '<article><p>Substantive full publisher article extracted while reading with hide_on_open active.</p></article>',
      imageUrl: undefined,
    });
    const hoRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hide-open' },
    } as Parameters<typeof POST>[0]);
    expect(hoRes.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-hide-open'",
        )
        .get(),
    ).toEqual({ status: 'queued', interactive: 1 });
    expect(canAnalyzeExistingArticle('art-hide-open', { db })).toBe(true);

    // 1b. Already-ready unsaved hide_on_open article (#219/#221) -> preserves ready metadata & jev_score with 0 AI jobs
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, jev_score, fetched_at, created_at, updated_at)
       VALUES ('art-hide-open-ready', 'feed-int', 'https://example.com/ho-ready', 'Hide On Open Ready', 'Short stub', '<p>Short stub</p>', 1, 1, 0, 0.88, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-ho-ready', 'art-hide-open-ready', 'Preserved hide_on_open summary', 'ready', ?, ?)`,
    ).run(now, now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Hide On Open Ready',
      content:
        '<article><p>Expanded publisher body for an already-ready hide_on_open article.</p></article>',
      imageUrl: undefined,
    });
    const hoReadyRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-hide-open-ready' },
    } as Parameters<typeof POST>[0]);
    expect(hoReadyRes.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hide-open-ready'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Preserved hide_on_open summary',
      processed_at: now,
    });
    expect(
      db
        .prepare('SELECT jev_score FROM articles WHERE id = ?')
        .pluck()
        .get('art-hide-open-ready'),
    ).toBe(0.88);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-hide-open-ready'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 2a. Explicitly hidden unsaved article (manual_hide) -> saves text & FTS5, queues 0 AI jobs
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-explicit-hide', 'feed-int', 'https://example.com/eh', 'Explicit Hide', 'Short stub', '<p>Short stub</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp)
       VALUES ('ui-eh', 'art-explicit-hide', 'hide', ?)`,
    ).run(now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Explicit Hide',
      content:
        '<article><p>Full body for explicitly hidden article Explicithideftstoken.</p></article>',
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
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-explicit-hide'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 2b. Preference-model auto-hidden article without interactive upgrade -> blocked from background AI
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-pref-hide', 'feed-int', 'https://example.com/ph', 'Pref Auto Hide', 'Short stub', '<p>Substantive body text</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-ph', 'art-pref-hide', 'hide', ?, '{"auto":true,"reason":"preference_model"}')`,
    ).run(now);
    expect(canAnalyzeExistingArticle('art-pref-hide', { db })).toBe(false);

    // 3. Content upgrade while AI is disabled marks ready metadata stale (processed_at = NULL) on visible read & saved articles so backfill re-enqueues when AI is re-enabled
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-ai-off', 'feed-int', 'https://example.com/off', 'Edited While Disabled', 'Short stub', '<p>Short stub</p>', 1, 0, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-off', 'art-ai-off', 'Summary before offline edit', 'ready', ?, ?)`,
    ).run(now, now);

    vi.mocked(isAiProcessingConfigured).mockReturnValueOnce(false);
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Edited While Disabled',
      content:
        '<article><p>Updated full text loaded while AI processing was temporarily disabled.</p></article>',
      imageUrl: undefined,
    });
    const offRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-ai-off' },
    } as Parameters<typeof POST>[0]);
    expect(offRes.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-ai-off'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Summary before offline edit',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-ai-off'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // Re-enabling AI and running backfill picks up the interactive crawl upgrade with stale ready metadata
    enqueueAiBackfill({ now: now + 100 });
    expect(
      db
        .prepare(
          "SELECT status FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-ai-off'",
        )
        .get(),
    ).toEqual({ status: 'queued' });
  });
});
