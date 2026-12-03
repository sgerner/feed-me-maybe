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

  it('shares identical crawled body, primary external base URL, and feed_site_url normalization with /articles/[id] and bounds SSE crawl payloads (#160)', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const archiveMod = await import('#lib/server/archive.ts');
    const realtimeMod = await import('#lib/server/realtime.ts');
    const { crawlAndSaveArticleFullText } =
      await import('#lib/server/feed/article-crawl.ts');
    const { load: loadOnlineArticle } =
      await import('../../../articles/[id]/+page.server');
    const { resolveArticlePrimaryExternalUrl } =
      await import('#lib/utils/article-links.ts');
    const { renderContent } = await import('#lib/utils/format.ts');
    const { vi } = await import('vitest');

    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, site_url, enabled, fetch_full_text, created_at, updated_at)
       VALUES
         ('feed-unsafe-site', 'https://aggregator.example/rss', 'Aggregator', 'https://user:secret@aggregator.example/site', 1, 1, ?, ?),
         ('feed-valid-site', 'https://publisher.example/rss', 'Publisher', 'https://publisher.example/blog', 1, 1, ?, ?)`,
    ).run(now, now, now, now);

    const longSummaryWithCutEntity = `${'A'.repeat(2997)}&amp;tail`;
    db.prepare(
      `INSERT INTO articles (
         id, feed_id, url, external_url, comments_url, title, summary, content, body_origin,
         read, saved, fetched_at, created_at, updated_at
       ) VALUES
         ('art-parity', 'feed-unsafe-site', 'https://aggregator.example/item?id=42', 'https://publisher.example/posts/deep-dive/', 'https://aggregator.example/item?id=42', 'Parity Story', ?, '<p>Short teaser</p>', 'summary', 0, 1, ?, ?, ?),
         ('art-huge-sse', 'feed-valid-site', 'https://publisher.example/posts/huge', NULL, NULL, 'Huge Story', 'Teaser', '<p>Teaser</p>', 'summary', 0, 0, ?, ?, ?),
         ('art-skip-sse', 'feed-valid-site', 'https://publisher.example/posts/saved', NULL, NULL, 'Saved Story', 'Teaser', '<p>Existing saved body</p>', 'full', 0, 1, ?, ?, ?)`,
    ).run(
      longSummaryWithCutEntity,
      now,
      now,
      now,
      now - 1,
      now - 1,
      now - 1,
      now - 2,
      now - 2,
      now - 2,
    );

    const crawledPublisherHtml = [
      '<section><h2 id="intro">Introduction</h2>',
      `<p>${'Detailed analysis prose. '.repeat(150)}</p>`,
      '<p>Generics like <code>Vec&lt;T&gt;</code> and <a href="../guide">relative guide</a> plus <a href="https://www.publisher.example/posts/deep-dive/?utm_source=rss#fn1">[1]</a>.</p>',
      '<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="./diagram.png" alt="Diagram" /></p>',
      '<dialog open><p>Open callout preserved</p></dialog>',
      '<ol><li id="fn1">Footnote details</li></ol></section>',
    ].join('');

    const fetchSpy = vi
      .spyOn(archiveMod, 'fetchPublisherArticle')
      .mockResolvedValueOnce({
        title: 'Parity Story',
        content: crawledPublisherHtml,
        imageUrl: 'https://publisher.example/posts/deep-dive/hero.jpg',
      })
      .mockResolvedValueOnce({
        title: 'Huge Story',
        content: `<p>${'Long crawled prose '.repeat(15_000)}</p>`,
      });
    const broadcastSpy = vi.spyOn(realtimeMod, 'broadcast');

    try {
      // Force crawl on saved parity story (simulating background crawl before save or explicit refresh)
      db.prepare('UPDATE articles SET saved = 0 WHERE id = ?').run(
        'art-parity',
      );
      const parityOutcome = await crawlAndSaveArticleFullText('art-parity', {
        now,
      });
      expect(parityOutcome.status).toBe('upgraded');
      db.prepare('UPDATE articles SET saved = 1 WHERE id = ?').run(
        'art-parity',
      );

      const onlineData = (await loadOnlineArticle({
        params: { id: 'art-parity' },
        locals: { sessionId: 'sess-1' },
        url: new URL('http://localhost/articles/art-parity?mode=app'),
      } as never)) as {
        article: {
          url: string;
          external_url: string | null;
          content: string;
          summary: string;
          body_origin: string;
          feed_site_url: string;
        };
      };

      const getRes = await GET({
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof GET>[0]);
      const getJson = (await getRes.json()) as {
        savedArticles: Array<{
          id: string;
          url: string;
          external_url: string | null;
          content: string;
          summary: string;
          body_origin: string;
          feed_site_url: string;
        }>;
      };
      const offlineSaved = getJson.savedArticles.find(
        (row) => row.id === 'art-parity',
      )!;

      const postRes = await POST({
        locals: { sessionId: 'sess-1' },
        request: new Request('http://localhost/api/offline/articles', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: ['art-parity'] }),
        }),
      } as Parameters<typeof POST>[0]);
      const postJson = (await postRes.json()) as {
        articles: Array<typeof offlineSaved>;
      };
      const offlineTargeted = postJson.articles[0]!;

      // Credentialed feed_site_url is stripped identically across online and offline routes
      expect(onlineData.article.feed_site_url).toBe('');
      expect(offlineSaved.feed_site_url).toBe(onlineData.article.feed_site_url);
      expect(offlineTargeted.feed_site_url).toBe(
        onlineData.article.feed_site_url,
      );

      // Truncated 3000-char summary strips dangling cut HTML entity cleanly
      expect(offlineSaved.summary).toBe('A'.repeat(2997));
      expect(offlineTargeted.summary).toBe('A'.repeat(2997));

      // Identical crawled content, body_origin, and rendered HTML normalization
      expect(offlineSaved.body_origin).toBe('crawled');
      expect(offlineSaved.content).toBe(onlineData.article.content);
      expect(offlineTargeted.content).toBe(onlineData.article.content);

      const onlineRendered = renderContent(
        onlineData.article.content,
        resolveArticlePrimaryExternalUrl(onlineData.article) ||
          onlineData.article.url,
      );
      const offlineRendered = renderContent(
        offlineSaved.content,
        resolveArticlePrimaryExternalUrl(offlineSaved) || offlineSaved.url,
      );
      expect(offlineRendered).toBe(onlineRendered);
      expect(offlineRendered).toContain('Vec&lt;T&gt;');
      expect(offlineRendered).toContain(
        'href="https://publisher.example/posts/guide"',
      );
      expect(offlineRendered).toContain('href="#user-content-fn1"');
      expect(offlineRendered).toContain(
        'src="https://publisher.example/posts/deep-dive/diagram.png"',
      );
      expect(offlineRendered).toContain('Open callout preserved');

      // Oversized >250KB crawled body omits inline SSE content while broadcasting upgraded metadata
      broadcastSpy.mockClear();
      const hugeOutcome = await crawlAndSaveArticleFullText('art-huge-sse', {
        now,
      });
      expect(hugeOutcome.status).toBe('upgraded');
      expect(broadcastSpy).toHaveBeenCalledWith('article_updated', {
        articleId: 'art-huge-sse',
        feedId: 'feed-valid-site',
        status: 'upgraded',
        upgraded: true,
        bodyOrigin: 'crawled',
      });

      // Skipped crawl broadcasts terminal unchanged event so open pending readers settle to idle
      broadcastSpy.mockClear();
      const skippedOutcome = await crawlAndSaveArticleFullText('art-skip-sse', {
        now,
      });
      expect(skippedOutcome.status).toBe('skipped');
      expect(broadcastSpy).toHaveBeenCalledWith('article_updated', {
        articleId: 'art-skip-sse',
        feedId: 'feed-valid-site',
        status: 'unchanged',
        upgraded: false,
      });
    } finally {
      fetchSpy.mockRestore();
      broadcastSpy.mockRestore();
    }
  });
});
