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

describe('Cross-article highlights API (/api/highlights)', () => {
  let handle: TestDbHandle;
  let feedA: string;
  let feedB: string;
  let articleA: string;
  let articleB: string;

  beforeAll(() => {
    handle = createTestDb('feed-all-highlights-api-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
    feedA = insertTestFeed(handle.db, {
      id: 'feed-a',
      title: 'Engineering <Blog>',
      url: 'https://eng.example/rss',
    });
    feedB = insertTestFeed(handle.db, {
      id: 'feed-b',
      title: 'Product Weekly',
      url: 'https://product.example/rss',
    });
    articleA = insertTestArticle(handle.db, {
      id: 'art-a',
      feedId: feedA,
      title: 'Safe <script>Markdown</script> Guide',
      url: 'https://eng.example/markdown-guide?utm_source=rss',
    });
    articleB = insertTestArticle(handle.db, {
      id: 'art-b',
      feedId: feedB,
      title: 'Active Reading Workflows',
      url: 'https://product.example/active-reading',
    });

    replaceArticleTags(articleA, ['Security'], handle.db);
    replaceArticleTags(articleB, ['Reading'], handle.db);

    insertHighlightRow(handle, {
      id: 'hl-a1',
      articleId: articleA,
      quoteText: 'Never allow <img src=x onerror=alert(1)> raw tags.',
      note: 'Escape <script>alert(1)</script> in notes too.',
      createdAt: 1000,
    });
    insertHighlightRow(handle, {
      id: 'hl-b1',
      articleId: articleB,
      quoteText: 'Reviewing notes across sources compounds insight.',
      note: 'Sync into personal notebook.',
      createdAt: 2000,
    });
    insertHighlightRow(handle, {
      id: 'hl-a2',
      articleId: articleA,
      quoteText: 'Second quote from the same article.',
      note: '',
      createdAt: 3000,
    });
  });

  it('returns 401 when unauthenticated', async () => {
    const res = await GET({
      url: new URL('http://localhost/api/highlights'),
      locals: { sessionId: null },
    } as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns JSON highlight records with article, feed, and tag metadata and supports filtering', async () => {
    const res = await GET({
      url: new URL('http://localhost/api/highlights'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      highlights: Array<{
        id: string;
        articleId: string;
        articleTitle: string;
        feedTitle: string;
        articleTags: string[];
      }>;
      total: number;
      hasMore: boolean;
      nextCursor: string | null;
    };

    expect(payload.total).toBe(3);
    expect(payload.hasMore).toBe(false);
    expect(payload.highlights.map((h) => h.id)).toEqual([
      'hl-a2',
      'hl-b1',
      'hl-a1',
    ]);
    expect(payload.highlights[1]).toMatchObject({
      articleId: articleB,
      articleTitle: 'Active Reading Workflows',
      feedTitle: 'Product Weekly',
      articleTags: ['Reading'],
    });

    const filteredRes = await GET({
      url: new URL(
        `http://localhost/api/highlights?feedId=${feedB}&tag=reading&q=compounds`,
      ),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as {
      highlights: Array<{ id: string }>;
      total: number;
    };
    expect(filtered.total).toBe(1);
    expect(filtered.highlights.map((h) => h.id)).toEqual(['hl-b1']);
  });

  it('returns 400 for invalid format, limit, or cursor parameters', async () => {
    const badFormat = await GET({
      url: new URL('http://localhost/api/highlights?format=xml'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badFormat.status).toBe(400);

    const badLimit = await GET({
      url: new URL('http://localhost/api/highlights?limit=0'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badLimit.status).toBe(400);

    const badCursor = await GET({
      url: new URL('http://localhost/api/highlights?cursor=!!!'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(badCursor.status).toBe(400);
  });

  it('exports grouped UTF-8 Markdown with Content-Disposition attachment header and escaped angle brackets', async () => {
    const res = await GET({
      url: new URL('http://localhost/api/highlights?format=markdown'),
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8',
    );
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="highlights.md"',
    );

    const markdown = await res.text();
    expect(markdown).toContain('# Highlights');
    // Grouped by article with escaped titles and feeds, tracking params stripped from URL
    expect(markdown).toContain(
      '## Safe &lt;script&gt;Markdown&lt;/script&gt; Guide',
    );
    expect(markdown).toContain('- Source: Engineering &lt;Blog&gt;');
    expect(markdown).toContain('- URL: https://eng.example/markdown-guide');
    expect(markdown).toContain('> Second quote from the same article.');
    expect(markdown).toContain(
      '> Never allow &lt;img src=x onerror=alert(1)&gt; raw tags.',
    );
    expect(markdown).toContain(
      'Note: Escape &lt;script&gt;alert(1)&lt;/script&gt; in notes too.',
    );
    expect(markdown).toContain('## Active Reading Workflows');
    expect(markdown).toContain('- Source: Product Weekly');
    expect(markdown).toContain('- URL: https://product.example/active-reading');
    expect(markdown).toContain(
      '> Reviewing notes across sources compounds insight.',
    );
    expect(markdown).toContain('Note: Sync into personal notebook.');

    // Raw HTML tags must never appear unescaped in exported Markdown
    expect(markdown).not.toContain('<script>');
    expect(markdown).not.toContain('<img ');
  });
});
