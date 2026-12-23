import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import {
  MAX_HIGHLIGHT_NOTE_LENGTH,
  MAX_HIGHLIGHT_QUOTE_LENGTH,
} from '#lib/utils/article-highlights.ts';
import { GET, POST } from './+server.ts';
import { DELETE, PATCH } from './[highlightId]/+server.ts';

function makeJsonRequest(method: string, body: unknown): Request {
  return new Request('http://localhost/api/articles/test/highlights', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Article highlights API (/api/articles/[id]/highlights)', () => {
  let handle: TestDbHandle;
  let articleId: string;

  beforeAll(() => {
    handle = createTestDb('feed-highlights-api-');
  });

  afterAll(() => {
    handle.cleanup();
  });

  beforeEach(() => {
    handle.reset();
    const feedId = insertTestFeed(handle.db, { title: 'Test Feed' });
    articleId = insertTestArticle(handle.db, {
      feedId,
      title: 'Highlightable Article',
      content: '<p>First passage. Second passage.</p>',
    });
  });

  it('rejects unauthenticated requests with 401 across all methods', async () => {
    const unauthLocals = { sessionId: null };

    const getRes = await GET({
      params: { id: articleId },
      locals: unauthLocals,
    } as never);
    expect(getRes.status).toBe(401);

    const postRes = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', { quoteText: 'First passage.' }),
      locals: unauthLocals,
    } as never);
    expect(postRes.status).toBe(401);

    const patchRes = await PATCH({
      params: { id: articleId, highlightId: 'hl-1' },
      request: makeJsonRequest('PATCH', { note: 'Updated' }),
      locals: unauthLocals,
    } as never);
    expect(patchRes.status).toBe(401);

    const deleteRes = await DELETE({
      params: { id: articleId, highlightId: 'hl-1' },
      locals: unauthLocals,
    } as never);
    expect(deleteRes.status).toBe(401);
  });

  it('creates, lists, updates, clears notes, and deletes highlights', async () => {
    const locals = { sessionId: 'sess-1' };

    const createRes = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', {
        quoteText: '  First passage.  ',
        prefixText: 'Before ',
        suffixText: ' Second passage.',
        note: '  Remember this  ',
        bodyOrigin: 'feed',
      }),
      locals,
    } as never);
    expect(createRes.status).toBe(201);
    const createdPayload = (await createRes.json()) as {
      highlight: {
        id: string;
        articleId: string;
        quoteText: string;
        prefixText: string;
        suffixText: string;
        note: string;
        bodyOrigin: string;
      };
    };
    expect(createdPayload.highlight).toMatchObject({
      articleId,
      quoteText: 'First passage.',
      prefixText: 'Before ',
      suffixText: ' Second passage.',
      note: 'Remember this',
      bodyOrigin: 'feed',
    });

    const highlightId = createdPayload.highlight.id;

    const listRes = await GET({
      params: { id: articleId },
      locals,
    } as never);
    expect(listRes.status).toBe(200);
    const listPayload = (await listRes.json()) as {
      highlights: Array<{ id: string; note: string }>;
    };
    expect(listPayload.highlights).toHaveLength(1);
    expect(listPayload.highlights[0]?.id).toBe(highlightId);

    const patchRes = await PATCH({
      params: { id: articleId, highlightId },
      request: makeJsonRequest('PATCH', { note: 'Refined note' }),
      locals,
    } as never);
    expect(patchRes.status).toBe(200);
    const patchPayload = (await patchRes.json()) as {
      highlight: { id: string; note: string };
    };
    expect(patchPayload.highlight.note).toBe('Refined note');

    // Clear note with empty string
    const clearRes = await PATCH({
      params: { id: articleId, highlightId },
      request: makeJsonRequest('PATCH', { note: '   ' }),
      locals,
    } as never);
    expect(clearRes.status).toBe(200);
    const clearPayload = (await clearRes.json()) as {
      highlight: { note: string };
    };
    expect(clearPayload.highlight.note).toBe('');

    const deleteRes = await DELETE({
      params: { id: articleId, highlightId },
      locals,
    } as never);
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true, id: highlightId });

    const listAfterDelete = await GET({
      params: { id: articleId },
      locals,
    } as never);
    expect(await listAfterDelete.json()).toEqual({ highlights: [] });
  });

  it('enforces input bounds and returns 400 on invalid payloads and 404 on missing records', async () => {
    const locals = { sessionId: 'sess-1' };

    // Malformed JSON
    const badJson = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', '{not-json'),
      locals,
    } as never);
    expect(badJson.status).toBe(400);

    // Empty quote
    const emptyQuote = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', { quoteText: '   ' }),
      locals,
    } as never);
    expect(emptyQuote.status).toBe(400);

    // Quote over 4000 chars
    const longQuote = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', {
        quoteText: 'a'.repeat(MAX_HIGHLIGHT_QUOTE_LENGTH + 1),
      }),
      locals,
    } as never);
    expect(longQuote.status).toBe(400);

    // Note over 2000 chars on POST
    const longNote = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', {
        quoteText: 'Valid quote',
        note: 'n'.repeat(MAX_HIGHLIGHT_NOTE_LENGTH + 1),
      }),
      locals,
    } as never);
    expect(longNote.status).toBe(400);

    // Missing article returns 404
    const missingArticleGet = await GET({
      params: { id: 'nonexistent-article' },
      locals,
    } as never);
    expect(missingArticleGet.status).toBe(404);

    const missingArticlePost = await POST({
      params: { id: 'nonexistent-article' },
      request: makeJsonRequest('POST', { quoteText: 'Valid quote' }),
      locals,
    } as never);
    expect(missingArticlePost.status).toBe(404);

    // Create a valid highlight to test PATCH bounds & 404
    const created = (await (
      await POST({
        params: { id: articleId },
        request: makeJsonRequest('POST', { quoteText: 'Valid quote' }),
        locals,
      } as never)
    ).json()) as { highlight: { id: string } };

    const longPatchNote = await PATCH({
      params: { id: articleId, highlightId: created.highlight.id },
      request: makeJsonRequest('PATCH', {
        note: 'n'.repeat(MAX_HIGHLIGHT_NOTE_LENGTH + 1),
      }),
      locals,
    } as never);
    expect(longPatchNote.status).toBe(400);

    const missingHighlightPatch = await PATCH({
      params: { id: articleId, highlightId: 'does-not-exist' },
      request: makeJsonRequest('PATCH', { note: 'hi' }),
      locals,
    } as never);
    expect(missingHighlightPatch.status).toBe(404);

    const missingHighlightDelete = await DELETE({
      params: { id: articleId, highlightId: 'does-not-exist' },
      locals,
    } as never);
    expect(missingHighlightDelete.status).toBe(404);
  });

  it('cascades deletion of article_highlights when the parent article is deleted', async () => {
    const locals = { sessionId: 'sess-1' };
    const createRes = await POST({
      params: { id: articleId },
      request: makeJsonRequest('POST', {
        quoteText: 'First passage.',
        note: 'Cascade test',
      }),
      locals,
    } as never);
    expect(createRes.status).toBe(201);

    expect(
      handle.db
        .prepare('SELECT COUNT(*) FROM article_highlights WHERE article_id = ?')
        .pluck()
        .get(articleId),
    ).toBe(1);

    handle.db.prepare('DELETE FROM articles WHERE id = ?').run(articleId);

    expect(
      handle.db
        .prepare('SELECT COUNT(*) FROM article_highlights WHERE article_id = ?')
        .pluck()
        .get(articleId),
    ).toBe(0);
  });
});
