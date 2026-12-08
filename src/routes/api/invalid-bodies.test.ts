import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import {
  MAX_MANUAL_CRAWL_RETRY_BATCH,
  MAX_MANUAL_JEV_RETRY_BATCH,
} from '#lib/server/feed/job-queue.ts';
import { POST as aiConfigPost } from './ai/config/+server';
import { POST as aiTestPost } from './ai/test/+server';
import { POST as articleStatePost } from './article-state/+server';
import { POST as feedsPost } from './feeds/+server';
import { POST as crawlRetryPost } from './feeds/crawl-retry/+server';
import { POST as jevRetryPost } from './feeds/jev-retry/+server';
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
  ['POST /api/ai/config', 'POST', aiConfigPost],
  ['POST /api/ai/test', 'POST', aiTestPost],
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
  const originalJevApiKey = process.env.JEV_API_KEY;

  beforeAll(() => {
    process.env.JEV_API_KEY = 'test-jev-key';
    testDb = createTestDb('feed-me-maybe-invalid-bodies-');
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalJevApiKey === undefined) delete process.env.JEV_API_KEY;
    else process.env.JEV_API_KEY = originalJevApiKey;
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

  describe.each([
    [
      'POST /api/feeds/crawl-retry',
      crawlRetryPost as Handler,
      MAX_MANUAL_CRAWL_RETRY_BATCH,
      true,
    ],
    [
      'POST /api/feeds/jev-retry',
      jevRetryPost as Handler,
      MAX_MANUAL_JEV_RETRY_BATCH,
      false,
    ],
  ] as const)(
    '%s (optional JSON object body)',
    (_name, handler, defaultLimit, validatesFeedId) => {
      it.each([
        ['JSON null', 'null'],
        ['a JSON array', '[]'],
        ['a JSON string', '"text"'],
        ['a JSON number', '123'],
        ['malformed JSON', 'not json'],
      ])('answers 400 for %s', async (_label, body) => {
        const response = await send(handler, 'POST', body);

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: 'Invalid request body',
        });
      });

      it.each([
        ['zero', { limit: 0 }],
        ['negative', { limit: -1 }],
        ['non-integer', { limit: 1.5 }],
        ['a string', { limit: '5' }],
      ])('answers 400 when limit is %s', async (_label, payload) => {
        const response = await send(handler, 'POST', JSON.stringify(payload));

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: 'limit must be a positive integer',
        });
      });

      if (validatesFeedId) {
        it.each([
          ['empty', { feedId: '' }],
          ['whitespace', { feedId: '   ' }],
          ['non-string', { feedId: 123 }],
        ])('answers 400 when feedId is %s', async (_label, payload) => {
          const response = await send(handler, 'POST', JSON.stringify(payload));

          expect(response.status).toBe(400);
          expect(await response.json()).toEqual({
            error: 'feedId must be a non-empty string',
          });
        });
      }

      it('checks the session before reading the body', async () => {
        const response = await send(handler, 'POST', 'null', { sessionId: '' });

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'Unauthorized' });
      });

      it.each([
        ['an empty body', ''],
        ['a whitespace body', '   '],
      ])('answers 200 with default limit for %s', async (_label, body) => {
        const response = await send(handler, 'POST', body);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          success: true,
          retried: 0,
          queued: 0,
          queuedCount: 0,
          limit: defaultLimit,
        });
      });
    },
  );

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

    it('still imports valid OPML text with structured summary counts', async () => {
      const response = await send(
        opmlImportPost,
        'POST',
        JSON.stringify({
          opml: '<opml version="2.0"><head/><body><outline text="Valid Feed" xmlUrl="https://valid-opml-import.example/rss"/></body></opml>',
        }),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        imported: 1,
        added: 1,
        updated: 0,
        unchanged: 0,
        errors: [],
        updatedFeeds: [],
      });
    });

    it.each([
      [
        'broken XML',
        '<opml><body><outline text="Broken" xmlUrl="https://a.example/rss"></body></opml>',
        /not valid XML/i,
      ],
      [
        'an RSS feed',
        '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title></channel></rss>',
        /single RSS or Atom feed/i,
      ],
      [
        'an Atom feed',
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Feed</title></feed>',
        /single RSS or Atom feed/i,
      ],
      [
        'an HTML web page',
        '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>Page</body></html>',
        /HTML web page/i,
      ],
      [
        'an empty OPML file',
        '<opml version="2.0"><head/><body></body></opml>',
        /No feed subscriptions were found/i,
      ],
    ])(
      'returns HTTP 400 with actionable guidance for %s',
      async (_label, opml, expectedError) => {
        const response = await send(
          opmlImportPost,
          'POST',
          JSON.stringify({ opml }),
        );

        expect(response.status).toBe(400);
        const payload = (await response.json()) as { error?: string };
        expect(payload.error).toMatch(expectedError);
      },
    );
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
