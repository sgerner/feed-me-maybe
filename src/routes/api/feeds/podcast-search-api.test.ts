import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import type { PodcastSearchResponse } from '#lib/feed-preview.ts';

vi.mock('$app/env', () => ({
  building: true,
  dev: true,
}));

vi.mock('#lib/server/proxy.ts', () => ({
  getConfiguredProxyBaseUrl: () => 'https://proxy.example.workers.dev',
}));

vi.mock('#lib/server/sources/platforms.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/sources/platforms.ts')>();
  return {
    ...actual,
    searchApplePodcasts: vi.fn(),
  };
});

import { POST as podcastSearchPost } from './podcast-search/+server';

describe('POST /api/feeds/podcast-search', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-podcast-search-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { searchApplePodcasts } =
      await import('#lib/server/sources/platforms.ts');
    vi.mocked(searchApplePodcasts).mockReset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  function sendSearch(body: unknown, sessionId: string | null = 'sess-1') {
    return podcastSearchPost({
      locals: { sessionId: sessionId ?? undefined },
      request: new Request('http://localhost/api/feeds/podcast-search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    } as Parameters<typeof podcastSearchPost>[0]);
  }

  it('rejects unauthenticated requests with HTTP 401', async () => {
    const response = await sendSearch({ query: 'Acquired' }, null);
    expect(response.status).toBe(401);
    const payload = (await response.json()) as { error?: string };
    expect(payload.error).toBe('Unauthorized');
  });

  it('rejects blank, missing, non-string, and overly long queries with HTTP 400', async () => {
    const invalidBodies: unknown[] = [
      'not-json',
      {},
      { query: '' },
      { query: '   \t\n  ' },
      { query: 42 },
      { query: 'a'.repeat(201) },
      { query: 'Acquired', use_proxy: 'yes' },
      { query: 'Acquired', limit: 0 },
      { query: 'Acquired', limit: 11 },
      { query: 'Acquired', limit: 2.5 },
    ];

    for (const body of invalidBodies) {
      const response = await sendSearch(body);
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error?: string };
      expect(payload.error).toBeTruthy();
    }
  });

  it('returns normalized podcast results annotated with alreadySubscribed, feedId, enabled, and pollSuspendedReason', async () => {
    const now = Date.now();
    testDb.db
      .prepare(
        `INSERT INTO feeds (id, url, redirected_from_url, title, category, enabled, poll_suspended_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'feed-active',
        'https://feeds.transistor.fm/acquired',
        null,
        'Acquired',
        'Podcasts',
        1,
        null,
        now,
        now,
      );
    testDb.db
      .prepare(
        `INSERT INTO feeds (id, url, redirected_from_url, title, category, enabled, poll_suspended_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'feed-paused',
        'https://feeds.example.com/hard-fork-new.xml',
        'https://feeds.simplecast.com/hard-fork',
        'Hard Fork',
        'Podcasts',
        0,
        '410 Gone',
        now,
        now,
      );

    const { searchApplePodcasts } =
      await import('#lib/server/sources/platforms.ts');
    vi.mocked(searchApplePodcasts).mockResolvedValue({
      ok: true,
      useProxy: false,
      autoEnabledProxy: false,
      results: [
        {
          title: 'Acquired',
          author: 'Ben Gilbert and David Rosenthal',
          genre: 'Business',
          artworkUrl: 'https://is1-ssl.mzstatic.com/image/acquired.jpg',
          feedUrl: 'https://feeds.transistor.fm/acquired',
        },
        {
          title: 'Hard Fork',
          author: 'The New York Times',
          genre: 'Technology',
          artworkUrl: 'https://is1-ssl.mzstatic.com/image/hard-fork.jpg',
          feedUrl: 'https://feeds.simplecast.com/hard-fork',
        },
        {
          title: '99% Invisible',
          author: 'Roman Mars',
          genre: 'Design',
          artworkUrl: 'https://is1-ssl.mzstatic.com/image/99pi.jpg',
          feedUrl: 'https://feeds.simplecast.com/BqbsxVfO',
        },
      ],
    });

    const response = await sendSearch({ query: '  Acquired  ' });
    expect(response.status).toBe(200);
    expect(searchApplePodcasts).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'Acquired',
        limit: 10,
        requestedUseProxy: false,
        canFallbackToProxy: true,
        effectiveProxyBaseUrl: 'https://proxy.example.workers.dev',
      }),
    );

    const payload = (await response.json()) as PodcastSearchResponse;
    expect(payload.query).toBe('Acquired');
    expect(payload.results).toEqual([
      {
        title: 'Acquired',
        author: 'Ben Gilbert and David Rosenthal',
        genre: 'Business',
        artworkUrl: 'https://is1-ssl.mzstatic.com/image/acquired.jpg',
        feedUrl: 'https://feeds.transistor.fm/acquired',
        alreadySubscribed: true,
        feedId: 'feed-active',
        enabled: true,
        pollSuspendedReason: null,
      },
      {
        title: 'Hard Fork',
        author: 'The New York Times',
        genre: 'Technology',
        artworkUrl: 'https://is1-ssl.mzstatic.com/image/hard-fork.jpg',
        feedUrl: 'https://feeds.simplecast.com/hard-fork',
        alreadySubscribed: true,
        feedId: 'feed-paused',
        enabled: false,
        pollSuspendedReason: '410 Gone',
      },
      {
        title: '99% Invisible',
        author: 'Roman Mars',
        genre: 'Design',
        artworkUrl: 'https://is1-ssl.mzstatic.com/image/99pi.jpg',
        feedUrl: 'https://feeds.simplecast.com/BqbsxVfO',
        alreadySubscribed: false,
      },
    ]);
  });

  it('returns HTTP 502 with upstream error details when Apple Podcasts search fails', async () => {
    const { searchApplePodcasts } =
      await import('#lib/server/sources/platforms.ts');
    vi.mocked(searchApplePodcasts).mockResolvedValue({
      ok: false,
      useProxy: false,
      httpStatus: 503,
      error: 'Apple Podcasts search failed with HTTP error 503',
    });

    const response = await sendSearch({ query: 'Acquired' });
    expect(response.status).toBe(502);
    const payload = (await response.json()) as {
      error?: string;
      httpStatus?: number;
    };
    expect(payload.error).toBe(
      'Apple Podcasts search failed with HTTP error 503',
    );
    expect(payload.httpStatus).toBe(503);
  });
});
