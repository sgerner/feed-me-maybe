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
    fetchArchivedArticle: vi.fn(actual.fetchArchivedArticle),
  };
});
vi.mock('#lib/server/poller.ts', () => ({
  wakePoller: vi.fn(),
}));
vi.mock('#lib/server/ai/runtime.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/ai/runtime.ts')>();
  return {
    ...actual,
    isAiProcessingConfigured: vi.fn(() => true),
    getConfiguredAiClient: vi.fn(),
  };
});

import { GET, POST } from './+server';

describe('POST /api/articles/[id]/content', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-content-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const actualArchive = await vi.importActual<
      typeof import('#lib/server/archive.ts')
    >('#lib/server/archive.ts');
    const { fetchPublisherArticle, fetchArchivedArticle } =
      await import('#lib/server/archive.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(fetchPublisherArticle).mockReset();
    vi.mocked(fetchArchivedArticle)
      .mockReset()
      .mockImplementation(actualArchive.fetchArchivedArticle);
    vi.mocked(wakePoller).mockClear();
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
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 40, 85, ?, ?, ?)`,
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
    expect(body.ai_summary).toBe('Old AI summary');

    const art = db
      .prepare(
        'SELECT content, image_url, heuristic_score, combined_score FROM articles WHERE id = ?',
      )
      .get('art-upgrade') as {
      content: string;
      image_url: string;
      heuristic_score: number;
      combined_score: number | null;
    };
    expect(art.content).toContain('Full extracted article body');
    expect(art.image_url).toBe('https://example.com/hero.jpg');
    expect(art.heuristic_score).toBe(50);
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

  it('replaces 2,682-character noisy Readability output with shorter clean selector output without HTTP 422 when feed selector rules are active or force is true', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    const noisyPlainText = 'N'.repeat(2682);
    const noisyHtml = `<p>${noisyPlainText}</p>`;
    expect(noisyPlainText).toHaveLength(2682);

    db.prepare(
      'INSERT INTO feeds (id, url, title, fetch_full_text, css_selector, remove_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)',
    ).run(
      'feed-clean-selectors',
      'https://example.com/noisy-rss',
      'Selector Cleaned Feed',
      'article .entry-content',
      '.related-posts, .newsletter-signup',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'art-noisy-readability',
      'feed-clean-selectors',
      'https://example.com/noisy-story',
      'Clean Story',
      'Short feed summary',
      noisyHtml,
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Clean Story',
      content:
        '<p>Concise clean article body after stripping related widgets and newsletter blocks.</p>',
      imageUrl: undefined,
    });

    const selectorRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-noisy-readability' },
    } as Parameters<typeof POST>[0]);

    expect(selectorRes.status).toBe(200);
    expect(fetchPublisherArticle).toHaveBeenCalledWith(
      'https://example.com/noisy-story',
      undefined,
      'article .entry-content',
      '.related-posts, .newsletter-signup',
    );
    const storedAfterSelector = db
      .prepare('SELECT content FROM articles WHERE id = ?')
      .get('art-noisy-readability') as { content: string };
    expect(storedAfterSelector.content).toContain(
      'Concise clean article body after stripping related widgets',
    );

    // Also replaces longer HTML on a plain feed when force: true is passed
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-force-reload',
      'https://example.com/plain-rss',
      'Plain',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)`,
    ).run(
      'art-force-reload',
      'feed-force-reload',
      'https://example.com/force-story',
      'Force Story',
      noisyHtml,
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Force Story',
      content: '<p>Clean reloaded article text.</p>',
      imageUrl: undefined,
    });

    const forceRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-force-reload' },
      request: new Request(
        'http://localhost/api/articles/art-force-reload/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
      url: new URL('http://localhost/api/articles/art-force-reload/content'),
    } as Parameters<typeof POST>[0]);

    expect(forceRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT content FROM articles WHERE id = ?')
        .get('art-force-reload'),
    ).toEqual({ content: '<p>Clean reloaded article text.</p>' });
  });

  it('allows forced shorter CSS-selector replacement over bloated RSS HTML (#170) and returns 502 on transient publisher errors', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).run(
      'feed-shorter-sel',
      'https://example.com/bloated-rss',
      'Bloated Chrome Feed',
      'article.clean-prose',
      now,
      now,
    );
    const bloatedRss = `<div class="sidebar">${'Related link newsletter signup cookie banner '.repeat(15)}</div><p>Short teaser.</p>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Short teaser.', ?, 'full', ?, ?, ?)`,
    ).run(
      'art-shorter-sel',
      'feed-shorter-sel',
      'https://example.com/clean-post',
      'Clean Post',
      bloatedRss,
      now,
      now,
      now,
    );

    const cleanSelectedHtml =
      '<p>Clean CSS-selected article prose focused strictly on the story body with more than eighty characters of real text.</p>';
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Clean Post',
      content: cleanSelectedHtml,
      selectorMatched: true,
    });

    const forcedRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-shorter-sel' },
      request: new Request(
        'http://localhost/api/articles/art-shorter-sel/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(forcedRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
        .get('art-shorter-sel'),
    ).toEqual({
      content: cleanSelectedHtml,
      body_origin: 'crawled',
    });

    // Transient publisher HTTP 429 with Retry-After surfaces 502 with retryAt and persists Retry-After
    // so an immediate reader open (/articles/[id]) honors the publisher deadline instead of re-fetching.
    const retryAfterDeadline = Date.now() + 90_000;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('art-manual-429', 'feed-shorter-sel', 'https://example.com/rate-limited-post', 'Rate Limited Post', 'Short stub', '<p>Short stub</p>', 'summary', ?, ?, ?)`,
    ).run(now, now, now);
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: '',
      content: '',
      retryable: true,
      httpStatus: 429,
      retryAt: retryAfterDeadline,
      error: 'Publisher rate limited requests (HTTP 429)',
    });
    const transientRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-manual-429' },
      request: new Request(
        'http://localhost/api/articles/art-manual-429/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(transientRes.status).toBe(502);
    const transientJson = (await transientRes.json()) as {
      error: string;
      retryAt?: number;
    };
    expect(transientJson.retryAt).toBe(retryAfterDeadline);

    const { load: loadArticlePage } =
      await import('../../../../articles/[id]/+page.server');
    vi.mocked(fetchPublisherArticle).mockClear();
    const pageData = (await loadArticlePage({
      params: { id: 'art-manual-429' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-manual-429?mode=app'),
    } as never)) as { crawlStatus: string };
    expect(pageData.crawlStatus).toBe('failed');
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
  });

  it('keeps ready AI on matching 1,600-char prefixes, preserves the feedback revision, and refreshes changed summaries on read articles', async () => {
    const routeModule = await import('./+server');
    expect(Object.keys(routeModule).sort()).toEqual(['GET', 'POST']);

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
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-eq-manual', ?, ?, 'Lead summary', ?, ?, 50, 80, ?, ?, ?)`,
    );
    const insertAi = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, ai_relevance_score, quality_score, novelty_score, analysis_status, processed_at, created_at)
       VALUES (?, ?, 'Ready AI summary', 0.9, 0.8, 0.8, 'ready', ?, ?)`,
    );

    insertArticle.run(
      'art-prefix-match',
      'https://example.com/p-match',
      'Prefix Match',
      `<p>${prefix1700}</p>`,
      0,
      now,
      now,
      now,
    );
    insertAi.run('m-p-match', 'art-prefix-match', now, now);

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

    const revBefore = getRankingFeedbackRevision();

    // 1. Unchanged 1,600-char prefix, changed 2,200-char excerpt -> keeps ready AI
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Prefix Match',
      content: `<article><p>${body2300} Publisher conclusion paragraph.</p></article>`,
      imageUrl: undefined,
    });
    const res1 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-prefix-match' },
    } as Parameters<typeof POST>[0]);
    expect(res1.status).toBe(200);
    expect(getRankingFeedbackRevision()).toBe(revBefore);
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-prefix-match'),
    ).toBe('ready');

    // 2. Unchanged 2,200-char excerpt -> keeps ready AI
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

    // 3. Interactive manual fetch on a read article preserves ready summary as stale, keeps indexes FTS5, and queues interactive AI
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
        .prepare(
          "SELECT article_id FROM article_search WHERE article_search MATCH 'Manualreadftstoken'",
        )
        .all(),
    ).toEqual([{ article_id: 'art-read-manual' }]);

    expect(
      db
        .prepare(
          "SELECT json_extract(payload, '$.articleId') as articleId, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process'",
        )
        .all(),
    ).toEqual([{ articleId: 'art-read-manual', interactive: 1 }]);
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

    // 1b. Already-ready unsaved hide_on_open article -> marks ready metadata stale (processed_at = NULL), preserves last-good summary & and queues 1 interactive AI job
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-hide-open-ready', 'feed-int', 'https://example.com/ho-ready', 'Hide On Open Ready', 'Short stub', '<p>Short stub</p>', 1, 1, 0, ?, ?, ?)`,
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
    expect(await hoReadyRes.json()).toMatchObject({
      ai_summary: 'Preserved hide_on_open summary',
    });
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hide-open-ready'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Preserved hide_on_open summary',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-hide-open-ready'",
        )
        .all(),
    ).toEqual([{ status: 'queued', interactive: 1 }]);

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
    expect(await offRes.json()).toMatchObject({
      ai_summary: 'Summary before offline edit',
    });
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

  it('recomputes the local score using ready AI metadata when upgrading a hide_on_open article via recordInteraction', async () => {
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
      `INSERT INTO articles (id, feed_id, url, title, summary, content, heuristic_score, combined_score, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 60, 86, ?, ?, ?)`,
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
      .prepare('SELECT hidden, read, combined_score FROM articles WHERE id = ?')
      .get('art-hoo-scored') as {
      hidden: number;
      read: number;
      combined_score: number | null;
    };
    expect(updated.hidden).toBe(1);
    expect(updated.read).toBe(1);
    expect(updated.combined_score).toBe(67);

    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-scored'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Cached AI summary',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = ?",
        )
        .get('art-hoo-scored'),
    ).toEqual({ status: 'queued', interactive: 1 });
    expect(
      db.prepare("SELECT status FROM jobs WHERE id = 'crawl-hoo-scored'").get(),
    ).toEqual({ status: 'completed' });
    expect(wakePoller).toHaveBeenCalledTimes(1);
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

  it('allows { force: true } to replace boilerplate-heavy stored content with cleaner shorter >= 80-char extracted prose', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, created_at, updated_at)
       VALUES ('feed-force-sel', 'https://example.com/sel-rss', 'Force Refresh Feed', ?, ?)`,
    ).run(now, now);
    const bloatedHtml = `<p>${'Navigation chrome and footer boilerplate clutter. '.repeat(12)}</p>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-force-clean', 'feed-force-sel', 'https://example.com/sel-post', 'Clean Selector Story', 'Short teaser.', ?, ?, ?, ?)`,
    ).run(bloatedHtml, now, now, now);

    const cleanExtracted =
      '<p>Clean selector-targeted article prose exceeding eighty characters without any surrounding navigation boilerplate.</p>';

    // Without force, shorter extracted text is rejected with 422 alreadyFullText
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Clean Selector Story',
      content: cleanExtracted,
      imageUrl: undefined,
    });
    const unforced = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-force-clean' },
    } as Parameters<typeof POST>[0]);
    expect(unforced.status).toBe(422);
    expect(await unforced.json()).toMatchObject({ alreadyFullText: true });

    // With { force: true }, cleaner shorter prose (> summary and >= 80 chars) replaces the bloated feed HTML
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Clean Selector Story',
      content: cleanExtracted,
      imageUrl: undefined,
    });
    const forced = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-force-clean' },
      request: new Request(
        'http://localhost/api/articles/art-force-clean/content',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(forced.status).toBe(200);
    const body = (await forced.json()) as { content: string };
    expect(body.content).toContain(
      'Clean selector-targeted article prose exceeding eighty characters',
    );
  });

  it('enforces manual versus automatic retry boundaries and forced-shorter replacement even below 65 chars (#170)', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { PublisherFetchError, fetchPublisherArticle } =
      await import('#lib/server/archive.ts');
    const { ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS } =
      await import('#lib/server/feed/job-queue.ts');
    const { load: loadArticlePage } =
      await import('../../../../articles/[id]/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, css_selector, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?)',
    ).run(
      'feed-manual-vs-auto',
      'https://example.com/manual-vs-auto-rss',
      'Manual vs Auto Feed',
      '.entry-clean',
      now,
      now,
    );

    // 1. selectorMatched: true replaces a longer bloated body even without force: true
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'crawled', ?, ?, ?)`,
    ).run(
      'art-selector-nonforce',
      'feed-manual-vs-auto',
      'https://example.com/selector-nonforce',
      'Selector Non-Force',
      'Short teaser.',
      '<p>Bloated Readability extraction containing sidebar widgets, related articles, and newsletter chrome around the real prose.</p>',
      now,
      now,
      now,
    );
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Selector Non-Force',
      content: '<p>Concise clean selector body.</p>',
      selectorMatched: true,
    });
    const selectorNonForceRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-selector-nonforce' },
    } as Parameters<typeof POST>[0]);
    expect(selectorNonForceRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
        .get('art-selector-nonforce'),
    ).toEqual({
      content: '<p>Concise clean selector body.</p>',
      body_origin: 'crawled',
    });

    // 2. { force: true } without selectorMatched replaces a longer bloated body with a concise (< 65 chars) clean body
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'crawled', ?, ?, ?)`,
    ).run(
      'art-concise-force',
      'feed-manual-vs-auto',
      'https://example.com/concise-force',
      'Concise Force Refresh',
      'Short summary stub.',
      '<p>Previously stored verbose article body with outdated boilerplate text that is longer than the refreshed publisher copy.</p>',
      now,
      now,
      now,
    );
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Concise Force Refresh',
      content: '<p>Updated concise publisher article body.</p>',
      selectorMatched: false,
    });
    const conciseForceRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-concise-force' },
      request: new Request(
        'http://localhost/api/articles/art-concise-force/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(conciseForceRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT content, body_origin FROM articles WHERE id = ?')
        .get('art-concise-force'),
    ).toEqual({
      content: '<p>Updated concise publisher article body.</p>',
      body_origin: 'crawled',
    });

    // 3. Thrown PublisherFetchError (HTTP 503) surfaces HTTP 502 and records transient cooldown
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES ('art-thrown-503', 'feed-manual-vs-auto', 'https://example.com/thrown-503', 'Thrown 503', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(now, now, now);
    vi.mocked(fetchPublisherArticle).mockRejectedValueOnce(
      new PublisherFetchError('Publisher returned HTTP 503', {
        retryable: true,
        httpStatus: 503,
      }),
    );
    const thrown503Res = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-thrown-503' },
    } as Parameters<typeof POST>[0]);
    expect(thrown503Res.status).toBe(502);

    // Automatic reader open during the 5-minute transient cooldown (no Retry-After header) does NOT re-fetch,
    // whereas explicit manual POST /api/articles/[id]/content bypasses the cooldown and upgrades the article.
    vi.mocked(fetchPublisherArticle).mockClear();
    const autoDuringCooldown = (await loadArticlePage({
      params: { id: 'art-thrown-503' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-thrown-503?mode=app'),
    } as never)) as { crawlStatus: string };
    expect(autoDuringCooldown.crawlStatus).toBe('failed');
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    const failedJobBeforeManual = db
      .prepare(
        `SELECT status, result, completed_at FROM jobs
         WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-thrown-503'`,
      )
      .get() as { status: string; result: string; completed_at: number };
    expect(failedJobBeforeManual.status).toBe('failed');
    const parsedCooldown = JSON.parse(failedJobBeforeManual.result) as {
      cooldownUntil?: number;
    };
    expect(parsedCooldown.cooldownUntil).toBeGreaterThanOrEqual(
      failedJobBeforeManual.completed_at +
        ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS -
        1_000,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Thrown 503 Recovered',
      content:
        '<p>Recovered full publisher article text after explicit manual retry button click.</p>',
      selectorMatched: true,
    });
    const manualBypassCooldownRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-thrown-503' },
    } as Parameters<typeof POST>[0]);
    expect(manualBypassCooldownRes.status).toBe(200);
    expect(
      db
        .prepare('SELECT body_origin FROM articles WHERE id = ?')
        .get('art-thrown-503'),
    ).toEqual({ body_origin: 'crawled' });
    expect(
      db
        .prepare(
          `SELECT status FROM jobs
           WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = 'art-thrown-503'`,
        )
        .get(),
    ).toEqual({ status: 'completed' });

    // 4. Permanent HTTP 404 tombstone blocks automatic reader open even after cooldown window,
    // while explicit manual POST /api/articles/[id]/content still retries on demand.
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, read, fetched_at, created_at, updated_at)
       VALUES ('art-perm-404', 'feed-manual-vs-auto', 'https://example.com/perm-404', 'Perm 404', 'Teaser', '<p>Teaser</p>', 'summary', 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES ('job-perm-404', 'article_crawl', 'failed', ?, '{"retryable":false,"permanent":true,"httpStatus":404}', 'HTTP 404', 1, 1, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-perm-404',
        feedId: 'feed-manual-vs-auto',
        cssSelector: '.entry-clean',
        useProxy: false,
      }),
      now - ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS - 60_000,
      now - ARTICLE_CRAWL_TRANSIENT_COOLDOWN_MS - 60_000,
    );

    vi.mocked(fetchPublisherArticle).mockClear();
    const autoOnPerm404 = (await loadArticlePage({
      params: { id: 'art-perm-404' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/art-perm-404?mode=app'),
    } as never)) as { crawlStatus: string };
    expect(autoOnPerm404.crawlStatus).toBe('failed');
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Perm 404 Fixed Upstream',
      content:
        '<p>Publisher fixed broken slug and manual reader extraction succeeded immediately.</p>',
      selectorMatched: true,
    });
    const manualPermOverrideRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-perm-404' },
    } as Parameters<typeof POST>[0]);
    expect(manualPermOverrideRes.status).toBe(200);
    expect(
      db.prepare(`SELECT status FROM jobs WHERE id = 'job-perm-404'`).get(),
    ).toEqual({ status: 'completed' });
  });
  it('forwards feed User-Agent and attaches decrypted Authorization and Cookie only to matching feed origins', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { protectFeedSecret, buildBasicAuthorizationHeader } =
      await import('#lib/server/feed-auth.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (
        id, url, site_url, title, auth_username, auth_password, cookie_header, user_agent, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'feed-auth-content',
      'https://members.example.com/feed.xml',
      'https://external.example.net',
      'Members Feed',
      'alice',
      protectFeedSecret('secret-pw'),
      protectFeedSecret('sid=999'),
      'ReaderUA/2.0',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Stub', '<p>Stub</p>', ?, ?, ?),
              (?, ?, ?, ?, 'Stub', '<p>Stub</p>', ?, ?, ?)`,
    ).run(
      'art-auth-same',
      'feed-auth-content',
      'https://members.example.com/stories/42',
      'Protected Story',
      now,
      now,
      now,
      'art-auth-cross',
      'feed-auth-content',
      'https://external.example.net/stories/42',
      'Outbound Link Story',
      now,
      now,
      now,
    );

    vi.mocked(fetchPublisherArticle).mockResolvedValue({
      title: 'Full Story',
      content:
        '<p>Full authenticated story body extracted from publisher with detailed paragraphs.</p>',
      imageUrl: undefined,
    });

    const sameRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-auth-same' },
    } as Parameters<typeof POST>[0]);
    expect(sameRes.status).toBe(200);
    expect(fetchPublisherArticle).toHaveBeenLastCalledWith(
      'https://members.example.com/stories/42',
      undefined,
      undefined,
      {
        authorization: buildBasicAuthorizationHeader('alice', 'secret-pw'),
        cookie: 'sid=999',
        userAgent: 'ReaderUA/2.0',
        feedOrigin: 'https://members.example.com',
      },
    );

    const crossRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-auth-cross' },
    } as Parameters<typeof POST>[0]);
    expect(crossRes.status).toBe(200);
    expect(fetchPublisherArticle).toHaveBeenLastCalledWith(
      'https://external.example.net/stories/42',
      undefined,
      undefined,
      {
        userAgent: 'ReaderUA/2.0',
        feedOrigin: 'https://members.example.com',
      },
    );
  });

  it('supports mode: "archive", calls fetchArchivedArticle, persists archiveUrl in jobs.result, and supports forced archive refresh', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle, fetchArchivedArticle } =
      await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, css_selector, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'feed-api-archive',
      'https://example.com/rss-arch',
      'Archive API Feed',
      'article.story-body',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'full', ?, ?, ?)`,
    ).run(
      'art-api-archive',
      'feed-api-archive',
      'https://example.com/posts/arch-1',
      'Archive API Story',
      'Lead teaser paragraph from RSS.',
      '<p>Lead teaser paragraph from RSS.</p><p>Second teaser paragraph before paywall.</p>',
      now,
      now,
      now,
    );

    // 1. Shorter snapshot stores into archive_content without overwriting content or settling crawl jobs
    vi.mocked(fetchArchivedArticle).mockResolvedValueOnce({
      archiveUrl: 'https://archive.is/newest/https://example.com/posts/arch-1',
      title: 'Archive API Story',
      content: '<p>Short mirror snippet.</p>',
    });

    const shorterRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-api-archive' },
      url: new URL('http://localhost/api/articles/art-api-archive/content'),
      request: new Request(
        'http://localhost/api/articles/art-api-archive/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive' }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(shorterRes.status).toBe(200);
    expect(await shorterRes.json()).toMatchObject({
      archiveUrl: 'https://archive.is/newest/https://example.com/posts/arch-1',
      archiveTitle: 'Archive API Story',
    });
    expect(fetchPublisherArticle).not.toHaveBeenCalled();

    // 2. Subsequent mode: 'archive' without force returns stored archive snapshot with zero mirror calls
    vi.mocked(fetchArchivedArticle).mockClear();
    const cachedRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-api-archive' },
      url: new URL('http://localhost/api/articles/art-api-archive/content'),
      request: new Request(
        'http://localhost/api/articles/art-api-archive/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive' }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(cachedRes.status).toBe(200);
    expect(fetchArchivedArticle).not.toHaveBeenCalled();
    expect(await cachedRes.json()).toMatchObject({
      content: '<p>Short mirror snippet.</p>',
      archiveContent: '<p>Short mirror snippet.</p>',
      archiveUrl: 'https://archive.is/newest/https://example.com/posts/arch-1',
      archiveTitle: 'Archive API Story',
    });

    // 3. Full archived snapshot with force: true -> 200, writes only archive columns, returns archiveUrl, and does not create/settle article_crawl jobs
    vi.mocked(fetchArchivedArticle).mockResolvedValueOnce({
      archiveUrl:
        'https://archive.is/20260701/https://example.com/posts/arch-1',
      title: 'Archive API Story',
      content:
        '<p>Lead teaser paragraph from RSS.</p><p>Complete archived full-text body recovered from mirror with detailed analysis and quotes.</p>',
      imageUrl: 'https://example.com/arch-hero.jpg',
    });

    const upgradeRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-api-archive' },
      url: new URL('http://localhost/api/articles/art-api-archive/content'),
      request: new Request(
        'http://localhost/api/articles/art-api-archive/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive', force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(upgradeRes.status).toBe(200);
    expect(fetchArchivedArticle).toHaveBeenLastCalledWith(
      'https://example.com/posts/arch-1',
      'Archive API Story',
      undefined,
      'article.story-body',
    );
    const upgradeBody = (await upgradeRes.json()) as {
      content: string;
      archiveContent?: string;
      archiveUrl?: string;
      imageUrl?: string;
    };
    expect(upgradeBody.archiveUrl).toBe(
      'https://archive.is/20260701/https://example.com/posts/arch-1',
    );
    expect(upgradeBody.imageUrl).toBe('https://example.com/arch-hero.jpg');
    expect(upgradeBody.content).toContain(
      'Complete archived full-text body recovered from mirror',
    );
    expect(upgradeBody.archiveContent).toContain(
      'Complete archived full-text body recovered from mirror',
    );

    const storedRow = db
      .prepare(
        'SELECT content, body_origin, archive_content, archive_url FROM articles WHERE id = ?',
      )
      .get('art-api-archive') as {
      content: string;
      body_origin: string;
      archive_content: string;
      archive_url: string;
    };
    expect(storedRow.body_origin).toBe('full');
    expect(storedRow.content).toBe(
      '<p>Lead teaser paragraph from RSS.</p><p>Second teaser paragraph before paywall.</p>',
    );
    expect(storedRow.archive_content).toContain(
      'Complete archived full-text body recovered from mirror',
    );
    expect(storedRow.archive_url).toBe(
      'https://archive.is/20260701/https://example.com/posts/arch-1',
    );

    const jobRow = db
      .prepare(
        "SELECT result FROM jobs WHERE type = 'article_crawl' AND json_extract(payload, '$.articleId') = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get('art-api-archive') as { result: string } | undefined;
    expect(jobRow).toBeUndefined();

    // 3. Forced archive refresh with distinct snapshot text -> 200 and updates archiveUrl
    vi.mocked(fetchArchivedArticle).mockResolvedValueOnce({
      archiveUrl:
        'https://web.archive.org/web/20260702/https://example.com/posts/arch-1',
      title: 'Archive API Story',
      content:
        '<p>Refreshed Wayback Machine snapshot with corrected paragraphs and updated archival text.</p>',
    });

    const refreshRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-api-archive' },
      url: new URL('http://localhost/api/articles/art-api-archive/content'),
      request: new Request(
        'http://localhost/api/articles/art-api-archive/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive', force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      archiveUrl:
        'https://web.archive.org/web/20260702/https://example.com/posts/arch-1',
    });
  });

  it('rejects invalid mode values with 400 and enforces SSRF checks in mode: "archive"', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-ssrf-arch', 'https://example.com/rss', 'SSRF Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Stub', '<p>Stub</p>', ?, ?, ?)`,
    ).run(
      'art-ssrf-arch',
      'feed-ssrf-arch',
      'http://127.0.0.1:8080/internal-admin',
      'Loopback Article',
      now,
      now,
      now,
    );

    const invalidModeRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-ssrf-arch' },
      url: new URL('http://localhost/api/articles/art-ssrf-arch/content'),
      request: new Request(
        'http://localhost/api/articles/art-ssrf-arch/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'iframe' }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(invalidModeRes.status).toBe(400);

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const ssrfBlockedRes = await POST({
        locals: { sessionId: 'sess-1' },
        params: { id: 'art-ssrf-arch' },
        url: new URL('http://localhost/api/articles/art-ssrf-arch/content'),
        request: new Request(
          'http://localhost/api/articles/art-ssrf-arch/content',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'archive' }),
          },
        ),
      } as Parameters<typeof POST>[0]);
      expect(ssrfBlockedRes.status).toBe(422);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('honors force: true on cluttered full feeds even when extracted prose is shorter while preserving feed_content, and forwards removeSelector in archive mode', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchArchivedArticle, fetchPublisherArticle } =
      await import('#lib/server/archive.ts');
    const { applyArticleContentUpgrade } =
      await import('#lib/server/feed/article-crawl.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, remove_selector, created_at, updated_at)
       VALUES ('feed-clutter-force', 'https://example.com/clutter.xml', 'Clutter Feed', 1, '.promo-banner', ?, ?)`,
    ).run(now, now);

    const clutteredFeedHtml = `<p>Lead paragraph from feed.</p><div class="promo-banner"><p>${'Repeated sponsor boilerplate and newsletter clutter. '.repeat(14)}</p></div>`;
    const cleanShorterProse =
      '<p>Clean publisher prose without the bloated sponsor banner, concise yet complete and well above minimum readable length.</p>';

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, feed_content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('art-clutter-bg', 'feed-clutter-force', 'https://example.com/clutter-bg', 'Clutter BG', 'Lead paragraph from feed.', ?, ?, 'full', ?, ?, ?)`,
    ).run(clutteredFeedHtml, clutteredFeedHtml, now, now, now);

    // 1. Unforced background crawl preserves length guard and does NOT replace longer full feed HTML
    const bgResult = applyArticleContentUpgrade('art-clutter-bg', {
      title: 'Clutter BG',
      content: cleanShorterProse,
      source: 'background_crawl',
    });
    expect(bgResult.upgraded).toBe(false);

    // 2. Explicit manual trigger with force: true replaces content while preserving feed_content
    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Clutter BG',
      content: cleanShorterProse,
    });
    const forcedRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-clutter-bg' },
      url: new URL('http://localhost/api/articles/art-clutter-bg/content'),
      request: new Request(
        'http://localhost/api/articles/art-clutter-bg/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'app', force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(forcedRes.status).toBe(200);
    const forcedBody = (await forcedRes.json()) as { content: string };
    expect(forcedBody.content).toContain('Clean publisher prose');

    const afterForced = db
      .prepare(
        'SELECT content, feed_content, body_origin FROM articles WHERE id = ?',
      )
      .get('art-clutter-bg') as {
      content: string;
      feed_content: string;
      body_origin: string;
    };
    expect(afterForced.body_origin).toBe('crawled');
    expect(afterForced.content).toContain('Clean publisher prose');
    expect(afterForced.feed_content).toBe(clutteredFeedHtml);

    // 3. mode: 'archive' forwards removeSelector and leaves content/feed_content untouched
    vi.mocked(fetchArchivedArticle).mockResolvedValueOnce({
      archiveUrl: 'https://archive.ph/clean-snap',
      title: 'Archived Clean Title',
      content: '<p>Archived clean snapshot prose.</p>',
    });
    const archRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-clutter-bg' },
      url: new URL('http://localhost/api/articles/art-clutter-bg/content'),
      request: new Request(
        'http://localhost/api/articles/art-clutter-bg/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive', force: true }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(archRes.status).toBe(200);
    expect(fetchArchivedArticle).toHaveBeenLastCalledWith(
      'https://example.com/clutter-bg',
      'Clutter BG',
      undefined,
      undefined,
      { removeSelector: '.promo-banner' },
    );
    const afterArchive = db
      .prepare(
        'SELECT content, feed_content, archive_content, archive_title, archive_url FROM articles WHERE id = ?',
      )
      .get('art-clutter-bg') as {
      content: string;
      feed_content: string;
      archive_content: string;
      archive_title: string;
      archive_url: string;
    };
    expect(afterArchive.content).toContain('Clean publisher prose');
    expect(afterArchive.feed_content).toBe(clutteredFeedHtml);
    expect(afterArchive.archive_content).toContain(
      'Archived clean snapshot prose.',
    );
    expect(afterArchive.archive_title).toBe('Archived Clean Title');
    expect(afterArchive.archive_url).toBe('https://archive.ph/clean-snap');
  });

  it('skips interactive AI, stale-ready invalidation, and backfill for unsaved filter_rule auto-hides while keeping saved filter_rule bookmarks eligible', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle } = await import('#lib/server/archive.ts');
    const { canAnalyzeExistingArticle } =
      await import('#lib/server/ai/eligibility.ts');
    const { enqueueAiBackfill } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'feed-fr',
      'https://example.com/fr.xml',
      'Filter Rule Feed',
      now,
      now,
    );

    // 1. Unanalyzed unsaved filter_rule auto-hidden article -> upgrades text, queues 0 AI jobs, stays excluded from backfill
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-fr-unanalyzed', 'feed-fr', 'https://example.com/fr-1', 'Sponsored Unanalyzed', 'Short stub', '<p>Short stub</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-fr-1', 'art-fr-unanalyzed', 'hide', ?, '{"auto":true,"reason":"filter_rule","rule_type":"block","matched_rule":"Sponsored"}')`,
    ).run(now);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Sponsored Unanalyzed',
      content:
        '<article><p>Substantive full body extracted for an unsaved filter_rule hidden article.</p></article>',
      imageUrl: undefined,
    });
    const res1 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-fr-unanalyzed' },
    } as Parameters<typeof POST>[0]);
    expect(res1.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-fr-unanalyzed'",
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      canAnalyzeExistingArticle('art-fr-unanalyzed', { interactive: true, db }),
    ).toBe(false);
    expect(
      canAnalyzeExistingArticle('art-fr-unanalyzed', {
        interactive: false,
        db,
      }),
    ).toBe(false);

    // 2. Already-ready unsaved filter_rule auto-hidden article -> upgrades text, keeps ready processed_at intact (not stale), queues 0 AI jobs
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-fr-ready', 'feed-fr', 'https://example.com/fr-2', 'Sponsored Ready', 'Short stub', '<p>Short stub</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-fr-2', 'art-fr-ready', 'hide', ?, '{"auto":true,"reason":"filter_rule","rule_type":"block","matched_rule":"Sponsored"}')`,
    ).run(now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-fr-ready', 'art-fr-ready', 'Existing summary', 'ready', ?, ?)`,
    ).run(now - 5000, now - 5000);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Sponsored Ready',
      content:
        '<article><p>Expanded publisher content for an already-ready unsaved filter_rule hidden article.</p></article>',
      imageUrl: undefined,
    });
    const res2 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-fr-ready' },
    } as Parameters<typeof POST>[0]);
    expect(res2.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-fr-ready'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Existing summary',
      processed_at: now - 5000,
    });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-fr-ready'",
        )
        .pluck()
        .get(),
    ).toBe(0);

    enqueueAiBackfill({ now: now + 1000 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') IN ('art-fr-unanalyzed', 'art-fr-ready')",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // 3. Saved filter_rule auto-hidden bookmark -> marks ready metadata stale and queues interactive AI
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-fr-saved', 'feed-fr', 'https://example.com/fr-3', 'Sponsored Saved', 'Short stub', '<p>Short stub</p>', 1, 1, 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('ui-fr-3', 'art-fr-saved', 'hide', ?, '{"auto":true,"reason":"filter_rule","rule_type":"block","matched_rule":"Sponsored"}')`,
    ).run(now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-fr-saved', 'art-fr-saved', 'Old bookmark summary', 'ready', ?, ?)`,
    ).run(now - 5000, now - 5000);

    vi.mocked(fetchPublisherArticle).mockResolvedValueOnce({
      title: 'Sponsored Saved',
      content:
        '<article><p>Expanded publisher content for a saved filter_rule hidden bookmark.</p></article>',
      imageUrl: undefined,
    });
    const res3 = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-fr-saved' },
    } as Parameters<typeof POST>[0]);
    expect(res3.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT analysis_status, summary, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-fr-saved'),
    ).toEqual({
      analysis_status: 'ready',
      summary: 'Old bookmark summary',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          "SELECT status, json_extract(payload, '$.interactive') as interactive FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-fr-saved'",
        )
        .all(),
    ).toEqual([{ status: 'queued', interactive: 1 }]);
  });

  it('applies url_rewrite_rules in mode=archive and returns SSRF rewrite error instead of missing publisher URL', async () => {
    const { fetchArchivedArticle } = await import('#lib/server/archive.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, url_rewrite_rules, created_at, updated_at)
       VALUES
         ('feed-arch-rw', 'https://www.npr.org/rss', 'NPR Archive', 1, 'rewrite("^https://www\\\\.npr\\\\.org/(.+)$"|"https://text.npr.org/$1")', ?, ?),
         ('feed-arch-ssrf', 'https://ssrf.example/rss', 'SSRF Archive', 1, 'rewrite("^https://ssrf\\\\.example/(.+)$"|"http://127.0.0.1/$1")', ?, ?)`,
    ).run(now, now, now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES
         ('art-arch-rw', 'feed-arch-rw', 'https://www.npr.org/2026/story', 'NPR Story', 'Summary', '<p>Summary</p>', ?, ?, ?),
         ('art-arch-ssrf', 'feed-arch-ssrf', 'https://ssrf.example/secret', 'SSRF Story', 'Summary', '<p>Summary</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);

    vi.mocked(fetchArchivedArticle).mockResolvedValueOnce({
      archiveUrl: 'https://archive.is/newest/https://text.npr.org/2026/story',
      title: 'NPR Story',
      content: '<p>Archived rewritten NPR story content with full body.</p>',
    });

    const rwRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-arch-rw' },
      url: new URL('http://localhost/api/articles/art-arch-rw/content'),
      request: new Request(
        'http://localhost/api/articles/art-arch-rw/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive' }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(rwRes.status).toBe(200);
    expect(fetchArchivedArticle).toHaveBeenCalledWith(
      'https://text.npr.org/2026/story',
      'NPR Story',
      undefined,
    );

    vi.mocked(fetchArchivedArticle).mockClear();
    const ssrfRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-arch-ssrf' },
      url: new URL('http://localhost/api/articles/art-arch-ssrf/content'),
      request: new Request(
        'http://localhost/api/articles/art-arch-ssrf/content',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'archive' }),
        },
      ),
    } as Parameters<typeof POST>[0]);
    expect(ssrfRes.status).toBe(422);
    const ssrfBody = (await ssrfRes.json()) as { error?: string };
    expect(ssrfBody.error).toContain('Rewritten URL blocked');
    expect(ssrfBody.error).not.toBe('Article has no publisher URL');
    expect(fetchArchivedArticle).not.toHaveBeenCalled();
  });
});

describe('GET /api/articles/[id]/content', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-content-get-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { fetchPublisherArticle, fetchArchivedArticle } =
      await import('#lib/server/archive.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    vi.mocked(fetchPublisherArticle).mockReset();
    vi.mocked(fetchArchivedArticle).mockReset();
    vi.mocked(wakePoller).mockClear();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns HTTP 401 for unauthenticated requests', async () => {
    const response = await GET({
      locals: { sessionId: null },
      params: { id: 'art-any' },
    } as unknown as Parameters<typeof GET>[0]);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns HTTP 404 when the article does not exist', async () => {
    const response = await GET({
      locals: { sessionId: 'sess-1' },
      params: { id: 'missing-article' },
    } as Parameters<typeof GET>[0]);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Article not found' });
  });

  it('renders plain-text bodies into paragraphs like the reader does', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-text', 'https://example.com/text-rss', 'Text', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-text', 'feed-text', 'https://example.com/t', 'T', '', ?, ?, ?, ?)`,
    ).run('First paragraph.\n\nSecond paragraph.', now, now, now);

    const response = await GET({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-text' },
    } as Parameters<typeof GET>[0]);

    const { content } = (await response.json()) as { content: string };
    expect(content.match(/<p>/g)).toHaveLength(2);
  });

  it('returns sanitized stored content with clickable links and hasFullBody=true without triggering crawling', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle, fetchArchivedArticle } =
      await import('#lib/server/archive.ts');
    const { wakePoller } = await import('#lib/server/poller.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-get-1', 'https://example.com/rss', 'Example Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'full', ?, ?, ?)`,
    ).run(
      'art-full',
      'feed-get-1',
      'https://example.com/posts/hello',
      'Hello Post',
      'Short summary',
      '<p>Full note with <a href="/docs">relative link</a> and <script>alert(1)</script><img src="https://example.com/pic.png" onerror="evil()"></p>',
      now,
      now,
      now,
    );

    const response = await GET({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-full' },
    } as Parameters<typeof GET>[0]);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      content: string;
      hasFullBody: boolean;
      bodyOrigin: string;
    };
    expect(body.hasFullBody).toBe(true);
    expect(body.bodyOrigin).toBe('full');
    expect(body.content).toContain('Full note with');
    expect(body.content).toContain('href="https://example.com/docs"');
    expect(body.content).not.toContain('<script');
    expect(body.content).not.toContain('onerror');
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
    expect(fetchArchivedArticle).not.toHaveBeenCalled();
    expect(wakePoller).not.toHaveBeenCalled();
  });

  it('falls back to sanitized summary with hasFullBody=false when stored content is empty', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchPublisherArticle, fetchArchivedArticle } =
      await import('#lib/server/archive.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('feed-get-2', 'https://example.com/rss', 'Summary Feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'summary', ?, ?, ?)`,
    ).run(
      'art-summary-only',
      'feed-get-2',
      'https://example.com/posts/summary',
      'Summary Only Post',
      '<p>Summary with <a href="https://example.com/ref">reference</a><script>bad()</script></p>',
      '',
      now,
      now,
      now,
    );

    const response = await GET({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-summary-only' },
    } as Parameters<typeof GET>[0]);

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      content: string;
      hasFullBody: boolean;
      bodyOrigin: string;
    };
    expect(body.hasFullBody).toBe(false);
    expect(body.bodyOrigin).toBe('summary');
    expect(body.content).toContain('Summary with');
    expect(body.content).toContain('href="https://example.com/ref"');
    expect(body.content).not.toContain('<script');
    expect(fetchPublisherArticle).not.toHaveBeenCalled();
    expect(fetchArchivedArticle).not.toHaveBeenCalled();
  });
});
