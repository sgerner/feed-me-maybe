import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { OfflineArticle } from '#lib/offline/types.ts';

describe('GET /api/offline/articles and saved server projections', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-offline-articles-api-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns body_origin on GET and reconciles targeted article bodies + crawl_status on POST (#160)', async () => {
    const { GET, POST } = await import('./+server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
    ).run(
      'feed-offline-sync',
      'https://offline-sync.example/rss',
      'Offline Sync Feed',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, title, summary, content, body_origin, image_url,
         read, saved, fetched_at, created_at, updated_at
       ) VALUES
         ('art-upgraded-while-disconnected', 'feed-offline-sync', 'https://offline-sync.example/1', 'Upgraded Story', 'Teaser', '<p>Full crawled article body completed during SSE drop.</p>', 'crawled', 'https://offline-sync.example/hero.jpg', 0, 0, ?, ?, ?),
         ('art-still-pending', 'feed-offline-sync', 'https://offline-sync.example/2', 'Pending Story', 'Teaser', '<p>Teaser</p>', 'summary', '', 0, 0, ?, ?, ?),
         ('art-terminal-failed', 'feed-offline-sync', 'https://offline-sync.example/3', 'Failed Story', 'Teaser', '<p>Teaser</p>', 'summary', '', 1, 1, ?, ?, ?)`,
    ).run(now, now, now, now - 1, now - 1, now - 1, now - 2, now - 2, now - 2);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES
         ('j-done', 'article_crawl', 'completed', ?, '{"upgraded":true}', ?, ?),
         ('j-pending', 'article_crawl', 'processing', ?, '{}', NULL, ?),
         ('j-failed', 'article_crawl', 'failed', ?, '{"retryable":false}', ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-upgraded-while-disconnected',
        feedId: 'feed-offline-sync',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-still-pending',
        feedId: 'feed-offline-sync',
      }),
      now,
      JSON.stringify({
        articleId: 'art-terminal-failed',
        feedId: 'feed-offline-sync',
      }),
      now,
      now,
    );

    const getRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);
    expect(getRes.status).toBe(200);
    const snapshot = (await getRes.json()) as {
      articles: Array<{ id: string; body_origin: string }>;
      savedArticles: Array<{ id: string; body_origin: string }>;
    };
    expect(
      snapshot.articles.find(
        (item) => item.id === 'art-upgraded-while-disconnected',
      )?.body_origin,
    ).toBe('crawled');
    expect(snapshot.savedArticles[0]?.body_origin).toBe('summary');

    const postRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/offline/articles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ids: [
            'art-upgraded-while-disconnected',
            'art-still-pending',
            'art-terminal-failed',
            'art-upgraded-while-disconnected',
          ],
        }),
      }),
    } as Parameters<typeof POST>[0]);
    expect(postRes.status).toBe(200);
    const reconciled = (await postRes.json()) as {
      articles: Array<{
        id: string;
        content: string;
        body_origin: string;
        image_url: string;
        crawl_status: string;
      }>;
    };
    const byId = Object.fromEntries(
      reconciled.articles.map((row) => [row.id, row]),
    );
    expect(Object.keys(byId)).toHaveLength(3);
    expect(byId['art-upgraded-while-disconnected']).toMatchObject({
      body_origin: 'crawled',
      content: '<p>Full crawled article body completed during SSE drop.</p>',
      image_url: 'https://offline-sync.example/hero.jpg',
      crawl_status: 'idle',
    });
    expect(byId['art-still-pending']).toMatchObject({
      body_origin: 'summary',
      crawl_status: 'pending',
    });
    expect(byId['art-terminal-failed']).toMatchObject({
      body_origin: 'summary',
      crawl_status: 'failed',
    });
  });

  it('projects feed_category in /api/offline/articles, ranking queries, and /saved load with positive snapshotAt', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { queryGlobalArticleRanking } =
      await import('#lib/server/ranking.ts');
    const { GET: getArticles } = await import('../../articles/+server');
    const { GET } = await import('./+server');
    const { load: loadSaved } = await import('../../../saved/+page.server');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-tech',
      'https://example.com/tech.xml',
      'Tech Feed',
      'Tech',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-science',
      'https://example.com/science.xml',
      'Science Feed',
      'Science',
      now,
      now,
    );

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, 80, ?, ?, ?, ?)`,
    ).run(
      'unread-tech',
      'f-tech',
      'https://example.com/tech/1',
      'Unread Tech',
      now - 1000,
      now - 1000,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, heuristic_score, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, 70, ?, ?, ?, ?)`,
    ).run(
      'saved-science',
      'f-science',
      'https://example.com/science/1',
      'Saved Science',
      now,
      now - 2000,
      now - 2000,
      now,
      now,
    );

    const snapshotRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    const snapshot = (await snapshotRes.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
    };
    expect(snapshot.articles).toMatchObject([
      { id: 'unread-tech', feed_category: 'Tech' },
    ]);
    expect(snapshot.savedArticles).toMatchObject([
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    const ranked = queryGlobalArticleRanking(
      db,
      'a.hidden = 0',
      [],
      10,
      0,
    ) as OfflineArticle[];
    expect(
      ranked.map((row) => ({ id: row.id, feed_category: row.feed_category })),
    ).toEqual([
      { id: 'unread-tech', feed_category: 'Tech' },
      { id: 'saved-science', feed_category: 'Science' },
    ]);

    const savedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(savedPage.snapshotAt).toBeGreaterThan(0);
    expect(savedPage.page).toBe(1);
    expect(savedPage.totalPages).toBe(1);
    expect(savedPage.totalArticles).toBe(1);
    expect(savedPage.initialHasMore).toBe(false);
    expect(savedPage.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    const savedApiPageRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&page=1&limit=25&snapshotAt=${savedPage.snapshotAt}`,
      ),
    } as never);
    const savedApiPage = (await savedApiPageRes.json()) as {
      articles: OfflineArticle[];
    };
    expect(savedApiPage.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    const savedApiByIdRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles?saved=1&id=saved-science'),
    } as never);
    const savedApiById = (await savedApiByIdRes.json()) as {
      articles: OfflineArticle[];
    };
    expect(savedApiById.articles).toMatchObject([
      { id: 'saved-science', feed_id: 'f-science', feed_category: 'Science' },
    ]);

    db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
      'saved-science',
    );
    const emptySavedPage = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      snapshotAt: number;
    };
    expect(emptySavedPage.snapshotAt).toBeGreaterThan(0);
    expect(emptySavedPage.articles).toEqual([]);
  });

  it('preserves feed_category and cached bookmarks across paginated /saved pages and synthetic fallback loads', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { GET: getArticles } = await import('../../articles/+server');
    const { load: loadSaved } = await import('../../../saved/+page.server');
    const db = getDb();
    const baseTime = Date.now() - 60_000;

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'f-tech',
      'https://example.com/tech.xml',
      'Tech Feed',
      'Tech',
      baseTime,
      baseTime,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run(
      'f-design',
      'https://example.com/design.xml',
      'Design Feed',
      'Design',
      baseTime,
      baseTime,
    );

    const insertSaved = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, read, saved, saved_at, published_at, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 30; i += 1) {
      const id = `bm-${String(i).padStart(2, '0')}`;
      const savedAt = baseTime + i * 1_000;
      insertSaved.run(
        id,
        i % 2 === 0 ? 'f-tech' : 'f-design',
        `https://example.com/bm/${id}`,
        `Bookmark ${i}`,
        savedAt,
        baseTime,
        baseTime,
        baseTime,
        savedAt,
      );
    }

    const page1 = (await loadSaved({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved'),
    } as never)) as {
      articles: OfflineArticle[];
      page: number;
      totalPages: number;
      totalArticles: number;
      initialHasMore: boolean;
      snapshotAt: number;
    };
    expect(page1.page).toBe(1);
    expect(page1.totalPages).toBe(2);
    expect(page1.totalArticles).toBe(30);
    expect(page1.initialHasMore).toBe(true);
    expect(page1.articles).toHaveLength(25);
    expect(page1.articles[0]).toMatchObject({
      id: 'bm-30',
      feed_id: 'f-tech',
      feed_category: 'Tech',
    });
    expect(page1.articles[1]).toMatchObject({
      id: 'bm-29',
      feed_id: 'f-design',
      feed_category: 'Design',
    });

    const page2Url = new URL('http://localhost/api/articles');
    page2Url.searchParams.set('saved', '1');
    page2Url.searchParams.set('page', '2');
    page2Url.searchParams.set('offset', '25');
    page2Url.searchParams.set('limit', '25');
    page2Url.searchParams.set('snapshotAt', String(page1.snapshotAt));
    page2Url.searchParams.set(
      'excludeIds',
      page1.articles.map((a) => a.id).join(','),
    );
    const page2Res = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: page2Url,
    } as never);
    const page2 = (await page2Res.json()) as {
      articles: OfflineArticle[];
    };
    expect(page2.articles).toHaveLength(5);
    expect(
      page2.articles.map((a) => ({ id: a.id, category: a.feed_category })),
    ).toEqual([
      { id: 'bm-05', category: 'Design' },
      { id: 'bm-04', category: 'Tech' },
      { id: 'bm-03', category: 'Design' },
      { id: 'bm-02', category: 'Tech' },
      { id: 'bm-01', category: 'Design' },
    ]);
  });

  it('rejects unauthenticated requests with 401', async () => {
    const { GET } = await import('./+server');
    await expect(GET({ locals: {} } as never)).rejects.toMatchObject({
      status: 401,
    });
  });

  it('hydrates a bounded 100-item recovery slice with full hide_reason and rejected fidelity across recoveryArticles and savedArticles', async () => {
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    const insertFeed = db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, category, open_mode, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'reader', ?, ?, ?)`,
    );
    insertFeed.run(
      'feed-active',
      'https://active.example/rss.xml',
      'Active Systems',
      'https://active.example',
      'Systems',
      1,
      now,
      now,
    );
    insertFeed.run(
      'feed-paused',
      'https://paused.example/rss.xml',
      'Paused Digest',
      'https://paused.example',
      'Digest',
      0,
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles
        (id, feed_id, url, title, categories, published_at, fetched_at,
         read, saved, saved_at, hidden, hidden_at,
         rejected, thumbs_down, rejected_at, cleared_at,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    // Saved items: visible, preference_model hidden, legacy thumbs_down=1/rejected=0, standalone rejected=1/thumbs_down=0, and hide_on_open
    insertArticle.run(
      'saved-visible',
      'feed-active',
      'https://active.example/saved-visible',
      'Saved Visible Story',
      '["Systems"]',
      now - 500,
      now - 500,
      0,
      1,
      now - 100,
      0,
      null,
      0,
      0,
      null,
      null,
      now,
      now,
    );
    insertArticle.run(
      'saved-pref-hidden',
      'feed-active',
      'https://active.example/saved-pref',
      'Saved Auto-Hidden Story',
      '["Systems"]',
      now - 600,
      now - 600,
      0,
      1,
      now - 200,
      1,
      now - 250,
      0,
      0,
      null,
      null,
      now,
      now,
    );
    insertInteraction.run(
      'int-saved-pref',
      'saved-pref-hidden',
      'hide',
      now - 250,
      '{"auto":true,"reason":"preference_model"}',
    );

    insertArticle.run(
      'saved-legacy-thumbs-down',
      'feed-active',
      'https://active.example/saved-legacy-td',
      'Saved Legacy Thumbs Down',
      '["Systems"]',
      now - 700,
      now - 700,
      1,
      1,
      now - 300,
      1,
      now - 350,
      0,
      1,
      now - 350,
      null,
      now,
      now,
    );

    insertArticle.run(
      'saved-standalone-rejected',
      'feed-paused',
      'https://paused.example/saved-rejected',
      'Saved Standalone Rejected',
      '["Digest"]',
      now - 800,
      now - 800,
      0,
      1,
      now - 400,
      0,
      null,
      1,
      0,
      now - 450,
      null,
      now,
      now,
    );

    // Cleared hidden item must be excluded from recoveryArticles
    insertArticle.run(
      'cleared-hidden',
      'feed-active',
      'https://active.example/cleared-hidden',
      'Cleared Hidden Story',
      '["Systems"]',
      now - 900,
      now - 900,
      0,
      0,
      null,
      1,
      now - 10,
      0,
      0,
      null,
      now - 5,
      now,
      now,
    );

    // Seed 60 newer hide_on_open items + 80 older actionable items (total 140 non-saved recovery items)
    // Actionable items must take priority in the 100-item bounded slice so hide_on_open reads do not crowd them out.
    db.transaction(() => {
      for (let i = 0; i < 60; i += 1) {
        const id = `open-${String(i).padStart(2, '0')}`;
        const ts = now - 1_000 - i * 10;
        insertArticle.run(
          id,
          'feed-active',
          `https://active.example/${id}`,
          `Opened Story ${i}`,
          '["Systems"]',
          ts,
          ts,
          1,
          0,
          null,
          1,
          ts,
          0,
          0,
          null,
          null,
          now,
          now,
        );
        insertInteraction.run(
          `int-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"hide_on_open"}',
        );
      }

      for (let i = 0; i < 80; i += 1) {
        const id = `act-${String(i).padStart(2, '0')}`;
        const ts = now - 10_000 - i * 10;
        const feedId = i % 2 === 0 ? 'feed-active' : 'feed-paused';
        if (i % 4 === 0) {
          // preference_model
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Auto Hidden ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            0,
            null,
            null,
            now,
            now,
          );
          insertInteraction.run(
            `int-${id}`,
            id,
            'hide',
            ts,
            '{"auto":true,"reason":"preference_model"}',
          );
        } else if (i % 4 === 1) {
          // manual_hide
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Manual Hidden ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            0,
            null,
            null,
            now,
            now,
          );
          insertInteraction.run(`int-${id}`, id, 'hide', ts, '{}');
        } else if (i % 4 === 2) {
          // standalone rejected = 1, thumbs_down = 0
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Standalone Rejected ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            0,
            null,
            1,
            0,
            ts,
            null,
            now,
            now,
          );
        } else {
          // legacy thumbs_down = 1, rejected = 0
          insertArticle.run(
            id,
            feedId,
            `https://active.example/${id}`,
            `Legacy Thumbs Down ${i}`,
            '["Systems"]',
            ts,
            ts,
            0,
            0,
            null,
            1,
            ts,
            0,
            1,
            ts,
            null,
            now,
            now,
          );
        }
      }
    })();

    const response = await GET({ locals: { sessionId: 'sess-1' } } as never);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'private, no-store, max-age=0',
    );

    const payload = (await response.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };

    // Bounded at 100 items: all 80 actionable items + 20 newest hide_on_open items, excluding cleared and saved items
    expect(payload.recoveryArticles).toHaveLength(100);
    expect(
      payload.recoveryArticles.some((item) => item.id === 'cleared-hidden'),
    ).toBe(false);
    expect(payload.recoveryArticles.some((item) => Boolean(item.saved))).toBe(
      false,
    );

    const byReason = payload.recoveryArticles.reduce<Record<string, number>>(
      (acc, item) => {
        const key = String(item.hide_reason);
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      },
      {},
    );
    expect(byReason).toEqual({
      preference_model: 20,
      manual_hide: 20,
      rejected: 40,
      hide_on_open: 20,
    });

    // Both standalone rejected=1/thumbs_down=0 and legacy thumbs_down=1/rejected=0 normalize rejected=1 and hide_reason='rejected'
    const standaloneRec = payload.recoveryArticles.find(
      (item) => item.id === 'act-02',
    );
    expect(standaloneRec).toMatchObject({
      rejected: 1,
      thumbs_down: 0,
      hide_reason: 'rejected',
      state_changed_at: now - 10_020,
    });
    const legacyRec = payload.recoveryArticles.find(
      (item) => item.id === 'act-03',
    );
    expect(legacyRec).toMatchObject({
      rejected: 1,
      thumbs_down: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 10_030,
    });

    // Saved articles preserve exact hide_reason + state_changed_at when hidden/rejected and null when visible
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-visible'),
    ).toMatchObject({
      rejected: 0,
      hide_reason: null,
      state_changed_at: null,
    });
    expect(
      payload.savedArticles.find((item) => item.id === 'saved-pref-hidden'),
    ).toMatchObject({
      rejected: 0,
      hide_reason: 'preference_model',
      state_changed_at: now - 250,
    });
    expect(
      payload.savedArticles.find(
        (item) => item.id === 'saved-legacy-thumbs-down',
      ),
    ).toMatchObject({
      rejected: 1,
      thumbs_down: 1,
      hide_reason: 'rejected',
      state_changed_at: now - 350,
    });
    expect(
      payload.savedArticles.find(
        (item) => item.id === 'saved-standalone-rejected',
      ),
    ).toMatchObject({
      rejected: 1,
      thumbs_down: 0,
      hide_reason: 'rejected',
      state_changed_at: now - 450,
      feed_enabled: 0,
      feed_category: 'Digest',
    });
  });

  it('shares exact hide-reason classification with GET /api/article-state/recovery (including same-ms rowid tie-breaking) and supports paging + restoring beyond the 100-item cached slice', async () => {
    const { GET: getOfflineSnapshot } = await import('./+server');
    const { GET: getLiveRecovery } =
      await import('../../article-state/recovery/+server');
    const { applyArticleState, undoArticleState } =
      await import('#lib/server/article-state.ts');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, open_mode, enabled, created_at, updated_at)
       VALUES ('feed-parity', 'https://parity.example/rss.xml', 'Parity Feed', 'Tech', 'reader', 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, content, published_at, fetched_at,
         read, saved, hidden, hidden_at, rejected, rejected_at, thumbs_down, created_at, updated_at
       ) VALUES (?, 'feed-parity', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    db.transaction(() => {
      // Same-millisecond tie-break: first auto-hidden by preference_model, then unhidden and manually re-hidden in same ms
      insertArticle.run(
        'tie-manual-after-pref',
        'guid-tie-1',
        'https://parity.example/tie-1',
        'Same-ms Manual Wins',
        '<p>Body</p>',
        now - 500,
        now - 500,
        0,
        1,
        now - 100,
        0,
        null,
        0,
        now,
        now,
      );
      insertInteraction.run(
        'ui-tie-1a',
        'tie-manual-after-pref',
        'hide',
        now - 100,
        JSON.stringify({ auto: true, reason: 'preference_model' }),
      );
      insertInteraction.run(
        'ui-tie-1b',
        'tie-manual-after-pref',
        'restore',
        now - 100,
        null,
      );
      insertInteraction.run(
        'ui-tie-1c',
        'tie-manual-after-pref',
        'hide',
        now - 100,
        JSON.stringify({ source: 'manual' }),
      );

      // Seed 129 more recovery items (total 130 > 100 cached slice) spanning all 4 hide reasons
      for (let i = 1; i <= 129; i += 1) {
        const id = `slice-${String(i).padStart(3, '0')}`;
        const ts = now - 1_000 - i * 10;
        const mod = i % 4;
        const isRejected = mod === 2;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://parity.example/${id}`,
          `Parity Item ${id}`,
          '<p>Body</p>',
          ts,
          ts,
          mod === 3 ? 1 : 0,
          isRejected ? 0 : 1,
          isRejected ? null : ts,
          isRejected ? 1 : 0,
          isRejected ? ts : null,
          0,
          now,
          now,
        );
        if (mod === 0) {
          insertInteraction.run(
            `ui-${id}`,
            id,
            'hide',
            ts,
            JSON.stringify({ auto: true, reason: 'preference_model' }),
          );
        } else if (mod === 3) {
          insertInteraction.run(`ui-${id}`, id, 'hide', ts, null);
        }
      }
    })();

    const offlineRes = await getOfflineSnapshot({
      locals: { sessionId: 'sess-1' },
    } as never);
    const offlineJson = (await offlineRes.json()) as {
      recoveryArticles: OfflineArticle[];
    };
    expect(offlineJson.recoveryArticles).toHaveLength(100);

    // Page through all 130 items on GET /api/article-state/recovery (page 1 with counts, pages 2 & 3 with includeCounts=0)
    const liveAll: Array<{ id: string; hideReason: string }> = [];
    let cursor: string | null = null;
    let pageNum = 0;
    do {
      pageNum += 1;
      const qs = new URLSearchParams({
        limit: '50',
        reason: 'all',
        ...(cursor ? { cursor, includeCounts: '0' } : {}),
      });
      const res = await getLiveRecovery({
        locals: { sessionId: 'sess-1' },
        url: new URL(`http://localhost/api/article-state/recovery?${qs}`),
      } as never);
      const body = (await res.json()) as {
        articles: Array<{ id: string; hideReason: string }>;
        nextCursor: string | null;
        reasonCounts?: unknown;
      };
      if (pageNum > 1) {
        expect(body.reasonCounts).toBeUndefined();
      } else {
        expect(body.reasonCounts).toBeDefined();
      }
      liveAll.push(...body.articles);
      cursor = body.nextCursor;
    } while (cursor);

    expect(pageNum).toBe(3);
    expect(liveAll).toHaveLength(130);

    const liveReasonById = new Map(
      liveAll.map((item) => [item.id, item.hideReason]),
    );
    expect(liveReasonById.get('tie-manual-after-pref')).toBe('manual_hide');

    // Every single item in the 100-item offline recovery slice has the exact same hide_reason as the live recovery API
    for (const cached of offlineJson.recoveryArticles) {
      expect(cached.hide_reason, `hide_reason parity for ${cached.id}`).toBe(
        liveReasonById.get(cached.id),
      );
    }

    // Restore beyond-slice items from Page 3 (slice-120, slice-122) and verify Undo restores their exact hide_reason
    const offlineIds = new Set(offlineJson.recoveryArticles.map((a) => a.id));
    expect(offlineIds.has('slice-120')).toBe(false);
    expect(offlineIds.has('slice-122')).toBe(false);

    const op = applyArticleState({
      articleIds: ['slice-120', 'slice-122'],
      action: 'restore',
    });
    expect(op.changes.every((c) => c.changed)).toBe(true);

    const undo = undoArticleState(op.operationId);
    expect([...undo.restoredArticleIds].sort()).toEqual([
      'slice-120',
      'slice-122',
    ]);

    const verifyPage3 = await getLiveRecovery({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/api/article-state/recovery?limit=50&reason=all&q=120+OR+122',
      ),
    } as never);
    const verifyBody = (await verifyPage3.json()) as {
      articles: Array<{ id: string; hideReason: string }>;
    };
    expect(
      verifyBody.articles.find((a) => a.id === 'slice-120')?.hideReason,
    ).toBe('preference_model');
    expect(
      verifyBody.articles.find((a) => a.id === 'slice-122')?.hideReason,
    ).toBe('rejected');
  });

  it('streams large offline snapshots (1,700+ rows including 1,200 hide_on_open reads) using v16 partial recovery indexes without a temp B-tree sort', async () => {
    const { vi } = await import('vitest');
    const { GET } = await import('./+server');
    const db = testDb.db;
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, category, open_mode, enabled, created_at, updated_at)
       VALUES ('feed-large', 'https://large.example/rss.xml', 'Large Feed', 'Systems', 'reader', 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (
         id, feed_id, guid, url, title, content, published_at, fetched_at,
         read, saved, saved_at, hidden, hidden_at, rejected, rejected_at, thumbs_down,
         heuristic_score, created_at, updated_at
       ) VALUES (?, 'feed-large', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertInteraction = db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES (?, ?, ?, ?, ?)`,
    );

    const mediumBody = `<p>${'Offline body paragraph. '.repeat(80)}</p>`;
    const oversizedBody = `<p>${'X'.repeat(32_000)}</p>`;

    db.transaction(() => {
      // 260 unread visible rows (> 150 limit)
      for (let i = 1; i <= 260; i += 1) {
        const id = `lg-u-${String(i).padStart(4, '0')}`;
        const ts = now - i * 10;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Unread ${i}`,
          i === 1 ? oversizedBody : mediumBody,
          ts,
          ts,
          0,
          0,
          null,
          0,
          null,
          0,
          null,
          0,
          100 - (i % 50),
          now,
          now,
        );
      }

      // 140 saved rows (> 100 limit)
      for (let i = 1; i <= 140; i += 1) {
        const id = `lg-s-${String(i).padStart(4, '0')}`;
        const ts = now - i * 10;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Saved ${i}`,
          mediumBody,
          ts,
          ts,
          0,
          1,
          ts,
          0,
          null,
          0,
          null,
          0,
          50,
          now,
          now,
        );
      }

      // 1,200 newer hide_on_open rows that must NOT force a temp B-tree sort or crowd out actionable recovery rows
      for (let i = 1; i <= 1200; i += 1) {
        const id = `lg-open-${String(i).padStart(4, '0')}`;
        const ts = now - 500 - i;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Opened ${i}`,
          mediumBody,
          ts,
          ts,
          1,
          0,
          null,
          1,
          ts,
          0,
          null,
          0,
          50,
          now,
          now,
        );
        insertInteraction.run(
          `ui-${id}`,
          id,
          'hide',
          ts,
          '{"auto":true,"reason":"hide_on_open"}',
        );
      }

      // 160 older actionable recovery rows (> 100 limit)
      for (let i = 1; i <= 160; i += 1) {
        const id = `lg-act-${String(i).padStart(4, '0')}`;
        const ts = now - 50_000 - i * 10;
        const isRejected = i % 3 === 0;
        insertArticle.run(
          id,
          `guid-${id}`,
          `https://large.example/${id}`,
          `Actionable ${i}`,
          mediumBody,
          ts,
          ts,
          0,
          0,
          null,
          isRejected ? 0 : 1,
          isRejected ? null : ts,
          isRejected ? 1 : 0,
          isRejected ? ts : null,
          0,
          50,
          now,
          now,
        );
        if (!isRejected) {
          insertInteraction.run(
            `ui-${id}`,
            id,
            'hide',
            ts,
            i % 2 === 0 ? '{"auto":true,"reason":"preference_model"}' : '{}',
          );
        }
      }
    })();

    const origPrepare = db.prepare.bind(db);
    const recoveryEqpDetails: string[] = [];
    const eqpSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      if (sql.includes('WITH top_recovery AS')) {
        const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (prop === 'all') {
              return (...args: unknown[]) => {
                const plan = eqpStmt.all(...args) as Array<{ detail: string }>;
                recoveryEqpDetails.push(...plan.map((p) => p.detail));
                return (val as (...a: unknown[]) => unknown).apply(
                  target,
                  args,
                );
              };
            }
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      }
      return stmt;
    }) as typeof db.prepare);

    let res: Response;
    try {
      res = await GET({ locals: { sessionId: 'sess-large' } } as never);
    } finally {
      eqpSpy.mockRestore();
    }

    expect(res.status).toBe(200);
    const planText = recoveryEqpDetails.join('\n');
    expect(planText).toContain('idx_articles_recovery_uncleared_order');
    expect(planText).toContain('idx_user_interactions_visibility_manual');
    expect(planText).toContain('idx_user_interactions_visibility_active');
    expect(planText).toContain('CO-ROUTINE');
    expect(planText).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    const body = (await res.json()) as {
      articles: OfflineArticle[];
      savedArticles: OfflineArticle[];
      recoveryArticles: OfflineArticle[];
    };
    expect(body.articles).toHaveLength(150);
    expect(body.savedArticles).toHaveLength(100);
    expect(body.recoveryArticles).toHaveLength(100);
    // All 100 recovery slots are filled by the newest 100 actionable rows (lg-act-0001..lg-act-0100), not hide_on_open
    expect(
      body.recoveryArticles.every((a) => a.hide_reason !== 'hide_on_open'),
    ).toBe(true);
    expect(body.recoveryArticles[0]?.id).toBe('lg-act-0001');
    expect(body.recoveryArticles[99]?.id).toBe('lg-act-0100');
    // Oversized >30KB body is omitted cleanly while normal bodies are included
    expect(body.articles.find((a) => a.id === 'lg-u-0001')?.content).toBeNull();
  });
});
