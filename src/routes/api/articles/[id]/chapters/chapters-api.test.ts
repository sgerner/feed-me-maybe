import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';
import { GET } from './+server.ts';

function createEvent(articleId: string, sessionId: string | null = 'sess-1') {
  return {
    params: { id: articleId },
    locals: { sessionId },
  } as Parameters<typeof GET>[0];
}

describe('GET /api/articles/[id]/chapters', () => {
  let dbHandle: TestDbHandle;

  beforeEach(() => {
    dbHandle = createTestDb('feed-chapters-api-');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    dbHandle.cleanup();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await GET(createEvent('missing', null));
    expect(res.status).toBe(401);
  });

  it('returns 404 when article does not exist', async () => {
    const res = await GET(createEvent('no-such-article'));
    expect(res.status).toBe(404);
  });

  it('returns empty chapters when article has no chapters URL', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
    });

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version: null, chapters: [] });
  });

  it('rejects non-public private network chapter URLs with 400', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureChaptersUrl: 'http://127.0.0.1/chapters.json',
      enclosureChaptersType: 'application/json+chapters',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces the response byte limit and returns 413 on oversized payloads', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureChaptersUrl: 'https://93.184.216.34/large-chapters.json',
      enclosureChaptersType: 'application/json+chapters',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('x'.repeat(600 * 1024), {
        status: 200,
        headers: { 'content-type': 'application/json+chapters' },
      }),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(413);
  });

  it('returns normalized sorted chapters for a valid Podcasting 2.0 JSON file', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureChaptersUrl: 'https://93.184.216.34/chapters.json',
      enclosureChaptersType: 'application/json+chapters',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          version: '1.2.0',
          chapters: [
            {
              startTime: 180,
              title: 'Second Chapter',
              url: 'https://example.com/ch2',
            },
            { startTime: 0, title: 'Intro', url: 'javascript:alert(1)' },
            { startTime: 90, title: 'Hidden Ad', toc: false },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json+chapters' },
        },
      ),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: '1.2.0',
      chapters: [
        { startTime: 0, title: 'Intro' },
        {
          startTime: 180,
          title: 'Second Chapter',
          url: 'https://example.com/ch2',
        },
      ],
    });
  });

  it('returns 502 when upstream returns invalid JSON', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureChaptersUrl: 'https://93.184.216.34/bad.json',
      enclosureChaptersType: 'application/json+chapters',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{not-valid-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(502);
  });
});
