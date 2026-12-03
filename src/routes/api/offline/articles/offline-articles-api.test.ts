import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { GET, POST } from './+server';

describe('/api/offline/articles', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb();
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns body_origin on GET and reconciles targeted article bodies + crawl_status on POST (#160)', async () => {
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
});
