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

describe('POST /api/articles/[id]/translate', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-translate-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    const { getDb } = await import('#lib/server/db/index.ts');
    getDb()
      .prepare("DELETE FROM app_settings WHERE key LIKE 'provider_cooldown_%'")
      .run();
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
    withProvider?: boolean;
    url?: string | null;
    title?: string;
    content?: string;
    summary?: string;
    language?: string | null;
    feedLanguage?: string | null;
  }) {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      `INSERT INTO feeds (id, url, title, language, enabled, created_at, updated_at)
       VALUES ('feed-1', 'https://example.com/rss', 'Nachrichten Feed', ?, 1, ?, ?)`,
    ).run(options?.feedLanguage ?? 'de', now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, language, published_at, fetched_at, created_at, updated_at)
       VALUES ('art-1', 'feed-1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      options?.url === undefined ? 'https://example.com/post-1' : options.url,
      options?.title ?? 'Strukturierte Nebenläufigkeit in Go',
      options?.summary ?? 'Kurze Zusammenfassung.',
      options?.content ??
        '<p>Strukturierte Nebenläufigkeit bindet Hintergrundaufgaben an explizite Kontexte.</p>',
      options?.language === undefined ? 'de' : options.language,
      now - 60_000,
      now,
      now,
      now,
    );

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

  function mockTranslationResponse(payload: {
    source_lang: string | null;
    translated_title?: unknown;
    translated_html: string;
  }) {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify(payload),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 60 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function callTranslate(
    articleId: string,
    options?: {
      sessionId?: string | null;
      body?: Record<string, unknown>;
      query?: string;
    },
  ) {
    const { POST } = await import('./+server.ts');
    const url = new URL(
      `http://localhost/api/articles/${articleId}/translate${options?.query ?? ''}`,
    );
    const request = new Request(url, {
      method: 'POST',
      headers: options?.body
        ? { 'Content-Type': 'application/json' }
        : undefined,
      body: options?.body ? JSON.stringify(options.body) : undefined,
    });
    return POST({
      locals: {
        sessionId:
          options?.sessionId === undefined ? 'sess-1' : options.sessionId,
      },
      params: { id: articleId },
      request,
      url,
    } as never);
  }

  it('rejects unauthenticated requests with 401', async () => {
    await seedProviderAndArticle();
    const res = await callTranslate('art-1', { sessionId: null });
    expect(res.status).toBe(401);
  });

  it('returns 404 when article does not exist', async () => {
    await seedProviderAndArticle();
    const res = await callTranslate('missing-id');
    expect(res.status).toBe(404);
  });

  it('returns 409 guiding user to /settings/ai when no AI provider is configured', async () => {
    await seedProviderAndArticle({ withProvider: false });
    const res = await callTranslate('art-1');
    expect(res.status).toBe(409);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain('/settings/ai');
  });

  it('returns 429 guiding user to /settings/ai when provider is cooling down', async () => {
    await seedProviderAndArticle();
    const { AI_PROCESS_JOB_TYPE, setProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');
    const retryAt = Date.now() + 120_000;
    setProviderCooldown(AI_PROCESS_JOB_TYPE, retryAt, Date.now());

    const res = await callTranslate('art-1');
    expect(res.status).toBe(429);
    const data = (await res.json()) as {
      error: string;
      retryable: boolean;
      retryAt: number;
    };
    expect(data.error).toContain('/settings/ai');
    expect(data.retryable).toBe(true);
    expect(data.retryAt).toBe(retryAt);
  });

  it('translates on cache miss, caches in SQLite, serves cached row with zero AI calls, and never mutates original article', async () => {
    const db = await seedProviderAndArticle();
    const fetchMock = mockTranslationResponse({
      source_lang: 'de',
      translated_title: 'Structured Concurrency in Go',
      translated_html:
        '<p>Structured concurrency binds background tasks to explicit contexts.</p><script>alert(1)</script>',
    });

    const first = await callTranslate('art-1');
    expect(first.status).toBe(200);
    const firstData = (await first.json()) as {
      translation: {
        translated_title: string;
        translated_html: string;
        source_lang: string | null;
        target_lang: string;
      };
      cached?: boolean;
    };
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(firstData.cached).toBeUndefined();
    expect(firstData.translation.translated_title).toBe(
      'Structured Concurrency in Go',
    );
    expect(firstData.translation.translated_html).toContain(
      'Structured concurrency binds background tasks',
    );
    expect(firstData.translation.translated_html).not.toContain('<script');
    expect(firstData.translation.source_lang).toBe('de');
    expect(firstData.translation.target_lang).toBe('en');

    // Original articles table must remain untouched.
    const originalRow = db
      .prepare('SELECT title, content FROM articles WHERE id = ?')
      .get('art-1') as { title: string; content: string };
    expect(originalRow.title).toBe('Strukturierte Nebenläufigkeit in Go');
    expect(originalRow.content).toContain('Strukturierte Nebenläufigkeit');

    // Second request serves cached row with zero extra AI calls.
    const second = await callTranslate('art-1');
    expect(second.status).toBe(200);
    const secondData = (await second.json()) as {
      translation: { translated_title: string };
      cached?: boolean;
    };
    expect(secondData.cached).toBe(true);
    expect(secondData.translation.translated_title).toBe(
      'Structured Concurrency in Go',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // force: true bypasses cache and calls provider again.
    const forced = await callTranslate('art-1', { body: { force: true } });
    expect(forced.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached translation automatically when article content changes after full-text refresh', async () => {
    const db = await seedProviderAndArticle();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    source_lang: 'de',
                    translated_title: 'First Translation',
                    translated_html: '<p>Translated excerpt.</p>',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    source_lang: 'de',
                    translated_title: 'Updated Full Translation',
                    translated_html: '<p>Translated full refreshed body.</p>',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const first = await callTranslate('art-1');
    expect(first.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Simulate full-text refresh updating articles.content.
    db.prepare('UPDATE articles SET content = ? WHERE id = ?').run(
      '<p>Vollständig aktualisierter Artikeltext vom Herausgeber.</p>',
      'art-1',
    );

    const afterRefresh = await callTranslate('art-1');
    expect(afterRefresh.status).toBe(200);
    const afterData = (await afterRefresh.json()) as {
      translation: { translated_title: string; translated_html: string };
      cached?: boolean;
    };
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(afterData.cached).toBeUndefined();
    expect(afterData.translation.translated_title).toBe(
      'Updated Full Translation',
    );
    expect(afterData.translation.translated_html).toContain(
      'Translated full refreshed body.',
    );
  });

  it('translates articles with missing language metadata and detects source language', async () => {
    await seedProviderAndArticle({
      language: null,
      feedLanguage: null,
      title: '日本語の記事',
      content: '<p>これは日本語のテスト記事です。</p>',
    });
    mockTranslationResponse({
      source_lang: 'ja',
      translated_title: 'Japanese Article',
      translated_html: '<p>This is a Japanese test article.</p>',
    });

    const res = await callTranslate('art-1');
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      translation: {
        source_lang: string | null;
        translated_title: string;
      };
    };
    expect(data.translation.source_lang).toBe('ja');
    expect(data.translation.translated_title).toBe('Japanese Article');
  });

  it('rejects oversized articles without calling the provider', async () => {
    await seedProviderAndArticle({ content: `<p>${'a '.repeat(31_000)}</p>` });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await callTranslate('art-1');

    expect(res.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps one cached version per language when content changes', async () => {
    const db = await seedProviderAndArticle();
    mockTranslationResponse({
      source_lang: 'de',
      translated_title: 'T',
      translated_html: '<p>Body</p>',
    });
    await callTranslate('art-1');
    db.prepare("UPDATE articles SET content = '<p>Neu</p>'").run();
    await callTranslate('art-1');

    expect(
      db.prepare('SELECT COUNT(*) FROM article_translations').pluck().get(),
    ).toBe(1);
  });

  it('does not cache a translation that sanitizes to nothing', async () => {
    const db = await seedProviderAndArticle();
    mockTranslationResponse({
      source_lang: 'de',
      translated_title: 'T',
      translated_html: '<script>alert(1)</script>',
    });

    const res = await callTranslate('art-1');

    expect(res.status).toBe(502);
    expect(
      db.prepare('SELECT COUNT(*) FROM article_translations').pluck().get(),
    ).toBe(0);
  });

  it('returns retryable 502 without caching or cooldown when translated_title is omitted or blank', async () => {
    const { AI_PROCESS_JOB_TYPE, getProviderCooldown } =
      await import('#lib/server/feed/job-queue.ts');

    const cases = [
      {
        label: 'body article with omitted translated_title',
        seed: {
          title: 'Strukturierte Nebenläufigkeit in Go',
          summary: 'Kurze Zusammenfassung.',
          content: '<p>Inhalt des Artikels.</p>',
        },
        response: {
          source_lang: 'de',
          translated_html: '<p>Article body.</p>',
        },
      },
      {
        label: 'body article with blank translated_title',
        seed: {
          title: 'Strukturierte Nebenläufigkeit in Go',
          summary: 'Kurze Zusammenfassung.',
          content: '<p>Inhalt des Artikels.</p>',
        },
        response: {
          source_lang: 'de',
          translated_title: '   \n  ',
          translated_html: '<p>Article body.</p>',
        },
      },
      {
        label: 'title-only article with omitted translated_title',
        seed: {
          title: 'Nur ein Titel',
          summary: '',
          content: '',
        },
        response: {
          source_lang: 'de',
          translated_html: '',
        },
      },
      {
        label: 'title-only article with blank translated_title',
        seed: {
          title: 'Nur ein Titel',
          summary: '',
          content: '',
        },
        response: {
          source_lang: 'de',
          translated_title: '   ',
          translated_html: '',
        },
      },
    ];

    for (const testCase of cases) {
      testDb.reset();
      const db = await seedProviderAndArticle(testCase.seed);
      mockTranslationResponse(testCase.response);

      const res = await callTranslate('art-1');

      expect(res.status, testCase.label).toBe(502);
      expect(await res.json(), testCase.label).toMatchObject({
        error: 'AI provider did not return a translated title.',
        retryable: true,
      });
      expect(
        db.prepare('SELECT COUNT(*) FROM article_translations').pluck().get(),
        testCase.label,
      ).toBe(0);
      expect(getProviderCooldown(AI_PROCESS_JOB_TYPE, db), testCase.label).toBe(
        0,
      );
    }
  });

  it('returns a retryable 503 and cools down when the provider catalog is unreachable', async () => {
    const db = await seedProviderAndArticle();
    db.prepare('UPDATE provider_configs SET custom_base_url = NULL').run();
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    vi.mocked(getProvider).mockRejectedValueOnce(new Error('models.dev down'));

    const res = await callTranslate('art-1');

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ retryable: true });
    expect((await callTranslate('art-1')).status).toBe(429);
  });

  it('rejects empty or script-only continuation chunks without caching truncated HTML', async () => {
    const db = await seedProviderAndArticle({
      content: `<p>${'Erster Absatz. '.repeat(260)}</p><p>${'Zweiter Absatz. '.repeat(260)}</p>`,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    source_lang: 'de',
                    translated_title: 'Part One Only',
                    translated_html: '<p>Translated first chunk.</p>',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: 'gpt-4o-mini',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    translated_html: '<script>evil()</script>',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await callTranslate('art-1');

    expect(res.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      db.prepare('SELECT COUNT(*) FROM article_translations').pluck().get(),
    ).toBe(0);
  });

  it('returns non-retryable 502 when provider truncates output at finish_reason length', async () => {
    const db = await seedProviderAndArticle();
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [
            {
              finish_reason: 'length',
              message: {
                content: '{"source_lang":"de","translated_title":"Cut off"',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await callTranslate('art-1');

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ retryable: false });
    expect(
      db.prepare('SELECT COUNT(*) FROM article_translations').pluck().get(),
    ).toBe(0);
  });

  it('rejects link-heavy articles that expand past MAX_TRANSLATION_SOURCE_CHARS after rendering with 422 and zero provider calls', async () => {
    const linkHeavyContent = Array.from(
      { length: 700 },
      (_, i) => `<p><a href="https://example.com/${i}">x</a></p>`,
    ).join('');
    await seedProviderAndArticle({ content: linkHeavyContent });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await callTranslate('art-1');

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves relative URLs against article.url and preserves them when article.url is empty', async () => {
    await seedProviderAndArticle({
      url: 'https://blog.example.com/posts/concurrency',
      content: '<p><a href="/docs/go">Go</a> <img src="img/diagram.png"></p>',
    });
    mockTranslationResponse({
      source_lang: 'de',
      translated_title: 'Concurrency',
      translated_html:
        '<p><a href="/docs/go">Go</a> <img src="img/diagram.png" alt="Diagram"></p>',
    });

    const first = await callTranslate('art-1');
    expect(first.status).toBe(200);
    const firstData = (await first.json()) as {
      translation: { translated_html: string };
    };
    expect(firstData.translation.translated_html).toContain(
      'href="https://blog.example.com/docs/go"',
    );
    expect(firstData.translation.translated_html).toContain(
      'src="https://blog.example.com/posts/img/diagram.png"',
    );

    const cached = await callTranslate('art-1');
    expect(cached.status).toBe(200);
    const cachedData = (await cached.json()) as {
      cached?: boolean;
      translation: { translated_html: string };
    };
    expect(cachedData.cached).toBe(true);
    expect(cachedData.translation.translated_html).toContain(
      'href="https://blog.example.com/docs/go"',
    );

    // Empty article.url should pass undefined baseUrl so relative paths stay intact.
    testDb.reset();
    await seedProviderAndArticle({
      url: '',
      content: '<p><a href="/docs/go">Go</a></p>',
    });
    mockTranslationResponse({
      source_lang: 'de',
      translated_title: 'Concurrency',
      translated_html: '<p><a href="/docs/go">Go</a></p>',
    });
    const noBase = await callTranslate('art-1');
    expect(noBase.status).toBe(200);
    const noBaseData = (await noBase.json()) as {
      translation: { translated_html: string };
    };
    expect(noBaseData.translation.translated_html).toContain('href="/docs/go"');
  });

  it('applies AI_BILLING_COOLDOWN_MS (1 hour) on HTTP 402 and blocks queued ai_process jobs past 61 seconds', async () => {
    const db = await seedProviderAndArticle();
    const {
      AI_BILLING_COOLDOWN_MS,
      AI_PROCESS_JOB_TYPE,
      claimNextJob,
      enqueueAiProcess,
      getProviderCooldown,
    } = await import('#lib/server/feed/job-queue.ts');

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
    const res = await callTranslate('art-1');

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
