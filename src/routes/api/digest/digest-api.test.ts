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
import { GET } from './+server';

describe('digest API query, scoped snapshots, coalescing, and timeout handling', () => {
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
        "DELETE FROM app_settings WHERE key LIKE 'weekly_digest_cache%' OR key LIKE 'provider_cooldown_%' OR key IN ('calm_daily_briefing_history', 'ai_enabled')",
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
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-test-digest-key' }));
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

  it('serves scoped briefings and historical snapshots, and returns explicit 404/unavailable for unknown or expired signatures without provider calls', async () => {
    const aiSpy = vi.spyOn(runtimeModule, 'getConfiguredAiClient');
    const { load: loadDigestPage } = await import('../../digest/+page.server');
    const now = Date.now();
    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
      )
      .run(now);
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
      isHistorical?: boolean;
      signature?: string;
      allArticles?: Array<{ id: string }>;
      snapshotUnavailable?: boolean;
    };
    expect(Boolean(pageSnapshot.snapshotUnavailable)).toBe(false);
    expect(pageSnapshot.isHistorical).toBe(true);
    expect(pageSnapshot.signature).toBe(scopedBody.signature);
    expect(pageSnapshot.allArticles?.map((a) => a.id)).toEqual(['a-work']);

    // Enable AI and verify unknown or expired signatures return explicit 404/unavailable without calling AI
    testDb.db
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
      )
      .run(now + 5_000);
    aiSpy.mockClear();

    const unknownApiRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/api/digest?signature=unknown-sig-xyz'),
      request: new Request(
        'http://localhost/api/digest?signature=unknown-sig-xyz',
      ),
    } as unknown as Parameters<typeof GET>[0]);
    expect(unknownApiRes.status).toBe(404);
    await expect(unknownApiRes.json()).resolves.toMatchObject({
      code: 'SNAPSHOT_NOT_FOUND',
    });
    expect(aiSpy).not.toHaveBeenCalled();

    const unknownPageData = (await loadDigestPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/digest?signature=unknown-sig-xyz'),
    } as never)) as {
      headline?: string;
      snapshotUnavailable?: boolean;
      snapshotError?: string;
      requestedSignature?: string;
    };
    expect(unknownPageData.headline).toBeUndefined();
    expect(unknownPageData.snapshotUnavailable).toBe(true);
    expect(unknownPageData.requestedSignature).toBe('unknown-sig-xyz');
    expect(unknownPageData.snapshotError).toMatch(/no longer available/i);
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

  it('coalesces three concurrent refresh=1 API requests into one upstream LLM call and returns 499 on caller cancellation', async () => {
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

    let resolveUpstream!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveUpstream = resolve;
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
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    cAborted.abort();
    const abortedResponse = await pAborted;
    expect(abortedResponse.status).toBe(499);

    resolveUpstream(
      Response.json({
        model: 'gpt-4o-mini',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                headline: 'Single coalesced refresh call',
                summary: 'Shared by all three refresh callers.',
                takeaways: ['Zero wasted tokens.'],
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

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const res of [r1, r2, r3]) {
      expect(res.status).toBe(200);
      const payload = await res.json();
      expect(payload.aiGenerated).toBe(true);
      expect(payload.headline).toBe('Single coalesced refresh call');
    }
  });

  it('starts a separate flight with rotated credentials when API key rotates during an active request without setting cooldown from the superseded flight', async () => {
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

    const seenAuthHeaders: string[] = [];
    const resolvers: Array<(res: Response) => void> = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('authorization') ?? '');
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const url = new URL('http://localhost/api/digest?days=30&refresh=1');
    const firstReq = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(seenAuthHeaders[0]).toBe('Bearer sk-test-digest-key');

    // Rotate credentials via POST /api/ai/config within the exact same millisecond while firstReq is still in flight
    const { POST: postAiConfig } = await import('../ai/config/+server.ts');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const rotateRes = await postAiConfig({
        locals: { sessionId: 'user-session' },
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            config: { apiKey: 'sk-rotated-fresh-key' },
          }),
        }),
      } as unknown as Parameters<typeof postAiConfig>[0]);
      expect(rotateRes.status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }

    const secondReq = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(seenAuthHeaders[1]).toBe('Bearer sk-rotated-fresh-key');

    // Old flight fails with 429 rate-limit/auth error on old key -> must NOT poison cooldown or cache for rotated key
    resolvers[0]!(new Response('Rate limited on old key', { status: 429 }));
    resolvers[1]!(
      Response.json({
        model: 'gpt-4o-mini',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                headline: 'Synthesized with rotated key',
                summary: 'Fresh credentials succeeded.',
                takeaways: ['Key rotation isolated active flight.'],
                topSignal: [
                  {
                    articleId: 'api-story-1',
                    reason: 'Fresh key result.',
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

    const [firstRes, secondRes] = await Promise.all([firstReq, secondReq]);
    expect(firstRes.status).toBe(200);
    const firstBody = await firstRes.json();
    expect(firstBody.aiGenerated).toBe(false);

    expect(secondRes.status).toBe(200);
    const secondBody = await secondRes.json();
    expect(secondBody.aiGenerated).toBe(true);
    expect(secondBody.headline).toBe('Synthesized with rotated key');

    // Verify no cooldown row was written by the superseded flight and subsequent cached read serves the rotated AI result
    const cooldownRows = testDb.db
      .prepare(
        "SELECT key FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
      )
      .all();
    expect(cooldownRows).toEqual([]);

    const cachedRes = await GET({
      locals: { sessionId: 'user-session' },
      url: new URL('http://localhost/api/digest?days=30'),
      request: new Request('http://localhost/api/digest?days=30'),
    } as unknown as Parameters<typeof GET>[0]);
    const cachedBody = await cachedRes.json();
    expect(cachedBody.cacheHit).toBe(true);
    expect(cachedBody.aiGenerated).toBe(true);
    expect(cachedBody.headline).toBe('Synthesized with rotated key');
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
});
