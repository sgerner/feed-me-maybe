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

  beforeEach(() => {
    testDb.reset();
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
});
