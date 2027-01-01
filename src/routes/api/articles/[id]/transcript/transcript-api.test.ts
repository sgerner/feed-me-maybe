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

describe('GET /api/articles/[id]/transcript', () => {
  let dbHandle: TestDbHandle;

  beforeEach(() => {
    dbHandle = createTestDb('feed-transcript-api-');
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

  it('returns empty cues when article has no transcript URL', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
    });

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ format: null, timed: false, cues: [] });
  });

  it('rejects private network transcript URLs with 400', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureTranscriptUrl: 'http://127.0.0.1/transcript.vtt',
      enclosureTranscriptType: 'text/vtt',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces the 2 MiB response byte limit and returns 413 on oversized payloads', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureTranscriptUrl: 'https://93.184.216.34/large.vtt',
      enclosureTranscriptType: 'text/vtt',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('x'.repeat(2 * 1024 * 1024 + 64), {
        status: 200,
        headers: { 'content-type': 'text/vtt' },
      }),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(413);
  });

  it('rejects disallowed upstream content-types with 502', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureTranscriptUrl: 'https://93.184.216.34/binary.vtt',
      enclosureTranscriptType: 'text/vtt',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('not a transcript', {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(502);
  });

  it.each(['application/octet-stream', 'binary/octet-stream'])(
    'accepts a WebVTT transcript served as %s',
    async (contentType) => {
      const feedId = insertTestFeed(dbHandle.db);
      const articleId = insertTestArticle(dbHandle.db, {
        feedId,
        enclosureTranscriptUrl: 'https://93.184.216.34/ep.vtt',
        enclosureTranscriptType: 'text/vtt',
      });
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('WEBVTT\n\n00:01.000 --> 00:02.000\nhi\n', {
          headers: { 'content-type': contentType },
        }),
      );

      const res = await GET(createEvent(articleId));
      expect(res.status).toBe(200);
    },
  );

  it('returns normalized timed cues for a valid WebVTT transcript', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep1.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureTranscriptUrl: 'https://93.184.216.34/ep1.vtt',
      enclosureTranscriptType: 'text/vtt',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `WEBVTT

00:14:05.000 --> 00:14:17.000
<v Alex Chen>When a client reconnects after three days offline.</v>

00:14:18.000 --> 00:14:30.000
<v Maya Patel>We pair Hybrid Logical Clocks with tie-breakers.</v>
`,
        {
          status: 200,
          headers: { 'content-type': 'text/vtt; charset=utf-8' },
        },
      ),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
    expect(await res.json()).toEqual({
      format: 'vtt',
      timed: true,
      cues: [
        {
          startTime: 845,
          endTime: 857,
          speaker: 'Alex Chen',
          text: 'When a client reconnects after three days offline.',
        },
        {
          startTime: 858,
          endTime: 870,
          speaker: 'Maya Patel',
          text: 'We pair Hybrid Logical Clocks with tie-breakers.',
        },
      ],
    });
  });

  it('returns normalized untimed plain-text cues for an HTML transcript', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep2.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureTranscriptUrl: 'https://93.184.216.34/ep2.html',
      enclosureTranscriptType: 'text/html',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        '<html><body><script>alert(1)</script><p><b>Host:</b> Welcome back.</p></body></html>',
        {
          status: 200,
          headers: { 'content-type': 'text/html' },
        },
      ),
    );

    const res = await GET(createEvent(articleId));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      format: 'html',
      timed: false,
      cues: [{ startTime: null, text: 'Host: Welcome back.' }],
    });
  });

  it('returns 502 when upstream returns an invalid JSON transcript', async () => {
    const feedId = insertTestFeed(dbHandle.db);
    const articleId = insertTestArticle(dbHandle.db, {
      feedId,
      enclosureUrl: 'https://93.184.216.34/ep3.mp3',
      enclosureType: 'audio/mpeg',
      enclosureKind: 'audio',
      enclosureTranscriptUrl: 'https://93.184.216.34/bad.json',
      enclosureTranscriptType: 'application/json',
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
