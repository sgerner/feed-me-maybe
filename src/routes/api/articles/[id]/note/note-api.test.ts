import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { MAX_ARTICLE_NOTE_LENGTH } from '#lib/utils/article-note.ts';
import { PATCH as patchArticleNote } from './+server.ts';
import { load as loadArticlePage } from '../../../../articles/[id]/+page.server.ts';

function makePatchRequest(id: string, body: unknown): Request {
  return new Request(`http://localhost/api/articles/${id}/note`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('PATCH /api/articles/[id]/note and reader loader', () => {
  let handle: TestDbHandle;

  beforeAll(() => {
    handle = createTestDb('feed-me-maybe-article-note-api-');
  });

  beforeEach(() => {
    handle.reset();
  });

  afterAll(() => {
    handle.cleanup();
  });

  it('returns 401 when unauthenticated', async () => {
    const res = await patchArticleNote({
      params: { id: 'a1' },
      locals: {},
      request: makePatchRequest('a1', { note: 'Takeaway' }),
    } as never);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 404 for unknown article IDs', async () => {
    const res = await patchArticleNote({
      params: { id: 'missing-article' },
      locals: { sessionId: 'sess-1' },
      request: makePatchRequest('missing-article', { note: 'Takeaway' }),
    } as never);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Article not found' });
  });

  it('returns 400 for missing, non-string, or oversized notes', async () => {
    insertTestFeed(handle.db, { id: 'f1', title: 'Tech Feed' });
    insertTestArticle(handle.db, { id: 'a1', feedId: 'f1', title: 'Post' });

    const missingRes = await patchArticleNote({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: makePatchRequest('a1', {}),
    } as never);
    expect(missingRes.status).toBe(400);

    const nonStringRes = await patchArticleNote({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: makePatchRequest('a1', { note: 12345 }),
    } as never);
    expect(nonStringRes.status).toBe(400);

    const oversizedRes = await patchArticleNote({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: makePatchRequest('a1', {
        note: 'x'.repeat(MAX_ARTICLE_NOTE_LENGTH + 1),
      }),
    } as never);
    expect(oversizedRes.status).toBe(400);
  });

  it('persists normalized note with ISO timestamp, loads it in reader page, and supports clearing', async () => {
    insertTestFeed(handle.db, { id: 'f1', title: 'Tech Feed' });
    insertTestArticle(handle.db, {
      id: 'a1',
      feedId: 'f1',
      title: 'SQLite WAL Deep Dive',
      content: '<p>Body</p>',
    });

    const saveRes = await patchArticleNote({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: makePatchRequest('a1', {
        note: '  Line one\r\nLine two\rLine three  ',
      }),
    } as never);

    expect(saveRes.status).toBe(200);
    const savedBody = (await saveRes.json()) as {
      articleId: string;
      note: string;
      noteUpdatedAt: string | null;
    };
    expect(savedBody.articleId).toBe('a1');
    expect(savedBody.note).toBe('Line one\nLine two\nLine three');
    expect(typeof savedBody.noteUpdatedAt).toBe('string');
    expect(Number.isNaN(Date.parse(savedBody.noteUpdatedAt ?? ''))).toBe(false);

    const pageData = (await loadArticlePage({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/articles/a1'),
      isDataRequest: false,
      request: new Request('http://localhost/articles/a1'),
    } as never)) as {
      article: { note: string; note_updated_at: string | null };
    };
    expect(pageData.article.note).toBe('Line one\nLine two\nLine three');
    expect(pageData.article.note_updated_at).toBe(savedBody.noteUpdatedAt);

    const clearRes = await patchArticleNote({
      params: { id: 'a1' },
      locals: { sessionId: 'sess-1' },
      request: makePatchRequest('a1', { note: '   \r\n  ' }),
    } as never);
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      articleId: 'a1',
      note: '',
      noteUpdatedAt: null,
    });

    const clearedRow = handle.db
      .prepare('SELECT note, note_updated_at FROM articles WHERE id = ?')
      .get('a1') as { note: string; note_updated_at: string | null };
    expect(clearedRow).toEqual({ note: '', note_updated_at: null });
  });
});
