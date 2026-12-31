import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { replaceArticleTags } from '#lib/server/article-tags.ts';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { GET } from './+server.ts';

function insertHighlightRow(
  handle: TestDbHandle,
  row: {
    id: string;
    articleId: string;
    quoteText: string;
    note?: string;
    createdAt: number;
  },
): void {
  handle.db
    .prepare(
      `INSERT INTO article_highlights (
         id, article_id, quote_text, prefix_text, suffix_text, note,
         body_origin, created_at, updated_at
       ) VALUES (?, ?, ?, '', '', ?, 'feed', ?, ?)`,
    )
    .run(
      row.id,
      row.articleId,
      row.quoteText,
      row.note ?? '',
      row.createdAt,
      row.createdAt,
    );
}

describe('Saved articles export API (/api/saved/export)', () => {
  let handle: TestDbHandle;
  let feedId: string;

  beforeAll(() => {
    handle = createTestDb('feed-saved-export-api-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
    feedId = insertTestFeed(handle.db, {
      id: 'feed-1',
      title: 'Systems <Weekly>',
      url: 'https://systems.example/rss',
    });
  });

  it('rejects unauthenticated requests with 401 and Cache-Control: no-store', async () => {
    const res = await GET({
      url: new URL('http://localhost/api/saved/export'),
      locals: { sessionId: null },
    } as never);

    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('rejects invalid format values with 400 and Cache-Control: no-store', async () => {
    const res = await GET({
      url: new URL('http://localhost/api/saved/export?format=csv'),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      error: 'format must be "markdown", "json", or "html"',
    });
  });

  it('defaults to Markdown attachment and exports saved articles with tags, notes, and highlights ordered by saved recency', async () => {
    const olderId = insertTestArticle(handle.db, {
      id: 'saved-older',
      feedId,
      title: 'Older Saved <Article>',
      author: 'Grace Hopper',
      url: 'https://systems.example/older?utm_medium=feed',
      publishedAt: Date.UTC(2026, 2, 1),
      saved: true,
      read: true,
    });
    const newerId = insertTestArticle(handle.db, {
      id: 'saved-newer',
      feedId,
      title: 'Newer Saved Article',
      author: 'Barbara Liskov',
      url: 'https://systems.example/newer',
      publishedAt: Date.UTC(2026, 2, 2),
      saved: true,
      read: false,
    });
    insertTestArticle(handle.db, {
      id: 'unsaved-item',
      feedId,
      title: 'Unsaved Article Should Not Export',
      url: 'https://systems.example/unsaved',
      saved: false,
    });

    handle.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(Date.UTC(2026, 2, 5), olderId);
    handle.db
      .prepare('UPDATE articles SET saved_at = ?, note = ? WHERE id = ?')
      .run(
        Date.UTC(2026, 2, 10),
        'Personal note with <script>alert(1)</script>',
        newerId,
      );
    replaceArticleTags(newerId, ['Distributed', 'Design'], handle.db);
    replaceArticleTags(olderId, ['Compilers'], handle.db);

    insertHighlightRow(handle, {
      id: 'hl-2',
      articleId: newerId,
      quoteText: 'Second highlight',
      note: 'Later note',
      createdAt: 2000,
    });
    insertHighlightRow(handle, {
      id: 'hl-1',
      articleId: newerId,
      quoteText: 'First highlight with <b>tag</b>',
      note: 'Early note',
      createdAt: 1000,
    });

    const res = await GET({
      url: new URL('http://localhost/api/saved/export'),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8',
    );
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="saved-articles.md"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');

    const body = await res.text();
    expect(body).toContain('# Saved Articles');
    expect(body).not.toContain('Unsaved Article Should Not Export');
    expect(body).not.toContain('<script>');
    expect(body).toContain(
      'Personal note with &lt;script&gt;alert(1)&lt;/script&gt;',
    );
    expect(body).toContain('- Tags: Distributed, Design');
    expect(body).toContain('> First highlight with &lt;b&gt;tag&lt;/b&gt;');

    const newerIndex = body.indexOf('## Newer Saved Article');
    const olderIndex = body.indexOf('## Older Saved &lt;Article&gt;');
    expect(newerIndex).toBeGreaterThan(-1);
    expect(olderIndex).toBeGreaterThan(newerIndex);

    const firstHlIndex = body.indexOf('> First highlight');
    const secondHlIndex = body.indexOf('> Second highlight');
    expect(firstHlIndex).toBeGreaterThan(-1);
    expect(secondHlIndex).toBeGreaterThan(firstHlIndex);
  });

  it('exports JSON and Netscape HTML attachments with full metadata', async () => {
    const savedAt = Date.UTC(2026, 3, 2, 10, 0, 0);
    const articleId = insertTestArticle(handle.db, {
      id: 'saved-1',
      feedId,
      title: 'Portable "Backup" <Guide>',
      author: 'Reader Author',
      url: 'https://systems.example/item',
      externalUrl: 'https://canonical.example/guide?utm_source=test',
      publishedAt: Date.UTC(2026, 3, 1),
      saved: true,
      read: true,
    });
    handle.db
      .prepare('UPDATE articles SET saved_at = ?, note = ? WHERE id = ?')
      .run(savedAt, 'Keep <forever>', articleId);
    replaceArticleTags(articleId, ['Backup', 'PKM'], handle.db);
    insertHighlightRow(handle, {
      id: 'hl-1',
      articleId,
      quoteText: 'Own your reading archive.',
      note: 'Key principle',
      createdAt: Date.UTC(2026, 3, 2, 10, 5, 0),
    });

    const jsonRes = await GET({
      url: new URL('http://localhost/api/saved/export?format=json'),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    );
    expect(jsonRes.headers.get('content-disposition')).toBe(
      'attachment; filename="saved-articles.json"',
    );
    expect(jsonRes.headers.get('cache-control')).toBe('no-store');

    const payload = (await jsonRes.json()) as {
      schemaVersion: number;
      exportedAt: string;
      count: number;
      articles: Array<{
        id: string;
        title: string;
        url: string;
        feedTitle: string;
        author: string;
        publishedAt: string | null;
        savedAt: string | null;
        read: boolean;
        tags: string[];
        note: string;
        highlights: Array<{ quoteText: string; note: string }>;
      }>;
    };

    expect(payload.schemaVersion).toBe(1);
    expect(Date.parse(payload.exportedAt)).toBeGreaterThan(0);
    expect(payload.count).toBe(1);
    expect(payload.articles[0]).toMatchObject({
      id: 'saved-1',
      title: 'Portable "Backup" <Guide>',
      url: 'https://canonical.example/guide',
      feedTitle: 'Systems <Weekly>',
      author: 'Reader Author',
      publishedAt: '2026-04-01T00:00:00.000Z',
      savedAt: '2026-04-02T10:00:00.000Z',
      read: true,
      tags: ['Backup', 'PKM'],
      note: 'Keep <forever>',
    });
    expect(payload.articles[0].highlights).toHaveLength(1);
    expect(payload.articles[0].highlights[0]).toMatchObject({
      quoteText: 'Own your reading archive.',
      note: 'Key principle',
    });

    const htmlRes = await GET({
      url: new URL('http://localhost/api/saved/export?format=html'),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toBe(
      'text/html; charset=utf-8',
    );
    expect(htmlRes.headers.get('content-disposition')).toBe(
      'attachment; filename="saved-articles.html"',
    );
    expect(htmlRes.headers.get('cache-control')).toBe('no-store');

    const html = await htmlRes.text();
    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain('HREF="https://canonical.example/guide"');
    expect(html).toContain(`ADD_DATE="${Math.floor(savedAt / 1000)}"`);
    expect(html).toContain('TAGS="Backup,PKM"');
    expect(html).toContain('Portable &quot;Backup&quot; &lt;Guide&gt;');
    expect(html).toContain('<DD>Keep &lt;forever&gt;');
    expect(html).toContain('Own your reading archive.');
  });

  it('exports more than 100 saved articles without a row cap', async () => {
    const baseTime = Date.UTC(2026, 0, 1);
    const total = 120;
    const setSavedAt = handle.db.prepare(
      'UPDATE articles SET saved_at = ? WHERE id = ?',
    );
    for (let i = 0; i < total; i += 1) {
      const id = `saved-${String(i).padStart(3, '0')}`;
      insertTestArticle(handle.db, {
        id,
        feedId,
        title: `Saved Article ${i}`,
        url: `https://systems.example/articles/${i}`,
        saved: true,
      });
      setSavedAt.run(baseTime + i * 1000, id);
    }

    const res = await GET({
      url: new URL('http://localhost/api/saved/export?format=json'),
      locals: { sessionId: 'sess-1' },
    } as never);

    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      count: number;
      articles: Array<{ id: string }>;
    };
    expect(payload.count).toBe(total);
    expect(payload.articles).toHaveLength(total);
    expect(payload.articles[0].id).toBe('saved-119');
    expect(payload.articles[total - 1].id).toBe('saved-000');
  });
});
