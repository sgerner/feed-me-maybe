import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { parseDigestQuery } from '#lib/server/digest.ts';
import * as runtimeModule from '#lib/server/ai/runtime.ts';
import { GET } from './+server';

describe('digest API query', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-digest-api-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key IN ('calm_daily_briefing_history', 'ai_enabled', 'provider_cooldown_ai_process')",
      )
      .run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = originalAppSecret;
  });

  it('accepts configurable windows and explicit cache refresh', () => {
    const query = parseDigestQuery(
      new URL('http://localhost/api/digest?days=14&refresh=true'),
    );
    expect(query).toEqual({ windowDays: 14, forceRefresh: true });
  });

  it('defaults to a weekly cached briefing', () => {
    expect(parseDigestQuery(new URL('http://localhost/api/digest'))).toEqual({
      windowDays: 7,
      forceRefresh: false,
    });
  });

  it('rejects unsafe or ambiguous window sizes', () => {
    expect(() =>
      parseDigestQuery(new URL('http://localhost/api/digest?days=0')),
    ).toThrow(/integer from 1 to 30/);
    expect(() =>
      parseDigestQuery(new URL('http://localhost/api/digest?days=31')),
    ).toThrow(/integer from 1 to 30/);
    expect(() =>
      parseDigestQuery(new URL('http://localhost/api/digest?days=7.5')),
    ).toThrow(/integer from 1 to 30/);
  });

  it('keeps the briefing endpoint authenticated', async () => {
    const response = await GET({
      locals: { sessionId: null },
      url: new URL('http://localhost/api/digest'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(response.status).toBe(401);
  });

  it('parses category, feedId, and signature parameters and rejects invalid combinations', () => {
    expect(
      parseDigestQuery(
        new URL('http://localhost/api/digest?days=3&category=Work'),
      ),
    ).toEqual({
      windowDays: 3,
      forceRefresh: false,
      category: 'Work',
    });

    expect(
      parseDigestQuery(
        new URL('http://localhost/api/digest?feedId=feed-work-1'),
      ),
    ).toEqual({
      windowDays: 7,
      forceRefresh: false,
      feedId: 'feed-work-1',
    });

    expect(
      parseDigestQuery(
        new URL('http://localhost/api/digest?signature=abc123def456'),
      ),
    ).toEqual({
      windowDays: 7,
      forceRefresh: false,
      signature: 'abc123def456',
    });

    expect(() =>
      parseDigestQuery(
        new URL('http://localhost/api/digest?category=Work&feedId=feed-1'),
      ),
    ).toThrow(/either category or feedId/i);

    expect(
      parseDigestQuery(new URL('http://localhost/api/digest?category=   ')),
    ).toEqual({
      windowDays: 7,
      forceRefresh: false,
    });

    expect(() =>
      parseDigestQuery(new URL('http://localhost/api/digest?category=Work%00')),
    ).toThrow(/category/i);
  });

  it('serves scoped briefings and historical snapshots through GET /api/digest and /digest +page.server.ts', async () => {
    const { load: loadDigestPage } = await import('../../digest/+page.server');
    const now = Date.now();
    testDb.db
      .prepare(
        'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?), (?, ?, ?, ?, 1, ?, ?)',
      )
      .run(
        'f-news',
        'https://news.example.com/rss',
        'News Wire',
        'News',
        now,
        now,
        'f-work',
        'https://work.example.com/rss',
        'Work Notes',
        'Work',
        now,
        now,
      );
    testDb.db
      .prepare(
        `INSERT INTO articles
           (id, feed_id, url, title, summary, published_at, fetched_at,
            heuristic_score, combined_score, categories, created_at, updated_at)
         VALUES
           ('a-news', 'f-news', 'https://news.example.com/1', 'News Story', 'Summary', ?, ?, 90, 90, '["news"]', ?, ?),
           ('a-work', 'f-work', 'https://work.example.com/1', 'Work Story', 'Summary', ?, ?, 60, 60, '["work"]', ?, ?)`,
      )
      .run(now - 1000, now - 1000, now, now, now - 2000, now - 2000, now, now);

    const scopedRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/digest?category=Work'),
      request: new Request('http://localhost/api/digest?category=Work'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(scopedRes.status).toBe(200);
    const scopedBody = (await scopedRes.json()) as {
      category: string | null;
      totalArticles: number;
      signature: string;
      allArticles: Array<{ id: string }>;
    };
    expect(scopedBody.category).toBe('Work');
    expect(scopedBody.totalArticles).toBe(1);
    expect(scopedBody.allArticles.map((a) => a.id)).toEqual(['a-work']);

    const pageSnapshot = (await loadDigestPage({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        `http://localhost/digest?category=Work&signature=${encodeURIComponent(scopedBody.signature)}`,
      ),
    } as never)) as {
      isHistorical: boolean;
      signature: string;
      allArticles: Array<{ id: string }>;
    };
    expect(pageSnapshot.isHistorical).toBe(true);
    expect(pageSnapshot.signature).toBe(scopedBody.signature);
    expect(pageSnapshot.allArticles.map((a) => a.id)).toEqual(['a-work']);

    const invalidRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/digest?category=Work&feedId=f-work'),
      request: new Request(
        'http://localhost/api/digest?category=Work&feedId=f-work',
      ),
    } as unknown as Parameters<typeof GET>[0]);
    expect(invalidRes.status).toBe(400);
  });

  it('returns HTTP 200 with deterministic fallback during cold-cache catalog failure or AI client creation error', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ OPENAI_API_KEY: 'sk-test-digest' }));

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'digest-api-cfg',
      'openai',
      'gpt-4o-mini',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('digest-feed', 'https://example.com/rss', 'Example Feed', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at,
          heuristic_score, combined_score, categories, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 85, 85, '["tech"]', ?, ?)`,
    ).run(
      'digest-art-1',
      'digest-feed',
      'https://example.com/story-1',
      'Resilient Briefing Story',
      'Deterministic summary keeps reading available during catalog outages.',
      now - 1_000,
      now - 1_000,
      now,
      now,
    );

    // 1. Cold-cache models.dev network failure
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('models.dev unreachable')),
    );

    const coldCacheRes = await GET({
      locals: { sessionId: 'test-session' },
      url: new URL('http://localhost/api/digest?refresh=true'),
      request: new Request('http://localhost/api/digest?refresh=true'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(coldCacheRes.status).toBe(200);
    const coldCacheBody = await coldCacheRes.json();
    expect(coldCacheBody.aiEnabled).toBe(true);
    expect(coldCacheBody.aiGenerated).toBe(false);
    expect(coldCacheBody.headline).toBe('A calm look at your reading');
    expect(coldCacheBody.topStories[0]?.article.id).toBe('digest-art-1');

    // 2. Unexpected exception thrown while creating AI client
    vi.spyOn(runtimeModule, 'getConfiguredAiClient').mockRejectedValueOnce(
      new Error('Unexpected runtime failure'),
    );

    const clientThrowRes = await GET({
      locals: { sessionId: 'test-session' },
      url: new URL('http://localhost/api/digest?refresh=true'),
      request: new Request('http://localhost/api/digest?refresh=true'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(clientThrowRes.status).toBe(200);
    const clientThrowBody = await clientThrowRes.json();
    expect(clientThrowBody.aiGenerated).toBe(false);
    expect(clientThrowBody.headline).toBe('A calm look at your reading');
  });
});
