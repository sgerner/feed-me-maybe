import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { POST as articleStatePost } from './article-state/+server';
import { POST as feedsPost } from './feeds/+server';
import { POST as feedsPreviewPost } from './feeds/preview/+server';
import { POST as opmlImportPost } from './opml/import/+server';
import { POST as redditCommentsPost } from './reddit/comments/+server';
import {
  DELETE as searchesDelete,
  PATCH as searchesPatch,
  POST as searchesPost,
} from './searches/+server';
import { POST as settingsPost } from './settings/+server';
import { POST as previewSelectorPost } from './feeds/[id]/preview-selector/+server';

type Handler = (event: never) => Response | Promise<Response>;

// Routes that read a JSON object body. A JSON `null` body used to throw on the
// first property access and surface as a 500.
const routes: Array<[string, string, Handler]> = [
  ['POST /api/article-state', 'POST', articleStatePost],
  ['POST /api/feeds', 'POST', feedsPost],
  ['POST /api/feeds/preview', 'POST', feedsPreviewPost],
  ['POST /api/feeds/[id]/preview-selector', 'POST', previewSelectorPost],
  ['POST /api/opml/import', 'POST', opmlImportPost],
  ['POST /api/reddit/comments', 'POST', redditCommentsPost],
  ['POST /api/searches', 'POST', searchesPost],
  ['PATCH /api/searches', 'PATCH', searchesPatch],
  ['DELETE /api/searches', 'DELETE', searchesDelete],
  ['POST /api/settings', 'POST', settingsPost],
];

describe('API routes with JSON object bodies', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-invalid-bodies-');
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function send(
    handler: Handler,
    method: string,
    body: string | undefined,
    { sessionId = 'test-session', id = 'missing' } = {},
  ) {
    return handler({
      request: new Request('http://localhost/api', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body,
      }),
      locals: { sessionId: sessionId || undefined },
      params: { id },
    } as never);
  }

  describe.each(routes)('%s', (_name, method, handler) => {
    it.each([
      ['JSON null', 'null'],
      ['a JSON array', '[]'],
      ['a JSON string', '"text"'],
      ['a JSON number', '123'],
      ['malformed JSON', 'not json'],
      ['an empty body', ''],
    ])('answers 400 for %s instead of failing', async (_label, body) => {
      const response = await send(handler, method, body);

      expect(response.status).toBe(400);
      expect(typeof (await response.json()).error).toBe('string');
    });

    it('checks the session before reading the body', async () => {
      const response = await send(handler, method, 'null', { sessionId: '' });

      expect(response.status).toBe(401);
    });
  });

  describe('POST /api/opml/import', () => {
    it.each([
      ['missing', {}],
      ['empty', { opml: '' }],
      ['a number', { opml: 123 }],
      ['an object', { opml: {} }],
      ['an array', { opml: ['<opml/>'] }],
      ['true', { opml: true }],
    ])('rejects opml content that is %s', async (_label, body) => {
      const response = await send(opmlImportPost, 'POST', JSON.stringify(body));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'OPML content required',
      });
    });

    it('still imports valid OPML text', async () => {
      const response = await send(
        opmlImportPost,
        'POST',
        JSON.stringify({
          opml: '<opml version="2.0"><head/><body></body></opml>',
        }),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ imported: 0, errors: [] });
    });
  });

  it('still creates and renames a saved search with valid bodies', async () => {
    const created = await send(
      searchesPost,
      'POST',
      JSON.stringify({ name: 'Rust', query: 'rust' }),
    );
    expect(created.status).toBe(201);
    const { search } = await created.json();
    expect(search).toMatchObject({ name: 'Rust', query: 'rust' });

    const renamed = await send(
      searchesPatch,
      'PATCH',
      JSON.stringify({ id: search.id, name: 'Rust news' }),
    );
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).search.name).toBe('Rust news');
  });
});
