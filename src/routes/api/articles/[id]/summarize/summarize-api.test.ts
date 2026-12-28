import dns from 'node:dns/promises';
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

const { broadcastMock } = vi.hoisted(() => ({
  broadcastMock: vi.fn(),
}));

vi.mock('#lib/server/realtime.ts', () => ({
  broadcast: broadcastMock,
}));

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: vi.fn(async (id: string) => {
    if (id === 'openai') {
      return {
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        requiredEnvVars: ['OPENAI_API_KEY'],
        models: [{ id: 'gpt-4o-mini', temperature: true }],
      };
    }
    return undefined;
  }),
}));

describe('POST /api/articles/[id]/summarize', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-summarize-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { getDb } = await import('#lib/server/db/index.ts');
    getDb()
      .prepare("DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'")
      .run();
    broadcastMock.mockReset();
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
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

  async function seedProviderAndArticle(options?: {
    aiEnabled?: 'true' | 'false';
    withProvider?: boolean;
    content?: string;
    summary?: string;
  }) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-1', 'https://example.com/rss', 'Example Feed', 1, ?, ?)`,
    ).run(now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-1', 'feed-1', 'https://example.com/post-1', 'Structured Concurrency in Go', ?, ?, ?, ?, ?, ?)`,
    ).run(
      options?.summary ?? 'Short feed summary.',
      options?.content ??
        '<p>Structured concurrency binds background worker lifetimes to explicit parent contexts.</p>',
      now - 60_000,
      now,
      now,
      now,
    );

    if (options?.aiEnabled !== undefined) {
      db.prepare(
        `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
         VALUES ('ai_enabled', ?, ?)`,
      ).run(options.aiEnabled, now);
    }

    if (options?.withProvider !== false) {
      const creds = encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-live-secret-999999999999' }),
      );
      db.prepare(
        `INSERT INTO provider_configs
           (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-1', 'openai', 'gpt-4o-mini', ?, ?, 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
      ).run(creds.encrypted, creds.nonce, now, now);
    }

    return db;
  }

  function mockAnalysisResponse(summaryText: string, delayMs = 0) {
    const fetchMock = vi.fn(async () => {
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: summaryText,
                topics: ['Go', 'Concurrency'],
                entities: ['Go 1.26'],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.95,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Relevant systems engineering article.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('rejects unauthenticated, invalid-body, missing-article, textless, and unconfigured requests', async () => {
    const { POST } = await import('./+server');

    const unauth = await POST({
      locals: {},
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(unauth.status).toBe(401);

    const badBody = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: 'yes' }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(badBody.status).toBe(400);

    const missing = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'missing-art' },
      request: new Request(
        'http://localhost/api/articles/missing-art/summarize',
        { method: 'POST' },
      ),
      url: new URL('http://localhost/api/articles/missing-art/summarize'),
    } as never);
    expect(missing.status).toBe(404);

    await seedProviderAndArticle({
      withProvider: false,
      content: '',
      summary: '',
    });

    const textless = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(textless.status).toBe(422);

    const { getDb } = await import('#lib/server/db/index.ts');
    getDb()
      .prepare("UPDATE articles SET content = '<p>Readable body text.</p>'")
      .run();

    const unconfigured = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(unconfigured.status).toBe(409);
  });

  it('returns 200 with ai_summary when ai_enabled is false, broadcasts article_updated with aiSummary, and coalesces concurrent requests', async () => {
    await seedProviderAndArticle({ aiEnabled: 'false' });
    const fetchMock = mockAnalysisResponse(
      'Go 1.26 structured concurrency binds worker lifetimes to explicit parent contexts.',
      40,
    );
    const { POST } = await import('./+server');

    const callOnce = () =>
      POST({
        locals: { sessionId: 'sess-1' },
        params: { id: 'art-1' },
        request: new Request('http://localhost/api/articles/art-1/summarize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        url: new URL('http://localhost/api/articles/art-1/summarize'),
      } as never);

    const [res1, res2] = await Promise.all([callOnce(), callOnce()]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body1 = (await res1.json()) as { ai_summary: string };
    const body2 = (await res2.json()) as { ai_summary: string };
    expect(body1.ai_summary).toBe(
      'Go 1.26 structured concurrency binds worker lifetimes to explicit parent contexts.',
    );
    expect(body2.ai_summary).toBe(body1.ai_summary);

    expect(broadcastMock).toHaveBeenCalledWith('article_updated', {
      articleId: 'art-1',
      feedId: 'feed-1',
      status: 'unchanged',
      upgraded: false,
      aiSummary:
        'Go 1.26 structured concurrency binds worker lifetimes to explicit parent contexts.',
    });
  });

  it('supports force regeneration, preserves existing ready summary on mid-flight failure, redacts secrets, and enforces provider cooldowns', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'false' });
    mockAnalysisResponse('Initial ready summary.');
    const { POST } = await import('./+server');

    const first = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { ai_summary: string }).ai_summary).toBe(
      'Initial ready summary.',
    );

    const beforeForce = db
      .prepare(
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as {
      summary: string;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(beforeForce.analysis_status).toBe('ready');
    expect(beforeForce.processed_at).not.toBeNull();

    // Force regeneration with a fresh provider response updates the summary
    const regenFetch = mockAnalysisResponse('Fresh regenerated summary.');
    const regen = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(regen.status).toBe(200);
    expect(regenFetch).toHaveBeenCalledTimes(1);
    expect(((await regen.json()) as { ai_summary: string }).ai_summary).toBe(
      'Fresh regenerated summary.',
    );

    const readyBeforeFailure = db
      .prepare(
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as {
      summary: string;
      analysis_status: string;
      processed_at: number | null;
    };

    // Mid-flight forced regeneration failure with leaked secret + 429 cooldown
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          'Rate limit exceeded for Bearer sk-live-secret-999999999999',
          {
            status: 429,
            headers: { 'Retry-After': '120' },
          },
        );
      }),
    );

    const failedForce = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(failedForce.status).toBe(429);
    const failedBody = (await failedForce.json()) as {
      error: string;
      retryAt?: number;
      retryable?: boolean;
    };
    expect(failedBody.error).not.toContain('sk-live-secret-999999999999');
    expect(failedBody.retryable).toBe(true);
    expect(failedBody.retryAt).toBeGreaterThan(Date.now());

    // Existing ready summary and processed_at remain intact!
    const afterFailure = db
      .prepare(
        'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as {
      summary: string;
      analysis_status: string;
      processed_at: number | null;
    };
    expect(afterFailure).toEqual(readyBeforeFailure);

    // Subsequent call during active cooldown returns 429 without calling fetch
    const cooldownFetch = vi.fn();
    vi.stubGlobal('fetch', cooldownFetch);
    const duringCooldown = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(duringCooldown.status).toBe(429);
    expect(cooldownFetch).not.toHaveBeenCalled();
  });

  it('coalesces a manual force: false request with a background ai_process worker so fetch runs once and both observe the committed summary', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'true' });
    const { enqueueAiProcess, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    let markFetchEntered!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      markFetchEntered = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchMock = vi.fn(async () => {
      markFetchEntered();
      await fetchGate;
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: 'Shared summary from coordinated flight.',
                topics: ['Go'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.9,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Coordinated flight test.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = enqueueAiProcess('art-1', {
      feedId: 'feed-1',
      interactive: true,
      now: Date.now(),
    })!;
    expect(job).not.toBeNull();

    const workerPromise = runDueJobs({
      now: Date.now() + 100,
      maxJobs: 1,
      types: ['ai_process'],
    });

    await fetchEntered;

    const manualPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    // Give the manual request a microtask turn to attach to the active flight
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseFetch();

    const [workerResult, manualRes] = await Promise.all([
      workerPromise,
      manualPromise,
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(workerResult.completed).toBe(1);
    expect(getJob(job.id)?.status).toBe('completed');
    expect(manualRes.status).toBe(200);
    expect(
      ((await manualRes.json()) as { ai_summary: string }).ai_summary,
    ).toBe('Shared summary from coordinated flight.');

    const meta = db
      .prepare(
        'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as { summary: string; analysis_status: string };
    expect(meta).toEqual({
      summary: 'Shared summary from coordinated flight.',
      analysis_status: 'ready',
    });
  });

  it('commits a coalesced worker flight summary and returns HTTP 200 when the feed is paused mid-flight while a manual waiter is attached', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'true' });
    const { enqueueAiProcess, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    let markFetchEntered!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      markFetchEntered = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchMock = vi.fn(async () => {
      markFetchEntered();
      await fetchGate;
      return Response.json({
        model: 'gpt-4o-mini',
        usage: {
          prompt_tokens: 400,
          completion_tokens: 115,
          total_tokens: 515,
        },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: 'Committed summary despite mid-flight feed pause.',
                topics: ['Go'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.9,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Mid-flight feed pause regression test.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = enqueueAiProcess('art-1', {
      feedId: 'feed-1',
      interactive: true,
      now: Date.now(),
    })!;
    expect(job).not.toBeNull();

    const workerPromise = runDueJobs({
      now: Date.now() + 100,
      maxJobs: 1,
      types: ['ai_process'],
    });

    await fetchEntered;

    const manualPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await new Promise((resolve) => setTimeout(resolve, 10));
    db.prepare('UPDATE feeds SET enabled = 0, updated_at = ? WHERE id = ?').run(
      Date.now(),
      'feed-1',
    );
    releaseFetch();

    const [workerResult, manualRes] = await Promise.all([
      workerPromise,
      manualPromise,
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(workerResult.completed).toBe(1);
    expect(getJob(job.id)?.status).toBe('completed');
    expect(manualRes.status).toBe(200);
    expect(
      ((await manualRes.json()) as { ai_summary: string }).ai_summary,
    ).toBe('Committed summary despite mid-flight feed pause.');

    const meta = db
      .prepare(
        'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as { summary: string; analysis_status: string } | undefined;
    expect(meta).toEqual({
      summary: 'Committed summary despite mid-flight feed pause.',
      analysis_status: 'ready',
    });
  });

  it('commits a coalesced worker flight summary and returns HTTP 200 when the article is rejected mid-flight while a manual waiter is attached', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'true' });
    const { enqueueAiProcess, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    let markFetchEntered!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      markFetchEntered = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchMock = vi.fn(async () => {
      markFetchEntered();
      await fetchGate;
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary:
                  'Committed summary despite mid-flight article rejection.',
                topics: ['Go'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.9,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Mid-flight article rejection regression test.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = enqueueAiProcess('art-1', {
      feedId: 'feed-1',
      interactive: true,
      now: Date.now(),
    })!;
    expect(job).not.toBeNull();

    const workerPromise = runDueJobs({
      now: Date.now() + 100,
      maxJobs: 1,
      types: ['ai_process'],
    });

    await fetchEntered;

    const manualPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await new Promise((resolve) => setTimeout(resolve, 10));
    db.prepare(
      'UPDATE articles SET rejected = 1, updated_at = ? WHERE id = ?',
    ).run(Date.now(), 'art-1');
    releaseFetch();

    const [workerResult, manualRes] = await Promise.all([
      workerPromise,
      manualPromise,
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(workerResult.completed).toBe(1);
    expect(getJob(job.id)?.status).toBe('completed');
    expect(manualRes.status).toBe(200);
    expect(
      ((await manualRes.json()) as { ai_summary: string }).ai_summary,
    ).toBe('Committed summary despite mid-flight article rejection.');

    const meta = db
      .prepare(
        'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as { summary: string; analysis_status: string } | undefined;
    expect(meta).toEqual({
      summary: 'Committed summary despite mid-flight article rejection.',
      analysis_status: 'ready',
    });
  });

  it('re-enables background eligibility checks when a coalesced manual waiter aborts before commit', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'true' });
    const { enqueueAiProcess, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    let markFetchEntered!: () => void;
    const fetchEntered = new Promise<void>((resolve) => {
      markFetchEntered = resolve;
    });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const fetchMock = vi.fn(async () => {
      markFetchEntered();
      await fetchGate;
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary:
                  'Discarded summary after manual waiter aborted mid-flight.',
                topics: ['Go'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.9,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Manual waiter abort eligibility test.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = enqueueAiProcess('art-1', {
      feedId: 'feed-1',
      interactive: true,
      now: Date.now(),
    })!;
    expect(job).not.toBeNull();

    const workerPromise = runDueJobs({
      now: Date.now() + 100,
      maxJobs: 1,
      types: ['ai_process'],
    });

    await fetchEntered;

    const manualAbort = new AbortController();
    const manualPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
        signal: manualAbort.signal,
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await new Promise((resolve) => setTimeout(resolve, 10));
    db.prepare('UPDATE feeds SET enabled = 0, updated_at = ? WHERE id = ?').run(
      Date.now(),
      'feed-1',
    );
    manualAbort.abort('client disconnected');

    const manualRes = await manualPromise;
    expect(manualRes.status).toBe(499);

    releaseFetch();
    await workerPromise;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const meta = db
      .prepare(
        'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as { summary: string; analysis_status: string } | undefined;
    expect(meta).toBeUndefined();
  });

  it('serializes a concurrent force: true request after an active force: false flight instead of coalescing onto it', async () => {
    await seedProviderAndArticle({ aiEnabled: 'false' });
    const { POST } = await import('./+server');

    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      const attempt = callCount;
      if (attempt === 1) {
        markFirstEntered();
        await firstGate;
      }
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary:
                  attempt === 1
                    ? 'First unforced summary.'
                    : 'Fresh forced regeneration summary.',
                topics: ['Go'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.9,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Serialized force test.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const unforcedPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await firstEntered;

    const forcedPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    // Forced request must wait for the unforced flight to settle before invoking fetch again
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releaseFirst();

    const [unforcedRes, forcedRes] = await Promise.all([
      unforcedPromise,
      forcedPromise,
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(unforcedRes.status).toBe(200);
    expect(forcedRes.status).toBe(200);
    expect(
      ((await unforcedRes.json()) as { ai_summary: string }).ai_summary,
    ).toBe('First unforced summary.');
    expect(
      ((await forcedRes.json()) as { ai_summary: string }).ai_summary,
    ).toBe('Fresh forced regeneration summary.');
  });

  it('aborts upstream fetch on solo request.signal abort without setting cooldown or clobbering a ready summary, and preserves shared flights when another waiter remains', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'false' });
    const { AI_PROCESS_JOB_TYPE, getProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    // Seed an existing ready summary first
    mockAnalysisResponse('Existing ready summary before cancel.');
    const initial = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(initial.status).toBe(200);

    // 1. Solo manual request aborted -> aborts upstream fetch signal, no cooldown, preserves ready row
    let upstreamSignal: AbortSignal | undefined;
    let markSoloEntered!: () => void;
    const soloEntered = new Promise<void>((resolve) => {
      markSoloEntered = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: unknown, init?: RequestInit) => {
        upstreamSignal = init?.signal ?? undefined;
        markSoloEntered();
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            reject(new DOMException('The operation was aborted', 'AbortError'));
          };
          if (upstreamSignal?.aborted) {
            onAbort();
            return;
          }
          upstreamSignal?.addEventListener('abort', onAbort, { once: true });
        });
      }),
    );

    const soloController = new AbortController();
    const soloPromise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
        signal: soloController.signal,
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await soloEntered;
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal?.aborted).toBe(false);

    soloController.abort();
    const soloRes = await soloPromise;
    expect(soloRes.status).toBe(499);
    expect(upstreamSignal?.aborted).toBe(true);
    expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db, Date.now())).toBe(0);

    const preservedMeta = db
      .prepare(
        'SELECT summary, analysis_status, analysis_error FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as {
      summary: string;
      analysis_status: string;
      analysis_error: string;
    };
    expect(preservedMeta).toEqual({
      summary: 'Existing ready summary before cancel.',
      analysis_status: 'ready',
      analysis_error: '',
    });

    // 2. Two coalesced manual requests: aborting one detaches only that caller while the other gets 200 OK
    let sharedSignal: AbortSignal | undefined;
    let markSharedEntered!: () => void;
    const sharedEntered = new Promise<void>((resolve) => {
      markSharedEntered = resolve;
    });
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((resolve) => {
      releaseShared = resolve;
    });

    const sharedFetchMock = vi.fn(
      async (_input: unknown, init?: RequestInit) => {
        sharedSignal = init?.signal ?? undefined;
        markSharedEntered();
        await sharedGate;
        return Response.json({
          model: 'gpt-4o-mini',
          usage: {
            prompt_tokens: 80,
            completion_tokens: 20,
            total_tokens: 100,
          },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Completed summary for remaining waiter.',
                  topics: ['Go'],
                  entities: [],
                  contentType: 'analysis',
                  relevanceScore: 0.9,
                  noveltyScore: 0.8,
                  qualityScore: 0.9,
                  likelyUserInterest: 'high',
                  signals: [],
                  explanation: 'Coalesced abort test.',
                }),
              },
            },
          ],
        });
      },
    );
    vi.stubGlobal('fetch', sharedFetchMock);

    const waiter1Controller = new AbortController();
    const waiter2Controller = new AbortController();

    const waiter1Promise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
        signal: waiter1Controller.signal,
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await sharedEntered;

    const waiter2Promise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
        signal: waiter2Controller.signal,
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await new Promise((resolve) => setTimeout(resolve, 10));
    waiter1Controller.abort();
    const waiter1Res = await waiter1Promise;
    expect(waiter1Res.status).toBe(499);
    expect(sharedSignal?.aborted).toBe(false);

    releaseShared();
    const waiter2Res = await waiter2Promise;
    expect(sharedFetchMock).toHaveBeenCalledTimes(1);
    expect(waiter2Res.status).toBe(200);
    expect(
      ((await waiter2Res.json()) as { ai_summary: string }).ai_summary,
    ).toBe('Completed summary for remaining waiter.');
  });

  it('returns 409 on mid-flight AI config revision change and returns a non-200 error when force: true enters without committing', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'false' });
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { POST } = await import('./+server');

    // Seed an existing ready summary first
    mockAnalysisResponse('Stale ready summary that must not be returned.');
    const initial = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(initial.status).toBe(200);

    // 1. Config revision changes mid-flight during force: true regeneration -> 409 with retryable: true
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        advanceAiConfigRevision(Date.now(), db);
        return Response.json({
          model: 'gpt-4o-mini',
          usage: {
            prompt_tokens: 90,
            completion_tokens: 25,
            total_tokens: 115,
          },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Summary from old config revision.',
                  topics: ['Go'],
                  entities: [],
                  contentType: 'analysis',
                  relevanceScore: 0.9,
                  noveltyScore: 0.8,
                  qualityScore: 0.9,
                  likelyUserInterest: 'high',
                  signals: [],
                  explanation: 'Revision drift test.',
                }),
              },
            },
          ],
        });
      }),
    );

    const driftRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(driftRes.status).toBe(409);
    expect(await driftRes.json()).toMatchObject({
      retryable: true,
    });

    // 2. Null client with preserveReady: true enters processArticle without committing -> non-200 error
    vi.spyOn(aiRuntime, 'getManualAiClient').mockResolvedValueOnce(null);
    const nullClientRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(nullClientRes.status).toBe(502);
    const nullClientBody = (await nullClientRes.json()) as {
      error?: string;
      ai_summary?: string;
    };
    expect(nullClientBody.ai_summary).toBeUndefined();
    expect(nullClientBody.error).toBeTruthy();

    // Preserved ready summary still intact in DB
    const stillReady = db
      .prepare(
        'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-1') as { summary: string; analysis_status: string };
    expect(stillReady).toEqual({
      summary: 'Stale ready summary that must not be returned.',
      analysis_status: 'ready',
    });
  });

  it('returns retryable: false for AiTruncationError, AiRefusalError, and permanent SafeFetchError', async () => {
    await seedProviderAndArticle({ aiEnabled: 'false' });
    const aiRuntime = await import('#lib/server/ai/runtime.ts');
    const { AiRefusalError, AiTruncationError } =
      await import('#lib/server/ai/client.ts');
    const { SafeFetchError } = await import('#lib/server/network.ts');
    const { POST } = await import('./+server');

    const permanentErrors = [
      new AiTruncationError(
        'AI provider returned truncated JSON at output token limit',
      ),
      new AiRefusalError('AI provider refused to summarize this article'),
      new SafeFetchError(
        'Private network URLs are not allowed',
        'private_network',
      ),
    ];

    for (const permanentError of permanentErrors) {
      vi.spyOn(aiRuntime, 'getManualAiClient').mockResolvedValueOnce({
        isReasoning: false,
        analyzeArticleWithMeta: async () => {
          throw permanentError;
        },
        analyzeArticle: async () => {
          throw permanentError;
        },
        completeChat: async () => {
          throw permanentError;
        },
        completeChatWithMeta: async () => {
          throw permanentError;
        },
      });

      const res = await POST({
        locals: { sessionId: 'sess-1' },
        params: { id: 'art-1' },
        request: new Request('http://localhost/api/articles/art-1/summarize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: true }),
        }),
        url: new URL('http://localhost/api/articles/art-1/summarize'),
      } as never);

      expect(res.status).toBe(502);
      const body = (await res.json()) as {
        error: string;
        retryable?: boolean;
      };
      expect(body.retryable).toBe(false);
    }

    // Transient SafeFetchError (dns_failure) remains retryable: true
    vi.spyOn(aiRuntime, 'getManualAiClient').mockResolvedValueOnce({
      isReasoning: false,
      analyzeArticleWithMeta: async () => {
        throw new SafeFetchError('Temporary DNS lookup failure', 'dns_failure');
      },
      analyzeArticle: async () => {
        throw new SafeFetchError('Temporary DNS lookup failure', 'dns_failure');
      },
      completeChat: async () => {
        throw new SafeFetchError('Temporary DNS lookup failure', 'dns_failure');
      },
      completeChatWithMeta: async () => {
        throw new SafeFetchError('Temporary DNS lookup failure', 'dns_failure');
      },
    });

    const dnsRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(dnsRes.status).toBe(502);
    expect(((await dnsRes.json()) as { retryable?: boolean }).retryable).toBe(
      true,
    );
  });

  it('waits for an active older-revision flight instead of joining it and returns 200 with the new revision summary', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'false' });
    const { advanceAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { POST } = await import('./+server');

    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      const attempt = callCount;
      if (attempt === 1) {
        markFirstEntered();
        await firstGate;
      }
      return Response.json({
        model: 'gpt-4o-mini',
        usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary:
                  attempt === 1
                    ? 'Stale revision 1 summary.'
                    : 'Fresh revision 2 summary.',
                topics: ['Go'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.9,
                noveltyScore: 0.8,
                qualityScore: 0.9,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Cross-revision manual summarize test.',
              }),
            },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const rev1Promise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    await firstEntered;

    // Bump AI config revision while rev1 flight is still in progress.
    advanceAiConfigRevision(Date.now() + 10, db);

    const rev2Promise = POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    // rev2 request must wait for rev1 to settle rather than attaching or starting concurrently.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    releaseFirst();

    const [rev1Res, rev2Res] = await Promise.all([rev1Promise, rev2Promise]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rev1Res.status).toBe(409);
    expect(rev2Res.status).toBe(200);
    expect(((await rev2Res.json()) as { ai_summary: string }).ai_summary).toBe(
      'Fresh revision 2 summary.',
    );
  });

  it('calls the AI provider and returns HTTP 200 during an active provider_cooldown_ai_digest window', async () => {
    await seedProviderAndArticle({ aiEnabled: 'true' });
    const { AI_DIGEST_COOLDOWN_TYPE, setProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    const now = Date.now();
    setProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, now + 15 * 60 * 1000, now);

    const fetchMock = mockAnalysisResponse(
      'Manual summary succeeds during digest backoff.',
    );
    const res = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(((await res.json()) as { ai_summary?: string }).ai_summary).toBe(
      'Manual summary succeeds during digest backoff.',
    );
  });

  it('returns HTTP 503 with retryable true and retryAt and activates cooldown on cold-start catalog outage, and succeeds once snapshot is persisted', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'true' });
    db.prepare(
      "UPDATE provider_configs SET custom_base_url = NULL WHERE id = 'cfg-1'",
    ).run();
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { AI_PROCESS_JOB_TYPE, getProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    // 1. Cold-start catalog outage without persisted snapshot -> 503 + retryable + retryAt + cooldown
    vi.mocked(getProvider).mockRejectedValueOnce(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );
    const beforeOutage = Date.now();
    const outageRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    expect(outageRes.status).toBe(503);
    const outageBody = (await outageRes.json()) as {
      error: string;
      retryable?: boolean;
      retryAt?: number;
    };
    expect(outageBody.retryable).toBe(true);
    expect(outageBody.retryAt).toBeGreaterThanOrEqual(beforeOutage + 60_000);
    expect(
      getProviderCooldown(AI_PROCESS_JOB_TYPE, db, beforeOutage),
    ).toBeGreaterThanOrEqual(beforeOutage + 60_000);

    // Clear cooldown, run a successful summarize while catalog is reachable to persist snapshot
    db.prepare(
      "DELETE FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
    ).run();
    mockAnalysisResponse('Summary persisted snapshot.');
    const warmRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(warmRes.status).toBe(200);

    // 2. Subsequent catalog outage reuses persisted snapshot and returns 200
    vi.mocked(getProvider).mockRejectedValueOnce(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );
    mockAnalysisResponse('Summary via persisted snapshot during outage.');
    const fallbackRes = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);
    expect(fallbackRes.status).toBe(200);
    expect(
      ((await fallbackRes.json()) as { ai_summary?: string }).ai_summary,
    ).toBe('Summary via persisted snapshot during outage.');
  });

  it('applies AI_BILLING_COOLDOWN_MS (1 hour) on HTTP 402 and blocks queued ai_process jobs past 61 seconds', async () => {
    const db = await seedProviderAndArticle({ aiEnabled: 'true' });
    const {
      AI_BILLING_COOLDOWN_MS,
      AI_PROCESS_JOB_TYPE,
      claimNextJob,
      enqueueAiProcess,
      getProviderCooldown,
    } = await import('#lib/server/feed/job-queue.ts');
    const { POST } = await import('./+server');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { message: 'Insufficient credits on provider account' },
          }),
          { status: 402, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    const before = Date.now();
    const res = await POST({
      locals: { sessionId: 'sess-1' },
      params: { id: 'art-1' },
      request: new Request('http://localhost/api/articles/art-1/summarize', {
        method: 'POST',
      }),
      url: new URL('http://localhost/api/articles/art-1/summarize'),
    } as never);

    expect(res.status).toBe(502);
    const body = (await res.json()) as {
      error: string;
      retryable?: boolean;
      retryAt?: number;
    };
    expect(body.retryable).toBe(false);
    expect(body.retryAt).toBeGreaterThanOrEqual(
      before + AI_BILLING_COOLDOWN_MS,
    );

    const cooldownUntil = getProviderCooldown(AI_PROCESS_JOB_TYPE, db, before);
    expect(cooldownUntil).toBeGreaterThanOrEqual(
      before + AI_BILLING_COOLDOWN_MS,
    );

    const queuedJob = enqueueAiProcess('art-1', {
      feedId: 'feed-1',
      now: before,
    });
    expect(queuedJob).not.toBeNull();
    expect(claimNextJob(before + 61_000)).toBeNull();
    expect(claimNextJob(cooldownUntil + 1)?.id).toBe(queuedJob?.id);
  });
});
