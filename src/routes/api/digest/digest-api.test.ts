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
import { createBriefingRequestSignal } from '#lib/client/digest.ts';
import { parseDigestQuery } from '#lib/server/digest.ts';
import * as runtimeModule from '#lib/server/ai/runtime.ts';
import { GET, HEAD } from './+server';

describe('digest API query, snapshots, and timeout handling', () => {
  let testDb: TestDbHandle;
  let originalSecret: string | undefined;

  beforeAll(() => {
    originalSecret = process.env.APP_SECRET;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-digest-api-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key LIKE 'provider_cooldown_%' OR key IN ('calm_daily_briefing_history', 'ai_enabled', 'ai_config_revision')",
      )
      .run();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = originalSecret;
  });

  async function seedDigestFixtures(now: number) {
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const creds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'sk-test-digest-key-1' }),
    );
    testDb.db
      .prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .run(
        'api-digest-cfg',
        'openai',
        'gpt-4o-mini',
        'https://1.1.1.1/v1',
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
    testDb.db
      .prepare(
        'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      )
      .run(
        'api-feed-1',
        'https://example.com/api-feed.xml',
        'API Feed',
        now,
        now,
      );
    testDb.db
      .prepare(
        'INSERT INTO articles (id, feed_id, url, title, summary, published_at, fetched_at, heuristic_score, combined_score, categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 88, 88, ?, ?, ?)',
      )
      .run(
        'api-story-1',
        'api-feed-1',
        'https://example.com/api-story-1',
        'Thirty day synthesis benchmark',
        'Detailed findings across the past month.',
        now - 10 * 24 * 60 * 60 * 1000,
        now - 10 * 24 * 60 * 60 * 1000,
        '["research"]',
        now,
        now,
      );
  }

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

  it('keeps the briefing endpoint authenticated', async () => {
    const response = await GET({
      locals: { sessionId: null },
      url: new URL('http://localhost/api/digest'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(response.status).toBe(401);
  });

  it('serves scoped briefings, historical snapshots, and explicit 404/snapshotUnavailable for unknown signatures without calling AI', async () => {
    const { load: loadDigestPage } = await import('../../digest/+page.server');
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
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

    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      )
      .run(now);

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

    // Turn AI back on before opening snapshots / unknown signatures to prove 0 AI calls
    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      )
      .run(now + 100);
    aiSpy.mockClear();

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
    expect(aiSpy).not.toHaveBeenCalled();
    expect(pageSnapshot.isHistorical).toBe(true);
    expect(pageSnapshot.signature).toBe(scopedBody.signature);
    expect(pageSnapshot.allArticles.map((a) => a.id)).toEqual(['a-work']);

    // Unknown or expired signature returns explicit 404 SNAPSHOT_UNAVAILABLE on API and snapshotUnavailable on SSR with 0 AI calls
    const missingApiRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/api/digest?category=Work&signature=expired-snap-999',
      ),
      request: new Request(
        'http://localhost/api/digest?category=Work&signature=expired-snap-999',
      ),
    } as unknown as Parameters<typeof GET>[0]);
    expect(missingApiRes.status).toBe(404);
    expect(await missingApiRes.json()).toMatchObject({
      code: 'SNAPSHOT_UNAVAILABLE',
    });
    expect(aiSpy).not.toHaveBeenCalled();

    const missingPageData = (await loadDigestPage({
      locals: { sessionId: 'sess-1' },
      url: new URL(
        'http://localhost/digest?category=Work&signature=expired-snap-999',
      ),
    } as never)) as {
      snapshotUnavailable?: boolean;
      requestedSignature?: string;
    };
    expect(missingPageData).toMatchObject({
      snapshotUnavailable: true,
      requestedSignature: 'expired-snap-999',
      category: 'Work',
    });
    expect(aiSpy).not.toHaveBeenCalled();

    const invalidRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/digest?category=Work&feedId=f-work'),
      request: new Request(
        'http://localhost/api/digest?category=Work&feedId=f-work',
      ),
    } as unknown as Parameters<typeof GET>[0]);
    expect(invalidRes.status).toBe(400);
  });

  it('completes a simulated 22-second LLM synthesis with HTTP 200 and renders the AI briefing', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    await seedDigestFixtures(now);

    const modelsDev = await import('#lib/server/ai/models-dev.ts');
    vi.spyOn(modelsDev, 'getProvider').mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: 128_000,
          inputPrice: 0.15,
          outputPrice: 0.6,
          temperature: true,
        },
      ],
    });

    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(
              Response.json({
                model: 'gpt-4o-mini',
                choices: [
                  {
                    finish_reason: 'stop',
                    message: {
                      content: JSON.stringify({
                        headline: 'Slow 30-day AI briefing',
                        summary: 'Completed cleanly at 22 seconds.',
                        takeaways: ['Patience paid off.'],
                        topSignal: [
                          {
                            articleId: 'api-story-1',
                            reason: 'Key monthly benchmark.',
                            status: 'new',
                          },
                        ],
                        worthYourTime: [],
                        whatChanged: [],
                        uncertainty: [],
                        themes: [],
                      }),
                    },
                  },
                ],
              }),
            );
          }, 22_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(
                init.signal?.reason instanceof Error
                  ? init.signal.reason
                  : new DOMException('Aborted', 'AbortError'),
              );
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const pageController = new AbortController();
    const { signal: clientSignal, cleanup } = createBriefingRequestSignal(
      pageController.signal,
    );
    const url = new URL('http://localhost/api/digest?days=30');
    const responsePromise = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url, { signal: clientSignal }),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.advanceTimersByTimeAsync(22_000);
    const response = await responsePromise;
    cleanup();

    expect(clientSignal.aborted).toBe(false);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.aiEnabled).toBe(true);
    expect(body.aiGenerated).toBe(true);
    expect(body.windowDays).toBe(30);
    expect(body.headline).toBe('Slow 30-day AI briefing');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns HTTP 200 with deterministic fallback briefing on a simulated 31-second upstream hang', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    await seedDigestFixtures(now);

    const modelsDev = await import('#lib/server/ai/models-dev.ts');
    vi.spyOn(modelsDev, 'getProvider').mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: 128_000,
          inputPrice: 0.15,
          outputPrice: 0.6,
          temperature: true,
        },
      ],
    });

    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(Response.json({ choices: [] }));
          }, 31_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const pageController = new AbortController();
    const { signal: clientSignal, cleanup } = createBriefingRequestSignal(
      pageController.signal,
    );
    const url = new URL('http://localhost/api/digest?days=30&refresh=1');
    const responsePromise = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url, { signal: clientSignal }),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.advanceTimersByTimeAsync(31_000);
    const response = await responsePromise;
    cleanup();

    expect(clientSignal.aborted).toBe(false);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.aiEnabled).toBe(true);
    expect(body.aiGenerated).toBe(false);
    expect(body.windowDays).toBe(30);
    expect(body.headline).toBe('A calm look at your reading');
    expect(body.allArticles).toHaveLength(1);
  });

  it('coalesces three concurrent refresh=1 API requests into one upstream LLM call, returns 499 on caller cancellation, and starts a new flight if the API key is rotated mid-flight', async () => {
    const now = Date.now();
    await seedDigestFixtures(now);

    const modelsDev = await import('#lib/server/ai/models-dev.ts');
    const networkModule = await import('#lib/server/network.ts');
    const { POST: postAiConfig } = await import('../../api/ai/config/+server');
    vi.spyOn(networkModule, 'assertPublicNetworkUrl').mockImplementation(
      async (input: string | URL) => new URL(input),
    );
    vi.spyOn(modelsDev, 'getProvider').mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://1.1.1.1/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [
        {
          id: 'gpt-4o-mini',
          name: 'GPT-4o mini',
          contextWindow: 128_000,
          inputPrice: 0.15,
          outputPrice: 0.6,
          temperature: true,
        },
      ],
    });

    const upstreamCalls: Array<{
      authHeader: string | null;
      resolve: (res: Response) => void;
    }> = [];
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          const headers = new Headers(init?.headers);
          upstreamCalls.push({
            authHeader: headers.get('Authorization'),
            resolve,
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const url = new URL('http://localhost/api/digest?days=30&refresh=1');
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();
    const cAborted = new AbortController();

    const p1 = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url, { signal: c1.signal }),
    } as unknown as Parameters<typeof GET>[0]);
    const p2 = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url, { signal: c2.signal }),
    } as unknown as Parameters<typeof GET>[0]);
    const p3 = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url, { signal: c3.signal }),
    } as unknown as Parameters<typeof GET>[0]);
    const pAborted = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url, { signal: cAborted.signal }),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.waitFor(() => {
      expect(upstreamCalls).toHaveLength(1);
    });
    expect(upstreamCalls[0]?.authHeader).toBe('Bearer sk-test-digest-key-1');

    cAborted.abort();
    const abortedResponse = await pAborted;
    expect(abortedResponse.status).toBe(499);

    // Rotate API key WHILE the first flight is still pending -> starts a second flight with the new credential!
    const rotateRes = await postAiConfig({
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: 'https://1.1.1.1/v1',
          config: { OPENAI_API_KEY: 'sk-test-digest-key-2-rotated' },
        }),
      }),
      locals: { sessionId: 'user-session' },
    } as never);
    expect(rotateRes.status).toBe(200);

    const pRotated = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.waitFor(() => {
      expect(upstreamCalls).toHaveLength(2);
    });
    expect(upstreamCalls[1]?.authHeader).toBe(
      'Bearer sk-test-digest-key-2-rotated',
    );

    // Simulate older credential failing with 401 while rotated credential succeeds!
    upstreamCalls[0]!.resolve(
      new Response(JSON.stringify({ error: 'Old key revoked' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    upstreamCalls[1]!.resolve(
      Response.json({
        model: 'gpt-4o-mini',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                headline: 'Synthesized with rotated key',
                summary: 'Fresh flight used the newly saved credential.',
                takeaways: ['Rotated credential succeeded.'],
                topSignal: [
                  {
                    articleId: 'api-story-1',
                    reason: 'Top monthly signal.',
                    status: 'new',
                  },
                ],
                worthYourTime: [],
                whatChanged: [],
                uncertainty: [],
                themes: [],
              }),
            },
          },
        ],
      }),
    );

    const [r1, r2, r3, rRotated] = await Promise.all([p1, p2, p3, pRotated]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const res of [r1, r2, r3]) {
      expect(res.status).toBe(200);
      const payload = await res.json();
      expect(payload.aiGenerated).toBe(false);
    }
    expect(rRotated.status).toBe(200);
    const rotatedPayload = await rRotated.json();
    expect(rotatedPayload.aiGenerated).toBe(true);
    expect(rotatedPayload.headline).toBe('Synthesized with rotated key');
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

  it('omits embedded URL credentials and query parameters from outbound Source prompt lines while preserving reader article links', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(
      JSON.stringify({
        OPENAI_API_KEY: ['test', 'digest', 'url', 'key'].join('-'),
      }),
    );
    const urlCreds = ['member', 'privatePass77'].join(':');
    const rawFeedUrl = `https://${urlCreds}@private.example.com/feed.xml?auth=feed_tok_99`;
    const rawArticleUrl = `https://${urlCreds}@private.example.com/articles/deep-dive?access_token=art_tok_88&sig=hmac_77#section-2`;

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'digest-priv-cfg',
      'openai',
      'gpt-4o-mini',
      creds.encrypted,
      creds.nonce,
      'https://1.1.1.1/v1',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('priv-feed', rawFeedUrl, 'Private Member Dispatch', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, published_at, fetched_at,
          heuristic_score, combined_score, categories, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 91, 91, '["research"]', ?, ?)`,
    ).run(
      'priv-art-1',
      'priv-feed',
      rawArticleUrl,
      'Quarterly Private Architecture Review',
      'Detailed benchmark notes from the subscriber edition.',
      now - 2_000,
      now - 2_000,
      now,
      now,
    );

    const capturedPrompts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        if (target.includes('models.dev')) {
          return Response.json({
            openai: {
              name: 'OpenAI',
              npm: '@ai-sdk/openai',
              api: 'https://api.openai.com/v1',
              env: ['OPENAI_API_KEY'],
              models: {
                'gpt-4o-mini': {
                  name: 'GPT-4o mini',
                  limit: { context: 128_000 },
                  modalities: { input: ['text'], output: ['text'] },
                },
              },
            },
          });
        }
        const parsedBody = JSON.parse(String(init?.body ?? '{}'));
        const userMsg = parsedBody.messages?.find(
          (m: { role: string }) => m.role === 'user',
        );
        capturedPrompts.push(String(userMsg?.content ?? ''));
        return Response.json({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  headline: 'Private Architecture Briefing',
                  summary: 'A calm review of subscriber benchmarks.',
                  takeaways: ['Benchmark notes reviewed cleanly.'],
                  topSignal: [
                    {
                      articleId: 'priv-art-1',
                      reason: 'Covers quarterly benchmark results.',
                      status: 'new',
                    },
                  ],
                  worthYourTime: [],
                  whatChanged: [],
                  uncertainty: [],
                  themes: [],
                }),
              },
            },
          ],
        });
      }),
    );

    const res = await GET({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?refresh=1'),
      request: new Request('http://localhost/api/digest?refresh=1'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain(
      'Source: https://private.example.com/articles/deep-dive',
    );
    for (const secret of [
      'member',
      'privatePass77',
      'feed_tok_99',
      'art_tok_88',
      'hmac_77',
      '#section-2',
    ]) {
      expect(capturedPrompts[0]).not.toContain(secret);
    }

    expect(body.aiGenerated).toBe(true);
    expect(body.briefing.topSignal[0]?.article.id).toBe('priv-art-1');
    expect(body.briefing.topSignal[0]?.article.url).toBe(rawArticleUrl);
    expect(body.allArticles[0]?.url).toBe(rawArticleUrl);
    const storedUrl = db
      .prepare('SELECT url FROM articles WHERE id = ?')
      .pluck()
      .get('priv-art-1');
    expect(storedUrl).toBe(rawArticleUrl);
  });

  it('keeps HEAD /api/digest read-only with zero LLM or SQLite writes while preserving 401, 400, 404, and 200 statuses', async () => {
    const now = Date.now();
    await seedDigestFixtures(now);

    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const countDigestSettings = () =>
      (
        testDb.db
          .prepare(
            "SELECT COUNT(*) AS count FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key = 'calm_daily_briefing_history'",
          )
          .get() as { count: number }
      ).count;

    const unauthorizedRes = await HEAD({
      locals: { sessionId: null },
      url: new URL('http://localhost/api/digest'),
      request: new Request('http://localhost/api/digest', { method: 'HEAD' }),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(unauthorizedRes.status).toBe(401);
    expect(unauthorizedRes.headers.get('Content-Type')).toBe(
      'application/json',
    );
    expect(await unauthorizedRes.text()).toBe('');

    const invalidDaysRes = await HEAD({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?days=0'),
      request: new Request('http://localhost/api/digest?days=0', {
        method: 'HEAD',
      }),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(invalidDaysRes.status).toBe(400);
    expect(invalidDaysRes.headers.get('Content-Type')).toBe('application/json');
    expect(await invalidDaysRes.text()).toBe('');

    const conflictingScopeRes = await HEAD({
      locals: { sessionId: 'user-session' },
      url: new URL(
        'http://localhost/api/digest?category=Work&feedId=api-feed-1',
      ),
      request: new Request(
        'http://localhost/api/digest?category=Work&feedId=api-feed-1',
        { method: 'HEAD' },
      ),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(conflictingScopeRes.status).toBe(400);
    expect(await conflictingScopeRes.text()).toBe('');

    const missingSignatureRes = await HEAD({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?signature=unknown-snap-123'),
      request: new Request(
        'http://localhost/api/digest?signature=unknown-snap-123',
        { method: 'HEAD' },
      ),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(missingSignatureRes.status).toBe(404);
    expect(missingSignatureRes.headers.get('Content-Type')).toBe(
      'application/json',
    );
    expect(await missingSignatureRes.text()).toBe('');

    const headDefaultRes = await HEAD({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?days=30'),
      request: new Request('http://localhost/api/digest?days=30', {
        method: 'HEAD',
      }),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(headDefaultRes.status).toBe(200);
    expect(headDefaultRes.headers.get('Content-Type')).toBe('application/json');
    expect(await headDefaultRes.text()).toBe('');

    const headRefreshRes = await HEAD({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?days=30&refresh=1'),
      request: new Request('http://localhost/api/digest?days=30&refresh=1', {
        method: 'HEAD',
      }),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(headRefreshRes.status).toBe(200);
    expect(headRefreshRes.headers.get('Content-Type')).toBe('application/json');
    expect(await headRefreshRes.text()).toBe('');

    expect(aiSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(countDigestSettings()).toBe(0);

    // Create a persisted snapshot via deterministic GET, then verify HEAD ?signature=<existing> returns 200 without calling AI
    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      )
      .run(now);
    const createdRes = await GET({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?days=30'),
      request: new Request('http://localhost/api/digest?days=30'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(createdRes.status).toBe(200);
    const createdBody = (await createdRes.json()) as { signature: string };
    expect(createdBody.signature).toBeTruthy();

    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      )
      .run(now + 100);
    aiSpy.mockClear();
    fetchMock.mockClear();

    const existingSignatureRes = await HEAD({
      locals: { sessionId: 'user-session' },
      url: new URL(
        `http://localhost/api/digest?signature=${encodeURIComponent(createdBody.signature)}`,
      ),
      request: new Request(
        `http://localhost/api/digest?signature=${encodeURIComponent(createdBody.signature)}`,
        { method: 'HEAD' },
      ),
    } as unknown as Parameters<typeof HEAD>[0]);
    expect(existingSignatureRes.status).toBe(200);
    expect(existingSignatureRes.headers.get('Content-Type')).toBe(
      'application/json',
    );
    expect(await existingSignatureRes.text()).toBe('');
    expect(aiSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
