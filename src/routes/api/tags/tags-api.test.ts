import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { parseSearchQuery } from '#lib/search-query.ts';
import { searchArticles } from '#lib/server/search.ts';
import { GET as getTags } from './+server.ts';
import {
  DELETE as deleteArticleTag,
  GET as getArticleTagsRoute,
  POST as postArticleTag,
  PUT as putArticleTags,
} from '../articles/[id]/tags/+server.ts';
import { GET as getArticles } from '../articles/+server.ts';
import { load as loadSavedPage } from '../../saved/+page.server.ts';

describe('article tags API, Saved filtering, and tag: search', () => {
  let handle: TestDbHandle;

  beforeAll(() => {
    handle = createTestDb('feed-me-maybe-tags-api-');
  });

  beforeEach(() => {
    handle.reset();
  });

  afterAll(() => {
    handle.cleanup();
  });

  it('enforces session auth on /api/tags and /api/articles/[id]/tags', async () => {
    const unauthTags = await getTags({
      locals: {},
      url: new URL('http://localhost/api/tags'),
    } as never);
    expect(unauthTags.status).toBe(401);

    const unauthPost = await postArticleTag({
      params: { id: 'a1' },
      locals: {},
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: 'rust' }),
      }),
    } as never);
    expect(unauthPost.status).toBe(401);
  });

  it('supports POST, PUT, GET, DELETE on /api/articles/[id]/tags and GET /api/tags counts', async () => {
    insertTestFeed(handle.db, { id: 'f1', title: 'Tech Feed' });
    insertTestArticle(handle.db, {
      id: 'a1',
      feedId: 'f1',
      title: 'Rust Memory Model',
      saved: true,
    });
    insertTestArticle(handle.db, {
      id: 'a2',
      feedId: 'f1',
      title: 'Systems Design Notes',
      saved: false,
    });

    const postRes = await postArticleTag({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: '  Rust  ' }),
      }),
    } as never);
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ articleId: 'a1', tags: ['Rust'] });

    const postSecondRes = await postArticleTag({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: 'Q2   Research' }),
      }),
    } as never);
    expect(postSecondRes.status).toBe(200);
    expect(await postSecondRes.json()).toEqual({
      articleId: 'a1',
      tags: ['Rust', 'Q2 Research'],
    });

    const putRes = await putArticleTags({
      params: { id: 'a2' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a2/tags', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: ['rust', 'RUST', 'architecture'] }),
      }),
    } as never);
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({
      articleId: 'a2',
      tags: ['rust', 'architecture'],
    });

    const allTagsRes = await getTags({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/tags'),
    } as never);
    expect(allTagsRes.status).toBe(200);
    const allTagsBody = (await allTagsRes.json()) as {
      tags: Array<{ tag: string; normalizedTag: string; count: number }>;
    };
    expect(
      allTagsBody.tags.map((t) => ({
        normalizedTag: t.normalizedTag,
        count: t.count,
      })),
    ).toEqual([
      { normalizedTag: 'rust', count: 2 },
      { normalizedTag: 'architecture', count: 1 },
      { normalizedTag: 'q2 research', count: 1 },
    ]);

    const savedTagsRes = await getTags({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/tags?saved=1'),
    } as never);
    const savedTagsBody = (await savedTagsRes.json()) as {
      tags: Array<{ normalizedTag: string; count: number }>;
    };
    expect(
      savedTagsBody.tags.map((t) => ({
        normalizedTag: t.normalizedTag,
        count: t.count,
      })),
    ).toEqual([
      { normalizedTag: 'q2 research', count: 1 },
      { normalizedTag: 'rust', count: 1 },
    ]);

    const delRes = await deleteArticleTag({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles/a1/tags'),
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: 'rust' }),
      }),
    } as never);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      articleId: 'a1',
      tags: ['Q2 Research'],
    });

    const getRes = await getArticleTagsRoute({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      articleId: 'a1',
      tags: ['Q2 Research'],
    });
  });

  it('rejects invalid tags, >50 chars, >20 tags, and unknown articles', async () => {
    insertTestFeed(handle.db, { id: 'f1', title: 'Feed' });
    insertTestArticle(handle.db, { id: 'a1', feedId: 'f1', title: 'Article' });

    const missingArticle = await postArticleTag({
      params: { id: 'does-not-exist' },
      locals: { sessionId: 'sess-1' },
      request: new Request(
        'http://localhost/api/articles/does-not-exist/tags',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tag: 'rust' }),
        },
      ),
    } as never);
    expect(missingArticle.status).toBe(404);

    const tooLong = await postArticleTag({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: 'x'.repeat(51) }),
      }),
    } as never);
    expect(tooLong.status).toBe(400);

    const twenty = Array.from({ length: 20 }, (_, i) => `tag-${i + 1}`);
    const putTwenty = await putArticleTags({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: twenty }),
      }),
    } as never);
    expect(putTwenty.status).toBe(200);

    const twentyFirst = await postArticleTag({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a1/tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag: 'tag-21' }),
      }),
    } as never);
    expect(twentyFirst.status).toBe(400);
  });

  it('filters /saved by tag combined with unread, inProgress, sort, and cursor/offset pagination', async () => {
    const baseTime = 1_700_000_000_000;
    insertTestFeed(handle.db, { id: 'f1', title: 'Feed' });
    insertTestArticle(handle.db, {
      id: 's1',
      feedId: 'f1',
      title: 'Saved Rust Unread',
      saved: true,
      read: false,
    });
    insertTestArticle(handle.db, {
      id: 's2',
      feedId: 'f1',
      title: 'Saved Rust Read InProgress',
      saved: true,
      read: true,
    });
    insertTestArticle(handle.db, {
      id: 's3',
      feedId: 'f1',
      title: 'Saved Rust Unread Latest',
      saved: true,
      read: false,
    });
    insertTestArticle(handle.db, {
      id: 's4',
      feedId: 'f1',
      title: 'Saved Other Tag',
      saved: true,
      read: false,
    });

    handle.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(baseTime + 1000, 's1');
    handle.db
      .prepare(
        'UPDATE articles SET saved_at = ?, reading_progress_ratio = 0.4 WHERE id = ?',
      )
      .run(baseTime + 2000, 's2');
    handle.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(baseTime + 3000, 's3');
    handle.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(baseTime + 4000, 's4');

    for (const [articleId, tag] of [
      ['s1', 'Rust'],
      ['s2', 'rust'],
      ['s3', 'Rust'],
      ['s4', 'Cooking'],
    ] as const) {
      await postArticleTag({
        params: { id: articleId },
        locals: { sessionId: 'sess-1' },
        request: new Request(
          `http://localhost/api/articles/${articleId}/tags`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tag }),
          },
        ),
      } as never);
    }

    const filteredUnread = (await loadSavedPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?tag=rust&unread=1&sort=oldest'),
      request: new Request(
        'http://localhost/saved?tag=rust&unread=1&sort=oldest',
      ),
    } as never)) as {
      articles: Array<{ id: string; user_tags?: string[] }>;
      activeTag: string;
      totalArticles: number;
    };
    expect(filteredUnread.activeTag).toBe('rust');
    expect(filteredUnread.totalArticles).toBe(2);
    expect(filteredUnread.articles.map((a) => a.id)).toEqual(['s1', 's3']);
    expect(filteredUnread.articles[0].user_tags).toEqual(['Rust']);

    const filteredInProgress = (await loadSavedPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/saved?tag=RUST&inProgress=1'),
      request: new Request('http://localhost/saved?tag=RUST&inProgress=1'),
    } as never)) as {
      articles: Array<{ id: string }>;
    };
    expect(filteredInProgress.articles.map((a) => a.id)).toEqual(['s2']);

    // Cursor pagination via /api/articles?saved=1&tag=rust
    const page1Res = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/articles?saved=1&tag=rust&limit=2'),
    } as never);
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      articles: Array<{ id: string; user_tags?: string[] }>;
      nextCursor: string | null;
    };
    expect(page1.articles.map((a) => a.id)).toEqual(['s3', 's2']);
    expect(page1.articles[0].user_tags).toEqual(['Rust']);
    expect(page1.nextCursor).toBeTruthy();

    const page2Res = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/api/articles?saved=1&tag=rust&limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
      ),
    } as never);
    const page2 = (await page2Res.json()) as {
      articles: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(page2.articles.map((a) => a.id)).toEqual(['s1']);
    expect(page2.nextCursor).toBeNull();

    // Offset pagination via /api/articles?saved=1&tag=rust&offset=2
    const offsetRes = await getArticles({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/api/articles?saved=1&tag=rust&limit=2&offset=2',
      ),
    } as never);
    const offsetPage = (await offsetRes.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(offsetPage.articles.map((a) => a.id)).toEqual(['s1']);
  });

  it('parses and executes tag:, tag:"multi word", and -tag: without conflicting with feed categories', async () => {
    insertTestFeed(handle.db, {
      id: 'f1',
      title: 'Feed One',
      category: 'rust',
    });
    insertTestArticle(handle.db, {
      id: 'a-user-tag',
      feedId: 'f1',
      title: 'Memory allocator deep dive',
      categories: JSON.stringify(['systems']),
      saved: true,
    });
    insertTestArticle(handle.db, {
      id: 'a-feed-cat-only',
      feedId: 'f1',
      title: 'Memory safety in compilers',
      categories: JSON.stringify(['rust']),
      saved: true,
    });
    insertTestArticle(handle.db, {
      id: 'a-archived',
      feedId: 'f1',
      title: 'Memory notes archived',
      saved: true,
    });

    await putArticleTags({
      params: { id: 'a-user-tag' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a-user-tag/tags', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: ['Rust', 'Q2 Research'] }),
      }),
    } as never);
    await putArticleTags({
      params: { id: 'a-archived' },
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/articles/a-archived/tags', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags: ['Rust', 'archived'] }),
      }),
    } as never);

    const parsed = parseSearchQuery(
      'is:saved tag:rust tag:"Q2 Research" -tag:archived memory',
    );
    expect(parsed.filters.saved).toBe(true);
    expect(parsed.filters.tags).toEqual(['rust', 'Q2 Research']);
    expect(parsed.filters.excludeTags).toEqual(['archived']);

    const matched = searchArticles({
      query: 'is:saved tag:rust memory -tag:archived',
    });
    expect(matched.articles.map((a) => a.id)).toEqual(['a-user-tag']);

    const multiWord = searchArticles({
      query: 'tag:"q2   research"',
    });
    expect(multiWord.articles.map((a) => a.id)).toEqual(['a-user-tag']);

    // Feed category 'rust' does NOT match tag:rust, while category:rust still matches it
    const tagOnly = searchArticles({ query: 'tag:rust' });
    expect(tagOnly.articles.map((a) => a.id).sort()).toEqual([
      'a-archived',
      'a-user-tag',
    ]);
    const categoryOnly = searchArticles({ query: 'category:rust' });
    expect(categoryOnly.articles.map((a) => a.id)).toContain('a-feed-cat-only');
  });
});
