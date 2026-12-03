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

describe('digest API query and timeout handling', () => {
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

  it('keeps the briefing endpoint authenticated', async () => {
    const response = await GET({
      locals: { sessionId: null },
      url: new URL('http://localhost/api/digest'),
    } as unknown as Parameters<typeof GET>[0]);
    expect(response.status).toBe(401);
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
              // Even if upstream fetch rejects with AbortError on timeout, server must detect !flightSignal.aborted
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

  it('parses category, feedId, and signature parameters, serves scoped snapshots, and returns 404 on unknown signatures without calling AI', async () => {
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
    expect(() =>
      parseDigestQuery(new URL('http://localhost/api/digest?category=Work%00')),
    ).toThrow(/category/i);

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
    expect(pageSnapshot.isHistorical).toBe(true);
    expect(pageSnapshot.signature).toBe(scopedBody.signature);
    expect(pageSnapshot.allArticles.map((a) => a.id)).toEqual(['a-work']);
    expect(aiSpy).not.toHaveBeenCalled();

    // Unknown signature returns HTTP 404 SNAPSHOT_NOT_FOUND on /api/digest (even with refresh=1) and signatureUnavailable on /digest SSR with zero AI calls
    const missingSigUrl = new URL(
      'http://localhost/api/digest?signature=unknown-expired-sig',
    );
    const missingRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: missingSigUrl,
      request: new Request(missingSigUrl),
    } as unknown as Parameters<typeof GET>[0]);
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toMatchObject({
      code: 'SNAPSHOT_NOT_FOUND',
    });
    const missingRefreshUrl = new URL(
      'http://localhost/api/digest?signature=unknown-expired-sig&refresh=1',
    );
    const missingRefreshRes = await GET({
      locals: { sessionId: 'sess-1' },
      url: missingRefreshUrl,
      request: new Request(missingRefreshUrl),
    } as unknown as Parameters<typeof GET>[0]);
    expect(missingRefreshRes.status).toBe(404);
    expect(aiSpy).not.toHaveBeenCalled();

    const missingPage = (await loadDigestPage({
      locals: { sessionId: 'sess-1' },
      url: new URL('http://localhost/digest?signature=unknown-expired-sig'),
    } as never)) as { signatureUnavailable?: boolean };
    expect(missingPage.signatureUnavailable).toBe(true);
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

  it('starts a separate upstream synthesis flight when API credentials rotate via POST /api/ai/config during an active GET /api/digest request', async () => {
    const now = Date.now();
    await seedDigestFixtures(now);
    const { POST: postAiConfig } = await import('../ai/config/+server');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const network = await import('#lib/server/network.ts');
    vi.spyOn(network, 'assertPublicNetworkUrl').mockImplementation(
      async (url) => new URL(url),
    );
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
    const resolversByAuth = new Map<string, (res: Response) => void>();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      seenAuthHeaders.push(auth);
      return new Promise<Response>((resolve) => {
        resolversByAuth.set(auth, resolve);
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const url = new URL('http://localhost/api/digest?days=30&refresh=1');
    const firstReq = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url),
    } as unknown as Parameters<typeof GET>[0]);
    const joinedPreRotationReq = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(seenAuthHeaders).toEqual(['Bearer sk-test-digest-key']);
    expect(getAiConfigRevision(testDb.db)).toBe(0);

    const rotateRes = await postAiConfig({
      locals: { sessionId: 'user-session' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: 'https://1.1.1.1/v1',
          config: { OPENAI_API_KEY: 'sk-rotated-api-key' },
        }),
      }),
    } as unknown as Parameters<typeof postAiConfig>[0]);
    expect(rotateRes.status).toBe(200);
    expect(getAiConfigRevision(testDb.db)).toBe(1);

    const secondReq = GET({
      locals: { sessionId: 'user-session' },
      url,
      request: new Request(url),
    } as unknown as Parameters<typeof GET>[0]);

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(seenAuthHeaders).toEqual([
      'Bearer sk-test-digest-key',
      'Bearer sk-rotated-api-key',
    ]);

    resolversByAuth.get('Bearer sk-test-digest-key')!(
      new Response(JSON.stringify({ error: 'revoked' }), { status: 401 }),
    );
    resolversByAuth.get('Bearer sk-rotated-api-key')!(
      Response.json({
        model: 'gpt-4o-mini',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                headline: 'Rotated API Key Synthesis',
                summary: 'Fresh flight completed with rotated key.',
                takeaways: ['Key rotation isolated active flight.'],
                topSignal: [
                  {
                    articleId: 'api-story-1',
                    reason: 'Primary monthly benchmark.',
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

    const [res1, resJoined, res2] = await Promise.all([
      firstReq,
      joinedPreRotationReq,
      secondReq,
    ]);
    expect(res1.status).toBe(200);
    expect(resJoined.status).toBe(200);
    expect(res2.status).toBe(200);
    const body1 = await res1.json();
    const bodyJoined = await resJoined.json();
    const body2 = await res2.json();
    expect(body1.aiGenerated).toBe(false);
    expect(bodyJoined.aiGenerated).toBe(false);
    expect(body2.aiGenerated).toBe(true);
    expect(body2.headline).toBe('Rotated API Key Synthesis');

    const cachedUrl = new URL('http://localhost/api/digest?days=30');
    const cachedRes = await GET({
      locals: { sessionId: 'user-session' },
      url: cachedUrl,
      request: new Request(cachedUrl),
    } as unknown as Parameters<typeof GET>[0]);
    expect(cachedRes.status).toBe(200);
    const cachedBody = await cachedRes.json();
    expect(cachedBody.cacheHit).toBe(true);
    expect(cachedBody.aiGenerated).toBe(true);
    expect(cachedBody.headline).toBe('Rotated API Key Synthesis');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
