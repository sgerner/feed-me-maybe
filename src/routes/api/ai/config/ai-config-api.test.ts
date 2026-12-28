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

const { defaultGetProvider } = vi.hoisted(() => ({
  defaultGetProvider: async (id: string) => {
    if (id === 'test-provider') {
      return {
        id,
        name: 'Test Provider',
        baseUrl: 'https://api.test-provider.example/v1',
        requiredEnvVars: ['TEST_API_KEY'],
        models: [
          {
            id: 'test-model',
            name: 'Test Model',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
          },
          {
            id: 'test-model-v2',
            name: 'Test Model v2',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
          },
        ],
      };
    }
    if (id === 'openrouter') {
      return {
        id,
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        requiredEnvVars: ['OPENROUTER_API_KEY'],
        models: [
          {
            id: 'openrouter/auto',
            name: 'OpenRouter Auto',
            contextWindow: 128_000,
            inputPrice: 0,
            outputPrice: 0,
          },
        ],
      };
    }
    if (id === 'deepseek') {
      return {
        id,
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        requiredEnvVars: ['DEEPSEEK_API_KEY'],
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            contextWindow: 64_000,
            inputPrice: 0,
            outputPrice: 0,
          },
        ],
      };
    }
    if (id === 'multi-field') {
      return {
        id,
        name: 'Multi Field Provider',
        baseUrl: 'https://api.multi-field.example/v1',
        requiredEnvVars: ['ORG_ID', 'PRIMARY_API_KEY', 'BACKUP_TOKEN'],
        models: [
          {
            id: 'multi-v1',
            name: 'Multi V1',
            contextWindow: 32_000,
            inputPrice: 0,
            outputPrice: 0,
          },
        ],
      };
    }
    return undefined;
  },
}));

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: vi.fn(defaultGetProvider),
}));

vi.mock('#lib/server/network.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/network.ts')>();
  return {
    ...actual,
    assertPublicNetworkUrl: vi.fn(async (value: string | URL) =>
      actual.validatePublicUrl(value),
    ),
  };
});

import { GET, POST } from './+server';

describe('AI configuration API', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-ai-config-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key IN ('ai_enabled', 'ai_config_revision', 'provider_cooldown_ai_process', 'provider_cooldown_ai_digest', 'calm_daily_briefing_history') OR key LIKE 'weekly_digest_cache%'",
      )
      .run();
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    vi.mocked(getProvider).mockImplementation(defaultGetProvider);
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

  function post(body: unknown) {
    return POST({
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof POST>[0]);
  }

  it('rejects a new config with no usable credential', async () => {
    const response = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: {},
    });

    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('credential');
    const { getDb } = await import('#lib/server/db/index.ts');
    expect(
      (
        getDb()
          .prepare('SELECT COUNT(*) AS count FROM provider_configs')
          .get() as { count: number }
      ).count,
    ).toBe(0);
  });

  it('reports only the enabled config, preserves pause state, and clears the saved provider', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('disabled-config', 'disabled-provider', 'old-model', now, now);
    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);

    const saveResponse = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });
    expect(saveResponse.status).toBe(200);

    const getResponse = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    const payload = await getResponse.json();
    expect(payload.aiEnabled).toBe(false);
    expect(payload.aiConfigured).toBe(true);
    expect(payload.configs).toEqual([
      expect.objectContaining({
        provider_id: 'test-provider',
        model_id: 'test-model',
        enabled: 1,
        has_api_key: true,
      }),
    ]);
    expect(JSON.stringify(payload)).not.toContain('secret-key');

    const clearResponse = await post({ clear: true });
    expect(clearResponse.status).toBe(200);
    const afterClear = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    const clearPayload = await afterClear.json();
    expect(clearPayload.configs).toEqual([]);
    expect(clearPayload.aiConfigured).toBe(false);
    expect(clearPayload.aiEnabled).toBe(false);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS count FROM provider_configs').get() as {
          count: number;
        }
      ).count,
    ).toBe(0);
  });

  it('reports provider cooldown and retries failed analyses in a bounded batch', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('retry-feed', 'https://example.com/feed', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'retry-article',
      'retry-feed',
      'https://example.com/article',
      'Retry me',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, 'failed', ?, ?, ?)`,
    ).run(
      'retry-metadata',
      'retry-article',
      'Temporary provider issue',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO jobs
       (id, type, status, payload, error_message, attempts, max_attempts,
        completed_at, created_at)
       VALUES (?, 'ai_process', 'failed', ?, ?, 3, 3, ?, ?)`,
    ).run(
      'failed-ai-job',
      JSON.stringify({ articleId: 'retry-article', feedId: 'retry-feed' }),
      'Temporary provider issue',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_process', ?, ?)`,
    ).run(String(now + 60_000), now);

    const getResponse = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    const beforeRetry = await getResponse.json();
    expect(beforeRetry.aiCooldownUntil).toBe(now + 60_000);
    expect(beforeRetry.analysisCounts.failed).toBe(1);
    expect(beforeRetry.aiJobCounts.failed).toBe(1);

    const retryResponse = await post({ retryFailed: true });
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toMatchObject({ queued: 1, limit: 25 });
    expect(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
    expect(
      db
        .prepare(
          'SELECT analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('retry-article'),
    ).toEqual({ analysis_status: 'pending' });
    const afterRetry = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(afterRetry.aiJobCounts.failed).toBe(0);

    // Oversized multi-year cooldowns are clamped to MAX_RETRY_DELAY_MS at config entry points
    const { MAX_RETRY_DELAY_MS } =
      await import('#lib/server/feed/job-queue.ts');
    db.prepare(
      `INSERT OR REPLACE INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_process', '3590751278000', ?)`,
    ).run(now);
    const beforeClamp = Date.now();
    await post({ retryFailed: true });
    const clampedConfig = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(clampedConfig.aiCooldownUntil).toBeGreaterThanOrEqual(
      beforeClamp + MAX_RETRY_DELAY_MS,
    );
    expect(clampedConfig.aiCooldownUntil).toBeLessThanOrEqual(
      Date.now() + MAX_RETRY_DELAY_MS,
    );
  });

  it('uses lookup indexes on jobs and status recency index on retryFailed before and after ANALYZE', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });

    db.transaction(() => {
      for (let f = 0; f < 4; f += 1) {
        db.prepare(
          'INSERT INTO feeds (id, url, title, enabled, fetch_full_text, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?)',
        ).run(
          `eqp-feed-${f}`,
          `https://example.com/eqp-${f}.xml`,
          `EQP Feed ${f}`,
          now,
          now,
        );
      }

      const insertArticle = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, hidden, saved, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Readable summary', '<p>Readable body</p>', 0, 0, ?, ?, ?)`,
      );
      const insertMeta = db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 3, ?, ?)`,
      );

      for (let i = 0; i < 200; i += 1) {
        const aid = `eqp-art-${i}`;
        const fid = `eqp-feed-${i % 4}`;
        const ts = now - i * 1_000;
        insertArticle.run(
          aid,
          fid,
          `https://example.com/${aid}`,
          `EQP Story ${i}`,
          ts,
          ts,
          ts,
        );
        const isFailed = i < 2;
        insertMeta.run(
          `eqp-meta-${i}`,
          aid,
          isFailed ? '' : 'Ready summary',
          isFailed ? 'failed' : 'ready',
          isFailed ? 'HTTP 503' : '',
          ts,
          ts,
        );
        insertJob.run(
          `eqp-ai-${i}`,
          'ai_process',
          isFailed ? 'failed' : 'completed',
          JSON.stringify({ articleId: aid, feedId: fid }),
          '{}',
          isFailed ? 'HTTP 503' : '',
          ts,
          ts,
        );
        insertJob.run(
          `eqp-crawl-${i}`,
          'article_crawl',
          i === 2 ? 'queued' : 'completed',
          JSON.stringify({ articleId: aid, feedId: fid }),
          i === 3
            ? '{"upgraded":true,"source":"manual"}'
            : '{"upgraded":false}',
          '',
          i === 2 ? null : i === 3 ? ts + 500 : ts - 500,
          ts - 600,
        );
      }
    })();

    const captureCandidateEqp = async (): Promise<string[]> => {
      const origPrepare = db.prepare.bind(db);
      const eqpDetails: string[] = [];
      const eqpSpy = vi.spyOn(db, 'prepare').mockImplementation(((
        sql: string,
      ) => {
        const stmt = origPrepare(sql);
        if (sql.includes('WITH retry_evidence')) {
          const eqpStmt = origPrepare(`EXPLAIN QUERY PLAN ${sql}`);
          return new Proxy(stmt, {
            get(target, prop, receiver) {
              const val = Reflect.get(target, prop, receiver);
              if (prop === 'all') {
                return (...args: unknown[]) => {
                  const plan = eqpStmt.all(...args) as Array<{
                    detail: string;
                  }>;
                  eqpDetails.push(...plan.map((p) => p.detail));
                  return (val as (...a: unknown[]) => unknown).apply(
                    target,
                    args,
                  );
                };
              }
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
        return stmt;
      }) as typeof db.prepare);

      try {
        const res = await post({ retryFailed: true });
        expect(res.status).toBe(200);
      } finally {
        eqpSpy.mockRestore();
      }
      return eqpDetails;
    };

    try {
      const beforeAnalyzeDetails = await captureCandidateEqp();
      const beforePlan = beforeAnalyzeDetails.join('\n');
      expect(beforePlan).toContain('MATERIALIZE retry_evidence');
      expect(beforePlan).toContain('idx_article_ai_metadata_status_recency');
      expect(beforePlan).toContain('idx_jobs_article_lookup');
      for (const detail of beforeAnalyzeDetails) {
        if (
          detail.includes(' c ') ||
          detail.includes(' c_interactive ') ||
          detail.includes(' c_recent ') ||
          detail.includes(' ic_recent ') ||
          detail.includes(' active ')
        ) {
          expect(detail).toMatch(/idx_jobs_(active_)?article_lookup/);
        }
      }

      db.prepare(
        "DELETE FROM jobs WHERE type = 'ai_process' AND status = 'queued'",
      ).run();
      db.prepare(
        "UPDATE article_ai_metadata SET analysis_status = 'failed', analysis_error = 'HTTP 503' WHERE article_id = 'eqp-art-0'",
      ).run();
      db.exec('ANALYZE');

      const afterAnalyzeDetails = await captureCandidateEqp();
      const afterPlan = afterAnalyzeDetails.join('\n');
      expect(afterPlan).toContain('MATERIALIZE retry_evidence');
      expect(afterPlan).toContain('idx_article_ai_metadata_status_recency');
      expect(afterPlan).toContain('idx_jobs_article_lookup');
      expect(afterPlan).toContain('idx_jobs_active_article_lookup');
      expect(afterPlan).toContain('SCAN e');
      expect(afterPlan).toContain(
        'SEARCH a USING INDEX sqlite_autoindex_articles_1 (id=?)',
      );
      for (const detail of afterAnalyzeDetails) {
        if (
          detail.includes(' c ') ||
          detail.includes(' c_interactive ') ||
          detail.includes(' c_recent ') ||
          detail.includes(' ic_recent ') ||
          detail.includes(' active ')
        ) {
          expect(detail).toMatch(/idx_jobs_(active_)?article_lookup/);
        }
      }
    } finally {
      db.exec('DROP TABLE IF EXISTS sqlite_stat1; ANALYZE sqlite_master;');
    }
  });

  it('keeps only one active provider row after saving a duplicate', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const saved = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });
    expect(saved.status).toBe(200);
    const config = db
      .prepare('SELECT * FROM provider_configs WHERE provider_id = ?')
      .get('test-provider') as {
      custom_base_url: string | null;
      created_at: number;
      updated_at: number;
    };
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url,
        enabled, created_at, updated_at)
       VALUES (?, ?, ?, '', '', ?, 0, ?, ?)`,
    ).run(
      'duplicate-config',
      'test-provider',
      'test-model',
      config.custom_base_url,
      config.created_at,
      config.updated_at + 1,
    );

    const savedAgain = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: {},
    });
    expect(savedAgain.status).toBe(200);
    expect(
      (
        db.prepare('SELECT COUNT(*) AS count FROM provider_configs').get() as {
          count: number;
        }
      ).count,
    ).toBe(1);
    expect(
      (
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM provider_configs WHERE enabled = 1',
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
  });

  it('accepts custom model IDs with default, public HTTPS, and loopback HTTP/HTTPS endpoints while rejecting unsafe URLs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');

    // Accepts custom model ID on the provider default baseUrl (blank customBaseUrl)
    const defaultEndpointCustomModel = await post({
      providerId: 'test-provider',
      modelId: 'ft:gpt-4o-mini:org:custom:1',
      config: { TEST_API_KEY: 'secret-key' },
    });
    expect(defaultEndpointCustomModel.status).toBe(200);
    expect(
      getDb()
        .prepare(
          'SELECT model_id, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      model_id: 'ft:gpt-4o-mini:org:custom:1',
      custom_base_url: null,
    });

    const response = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { TEST_API_KEY: 'secret-key' },
      customBaseUrl: 'https://public.example/v1',
    });
    expect(response.status).toBe(200);

    const row = getDb()
      .prepare(
        'SELECT model_id, custom_base_url FROM provider_configs WHERE enabled = 1',
      )
      .get();
    expect(row).toEqual({
      model_id: 'local-llama:8b',
      custom_base_url: 'https://public.example/v1',
    });

    const invalid = await post({
      providerId: 'test-provider',
      modelId: 'local llama',
      config: { TEST_API_KEY: 'secret-key' },
      customBaseUrl: 'https://public.example/v1',
    });
    expect(invalid.status).toBe(400);

    // Rejects arbitrary http://, private non-loopback LAN IPs, query strings, and fragments
    for (const badBaseUrl of [
      'http://public.example/v1',
      'http://192.168.1.25:11434/v1',
      'https://10.0.0.8:8443/v1',
      'https://public.example/v1?key=1',
      'https://public.example/v1#frag',
    ]) {
      const rejected = await post({
        providerId: 'test-provider',
        modelId: 'local-llama:8b',
        config: { TEST_API_KEY: 'secret-key' },
        customBaseUrl: badBaseUrl,
      });
      expect(rejected.status).toBe(400);
    }

    const trailingSlash = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { TEST_API_KEY: 'secret-key' },
      customBaseUrl: 'https://public.example/v1/',
    });
    expect(trailingSlash.status).toBe(200);
    expect(
      getDb()
        .prepare(
          'SELECT custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({ custom_base_url: 'https://public.example/v1' });

    for (const [rawLoopback, normalizedLoopback] of [
      ['http://127.0.0.1:11434/v1/', 'http://127.0.0.1:11434/v1'],
      ['https://localhost:8443/v1/', 'https://localhost:8443/v1'],
      ['http://[::1]:1234/v1/', 'http://[::1]:1234/v1'],
    ] as const) {
      const loopback = await post({
        providerId: 'test-provider',
        modelId: 'local-llama:8b',
        config: { TEST_API_KEY: 'secret-key' },
        customBaseUrl: rawLoopback,
      });
      expect(loopback.status).toBe(200);
      expect(
        getDb()
          .prepare(
            'SELECT custom_base_url FROM provider_configs WHERE enabled = 1',
          )
          .get(),
      ).toEqual({ custom_base_url: normalizedLoopback });
    }
  });

  it('allows retryFailed when the saved model was removed from models.dev catalog', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ TEST_API_KEY: 'secret-key' }));

    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('retired-cfg', 'test-provider', 'retired-model-id', ?, ?, NULL, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('retired-feed', 'https://example.com/retired', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES ('retired-art', 'retired-feed', 'https://example.com/retired/1', 'Story', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('retired-meta', 'retired-art', 'failed', 'Timeout', ?, ?)`,
    ).run(now, now);

    const retryResponse = await post({ retryFailed: true });
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toMatchObject({ queued: 1 });
  });

  it('queues backlog on config save and counts unindexed pending jobs in status', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    db.prepare(
      'INSERT INTO feeds (id, url, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('backlog-feed', 'https://example.com/backlog', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, fetched_at, created_at, updated_at)
       VALUES ('backlog-1', 'backlog-feed', 'https://example.com/b1', 'Backlog', 'Readable summary text', ?, ?, ?)`,
    ).run(now, now, now);

    const saved = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });
    expect(saved.status).toBe(200);

    const status = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(status.aiJobCounts.queued).toBe(1);
    expect(status.analysisCounts.pending).toBe(1);
    expect(status.oldestQueuedJobAt).toBeTypeOf('number');

    const { MAX_RETRY_DELAY_MS } =
      await import('#lib/server/feed/job-queue.ts');
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_process', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run('3590751278000', now);

    const beforeGet = Date.now();
    const boundedStatus = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(boundedStatus.aiCooldownUntil).toBeGreaterThanOrEqual(
      beforeGet + MAX_RETRY_DELAY_MS,
    );
    expect(boundedStatus.aiCooldownUntil).toBeLessThanOrEqual(
      Date.now() + MAX_RETRY_DELAY_MS,
    );
  });

  it('queues visible and saved articles stranded at pending without active jobs on retryFailed', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ TEST_API_KEY: 'secret-key' }));

    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, created_at, updated_at)
       VALUES ('pending-cfg', 'test-provider', 'test-model', ?, ?, 1, ?, ?)`,
    ).run(creds.encrypted, creds.nonce, now, now);
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('pending-feed', 'https://example.com/pending', now, now);

    const insertArt = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, hidden, saved, fetched_at, created_at, updated_at)
       VALUES (?, 'pending-feed', ?, ?, 'Readable text', ?, ?, ?, ?, ?)`,
    );
    insertArt.run(
      'pending-visible',
      'https://example.com/pv',
      'Visible Stranded',
      0,
      0,
      now,
      now,
      now,
    );
    insertArt.run(
      'pending-saved-hidden',
      'https://example.com/psh',
      'Saved Hidden Stranded',
      1,
      1,
      now - 1,
      now,
      now,
    );
    insertArt.run(
      'pending-unsaved-hidden',
      'https://example.com/puh',
      'Unsaved Hidden',
      1,
      0,
      now - 2,
      now,
      now,
    );
    insertArt.run(
      'pending-active-job',
      'https://example.com/paj',
      'Already Queued',
      0,
      0,
      now - 3,
      now,
      now,
    );
    insertArt.run(
      'pending-active-crawl',
      'https://example.com/pac',
      'Crawl Queued',
      0,
      0,
      now - 4,
      now,
      now,
    );

    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, created_at)
       VALUES (?, ?, 'pending', ?)`,
    );
    for (const id of [
      'pending-visible',
      'pending-saved-hidden',
      'pending-unsaved-hidden',
      'pending-active-job',
      'pending-active-crawl',
    ]) {
      insertMeta.run(`meta-${id}`, id, now);
    }

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('existing-ai', 'ai_process', 'queued', ?, 0, 3, ?),
              ('existing-crawl', 'article_crawl', 'queued', ?, 0, 2, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'pending-active-job',
        feedId: 'pending-feed',
      }),
      now,
      JSON.stringify({
        articleId: 'pending-active-crawl',
        feedId: 'pending-feed',
      }),
      now,
    );

    const retryResponse = await post({ retryFailed: true });
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toMatchObject({ queued: 2, limit: 25 });

    const queuedIds = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id
         FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'
         ORDER BY article_id ASC`,
      )
      .pluck()
      .all();
    expect(queuedIds).toEqual([
      'pending-active-job',
      'pending-saved-hidden',
      'pending-visible',
    ]);
  });

  it('removes stale legacy apiKey entries on named key rotation and sends the newest credential', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { getConfiguredAiClient } = await import('#lib/server/ai/runtime.ts');
    const db = getDb();
    const now = Date.now();

    // Seed legacy plain-text encrypted key (such as after backup restore)
    const legacyEncrypted = encrypt('sk-revoked-legacy-key');
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('legacy-row', 'test-provider', 'test-model', ?, ?, NULL, 1, ?, ?)`,
    ).run(legacyEncrypted.encrypted, legacyEncrypted.nonce, now, now);

    const rotateRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-rotated-active-key' },
    });
    expect(rotateRes.status).toBe(200);

    const updatedRow = db
      .prepare(
        'SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
      )
      .get() as { api_key_encrypted: string; api_key_nonce: string };
    expect(
      decryptProviderCredentials(
        updatedRow.api_key_encrypted,
        updatedRow.api_key_nonce,
      ),
    ).toEqual({ TEST_API_KEY: 'sk-rotated-active-key' });

    const authHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        authHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        });
      }),
    );

    const client = await getConfiguredAiClient();
    expect(client).not.toBeNull();
    await client!.completeChat('sys', 'user');
    expect(authHeaders).toEqual(['Bearer sk-rotated-active-key']);

    // GET /api/ai/config never exposes decrypted credentials
    const getPayload = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(JSON.stringify(getPayload)).not.toContain('sk-rotated-active-key');
    expect(JSON.stringify(getPayload)).not.toContain('sk-revoked-legacy-key');
  });

  it('preserves custom_base_url when customBaseUrl is omitted and clears it when empty string is sent', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();

    const created = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { TEST_API_KEY: 'sk-initial' },
      customBaseUrl: 'http://127.0.0.1:11434/v1',
    });
    expect(created.status).toBe(200);

    // Partial update rotating key / changing custom model without re-sending customBaseUrl
    const partialUpdate = await post({
      providerId: 'test-provider',
      modelId: 'local-qwen:14b',
      config: { TEST_API_KEY: 'sk-rotated' },
    });
    expect(partialUpdate.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT model_id, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      model_id: 'local-qwen:14b',
      custom_base_url: 'http://127.0.0.1:11434/v1',
    });

    // Clearing customBaseUrl with "" resets custom_base_url to null
    const clearedUrl = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: {},
      customBaseUrl: '',
    });
    expect(clearedUrl.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT model_id, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      model_id: 'test-model',
      custom_base_url: null,
    });
  });

  it('accepts valid updates for saved providers and custom endpoints during cold-cache catalog outages while enforcing SSRF', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { assertPublicNetworkUrl, SafeFetchError } =
      await import('#lib/server/network.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const db = getDb();

    // Save initial provider while catalog is reachable
    const initial = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-before-outage' },
    });
    expect(initial.status).toBe(200);

    // Simulate cold-cache catalog outage
    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev'),
    );

    // Rejects brand-new unknown provider without custom endpoint during outage
    const unsavedNoUrl = await post({
      providerId: 'unsaved-provider',
      modelId: 'some-model',
      config: { apiKey: 'sk-unsaved' },
    });
    expect(unsavedNoUrl.status).toBe(400);

    // Enforces SSRF check during outage
    vi.mocked(assertPublicNetworkUrl).mockRejectedValueOnce(
      new SafeFetchError('Private network host blocked', 'private_network'),
    );
    const ssrfBlocked = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { apiKey: 'sk-outage-key' },
      customBaseUrl: 'https://internal.private.example/v1',
    });
    expect(ssrfBlocked.status).toBe(400);

    // Accepts credential + custom endpoint update on saved provider during outage
    const outageUpdate = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { apiKey: 'sk-rotated-during-outage' },
      customBaseUrl: 'http://localhost:11434/v1/',
    });
    expect(outageUpdate.status).toBe(200);

    const row = db
      .prepare(
        'SELECT model_id, custom_base_url, api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
      )
      .get() as {
      model_id: string;
      custom_base_url: string | null;
      api_key_encrypted: string;
      api_key_nonce: string;
    };
    expect(row.model_id).toBe('local-llama:8b');
    expect(row.custom_base_url).toBe('http://localhost:11434/v1');
    expect(
      decryptProviderCredentials(row.api_key_encrypted, row.api_key_nonce),
    ).toEqual({ TEST_API_KEY: 'sk-rotated-during-outage' });
  });

  it('preserves truncation tombstones across same-model saves and clear+re-save, resets all failed jobs on explicit retryFailed, and resets truncation tombstones when provider or model changes', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const initialSave = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-initial' },
    });
    expect(initialSave.status).toBe(200);

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('trunc-api-feed', 'https://example.com/trunc-api', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, read, saved, fetched_at, created_at, updated_at)
       VALUES ('art-api-transient', 'trunc-api-feed', 'https://example.com/t1', 'Transient', 'Readable summary text', 0, 0, ?, ?, ?),
              ('art-api-trunc', 'trunc-api-feed', 'https://example.com/t2', 'Truncated', 'Readable summary text', 0, 0, ?, ?, ?)`,
    ).run(now, now, now, now - 1, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-transient', 'art-api-transient', 'failed', 'HTTP 503', ?, ?),
              ('meta-trunc', 'art-api-trunc', 'failed', 'Truncated output', ?, ?)`,
    ).run(now, now, now, now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('failed-job-transient', 'ai_process', 'failed', ?, '{}', 3, 3, ?, ?),
              ('failed-job-trunc', 'ai_process', 'failed', ?, ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-api-transient',
        feedId: 'trunc-api-feed',
      }),
      now,
      now,
      JSON.stringify({
        articleId: 'art-api-trunc',
        feedId: 'trunc-api-feed',
      }),
      JSON.stringify({ truncation: true }),
      now,
      now,
    );

    const sameModelSave = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-rotated' },
    });
    expect(sameModelSave.status).toBe(200);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'failed-job-transient'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'failed-job-trunc'")
        .pluck()
        .get(),
    ).toBe(1);

    const clearRes = await post({ clear: true });
    expect(clearRes.status).toBe(200);
    const resaveSameModel = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-resaved' },
    });
    expect(resaveSameModel.status).toBe(200);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'failed-job-trunc'")
        .pluck()
        .get(),
    ).toBe(1);

    db.prepare("DELETE FROM jobs WHERE status = 'queued'").run();
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'failed' WHERE article_id = 'art-api-transient'",
    ).run();
    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({ queued: 2 });
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'failed-job-trunc'")
        .pluck()
        .get(),
    ).toBe(0);

    db.prepare("DELETE FROM jobs WHERE status = 'queued'").run();
    db.prepare(
      "UPDATE article_ai_metadata SET analysis_status = 'failed' WHERE article_id = 'art-api-trunc'",
    ).run();
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('failed-job-trunc', 'ai_process', 'failed', ?, ?, 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-api-trunc',
        feedId: 'trunc-api-feed',
      }),
      JSON.stringify({ truncation: true }),
      now,
      now,
    );

    const switchedModelSave = await post({
      providerId: 'test-provider',
      modelId: 'local-qwen:32b',
      config: { TEST_API_KEY: 'sk-resaved' },
      customBaseUrl: 'http://127.0.0.1:11434/v1',
    });
    expect(switchedModelSave.status).toBe(200);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'failed-job-trunc'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status = 'queued' AND json_extract(payload, '$.articleId') = 'art-api-trunc'",
        )
        .pluck()
        .get(),
    ).toBe(1);
  });

  it('retryFailed preserves current ready metadata despite old failed jobs while recovering upgrade-stale ready rows and interactive hide_on_open articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const saveCfg = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-retry-test' },
    });
    expect(saveCfg.status).toBe(200);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-retry',
      'https://example.com/retry.xml',
      'Retry Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, content, saved, hidden, fetched_at, created_at, updated_at)
       VALUES ('retry-current-ready', 'feed-retry', 'https://example.com/rcr', 'Current Ready', 'Body', 0, 0, ?, ?, ?),
              ('retry-stale-ready', 'feed-retry', 'https://example.com/rsr', 'Upgrade Stale Ready', 'Full Body', 0, 0, ?, ?, ?),
              ('retry-ho-failed', 'feed-retry', 'https://example.com/rhf', 'Opened Unanalyzed Failed', 'Full Body', 0, 1, ?, ?, ?),
              ('retry-exp-hide', 'feed-retry', 'https://example.com/reh', 'Explicit Hide Failed', 'Full Body', 0, 1, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now, now, now, now, now);

    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('m-rcr', 'retry-current-ready', 'Up-to-date summary', '["go"]', 0.85, 'ready', ?, ?),
              ('m-rsr', 'retry-stale-ready', 'Pre-upgrade summary', '["go"]', 0.75, 'ready', ?, ?),
              ('m-rhf', 'retry-ho-failed', '', '[]', 0, 'failed', NULL, ?),
              ('m-reh', 'retry-exp-hide', '', '[]', 0, 'failed', NULL, ?)`,
    ).run(now, now, now - 500, now - 500, now - 100, now - 100);

    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES ('i-rhf-open', 'retry-ho-failed', 'open', ?, '{}'),
              ('i-rhf-hide', 'retry-ho-failed', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}'),
              ('i-reh-open', 'retry-exp-hide', 'open', ?, '{}'),
              ('i-reh-hide', 'retry-exp-hide', 'hide', ?, '{}')`,
    ).run(now - 200, now - 200, now - 200, now - 150);

    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
       VALUES ('fail-rcr', 'ai_process', 'failed', ?, NULL, 3, 3, ?, ?),
              ('fail-rsr', 'ai_process', 'failed', ?, NULL, 3, 3, ?, ?),
              ('crawl-rsr', 'article_crawl', 'completed', ?, '{"upgraded":true,"source":"manual","contentLength":900}', 1, 3, ?, ?),
              ('crawl-rhf', 'article_crawl', 'completed', ?, '{"upgraded":true,"source":"app_open","contentLength":900}', 1, 3, ?, ?),
              ('crawl-reh', 'article_crawl', 'completed', ?, '{"upgraded":true,"source":"app_open","contentLength":900}', 1, 3, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'retry-current-ready',
        feedId: 'feed-retry',
      }),
      now - 300,
      now - 400,
      JSON.stringify({
        articleId: 'retry-stale-ready',
        feedId: 'feed-retry',
      }),
      now - 50,
      now - 80,
      JSON.stringify({
        articleId: 'retry-stale-ready',
        feedId: 'feed-retry',
      }),
      now - 100,
      now - 120,
      JSON.stringify({
        articleId: 'retry-ho-failed',
        feedId: 'feed-retry',
      }),
      now - 100,
      now - 120,
      JSON.stringify({
        articleId: 'retry-exp-hide',
        feedId: 'feed-retry',
      }),
      now - 100,
      now - 120,
    );

    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);
    const payload = (await retryRes.json()) as { queued: number };
    expect(payload.queued).toBe(2);

    const queued = db
      .prepare(
        "SELECT json_extract(payload, '$.articleId') AS article_id, json_extract(payload, '$.interactive') AS interactive FROM jobs WHERE type = 'ai_process' AND status = 'queued' ORDER BY article_id",
      )
      .all() as Array<{ article_id: string; interactive: number | null }>;
    expect(queued).toEqual([
      { article_id: 'retry-ho-failed', interactive: 1 },
      { article_id: 'retry-stale-ready', interactive: null },
    ]);

    // Current ready metadata is untouched; upgrade-stale ready metadata stays 'ready' with processed_at = null
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('retry-current-ready'),
    ).toEqual({
      summary: 'Up-to-date summary',
      analysis_status: 'ready',
      processed_at: now,
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('retry-stale-ready'),
    ).toEqual({
      summary: 'Pre-upgrade summary',
      analysis_status: 'ready',
      processed_at: null,
    });
  });

  it('queues up to 25 retries in a single transaction, resets metadata and truncation tombstones, and skips explicit hides on saved rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    const saveCfg = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-batch-tx-test' },
    });
    expect(saveCfg.status).toBe(200);

    db.transaction(() => {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('feed-batch-tx', 'https://example.com/btx.xml', 'Batch TX', 1, ?, ?),
                ('feed-batch-paused', 'https://example.com/bpaused.xml', 'Paused', 0, ?, ?)`,
      ).run(now, now, now, now);

      const insArt = db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Summary', '<p>Readable body</p>', ?, ?, ?, ?, ?, ?)`,
      );
      const insMeta = db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insJob = db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 3, 3, ?, ?)`,
      );

      // 20 failed rows (first 3 are truncation tombstones)
      for (let i = 0; i < 20; i += 1) {
        const id = `btx-failed-${String(i).padStart(2, '0')}`;
        const ts = now - i * 10;
        const isTrunc = i < 3;
        insArt.run(
          id,
          'feed-batch-tx',
          `https://example.com/${id}`,
          `Failed ${i}`,
          0,
          0,
          0,
          ts,
          ts,
          ts,
        );
        insMeta.run(
          `m-${id}`,
          id,
          '',
          'failed',
          isTrunc ? 'Truncated output token limit' : 'HTTP 503',
          ts,
          ts,
        );
        insJob.run(
          `j-${id}`,
          'ai_process',
          'failed',
          JSON.stringify({ articleId: id, feedId: 'feed-batch-tx' }),
          isTrunc ? JSON.stringify({ truncation: true }) : '{}',
          isTrunc ? 'Truncated output token limit' : 'HTTP 503',
          ts,
          ts,
        );
      }

      // 1 skipped row + 1 stranded pending row + 1 upgrade-stale ready row
      insArt.run(
        'btx-skipped',
        'feed-batch-tx',
        'https://example.com/btx-skipped',
        'Skipped',
        0,
        0,
        0,
        now - 300,
        now - 300,
        now - 300,
      );
      insMeta.run(
        'm-btx-skipped',
        'btx-skipped',
        '',
        'skipped',
        'Prior transient skip',
        now - 300,
        now - 300,
      );

      insArt.run(
        'btx-pending',
        'feed-batch-tx',
        'https://example.com/btx-pending',
        'Pending',
        0,
        0,
        0,
        now - 310,
        now - 310,
        now - 310,
      );
      insMeta.run(
        'm-btx-pending',
        'btx-pending',
        '',
        'pending',
        'Old error',
        now - 310,
        now - 310,
      );

      insArt.run(
        'btx-stale-ready',
        'feed-batch-tx',
        'https://example.com/btx-stale-ready',
        'Stale Ready',
        0,
        0,
        0,
        now - 320,
        now - 320,
        now - 320,
      );
      insMeta.run(
        'm-btx-stale-ready',
        'btx-stale-ready',
        'Kept ready summary',
        'ready',
        'Prior error note',
        null,
        now - 320,
      );

      // 1 hidden unsaved hide_on_open failed row (should get interactive: true)
      insArt.run(
        'btx-hoo-unsaved',
        'feed-batch-tx',
        'https://example.com/btx-hoo-unsaved',
        'HOO Unsaved',
        1,
        0,
        1,
        now - 330,
        now - 330,
        now - 330,
      );
      insMeta.run(
        'm-btx-hoo-unsaved',
        'btx-hoo-unsaved',
        '',
        'failed',
        'HTTP 502',
        now - 330,
        now - 330,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-btx-hoo-u-open', 'btx-hoo-unsaved', 'open', ?, '{}'),
                ('ui-btx-hoo-u-hide', 'btx-hoo-unsaved', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
      ).run(now - 330, now - 330);

      // 1 hidden saved hide_on_open failed row (eligible, interactive omitted)
      insArt.run(
        'btx-hoo-saved',
        'feed-batch-tx',
        'https://example.com/btx-hoo-saved',
        'HOO Saved',
        1,
        1,
        1,
        now - 340,
        now - 340,
        now - 340,
      );
      insMeta.run(
        'm-btx-hoo-saved',
        'btx-hoo-saved',
        '',
        'failed',
        'HTTP 502',
        now - 340,
        now - 340,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-btx-hoo-s-open', 'btx-hoo-saved', 'open', ?, '{}'),
                ('ui-btx-hoo-s-hide', 'btx-hoo-saved', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
      ).run(now - 340, now - 340);

      // Explicit hides on saved=1 rows (both failed and crawl-upgraded ready) -> MUST be skipped
      insArt.run(
        'btx-saved-exphide-failed',
        'feed-batch-tx',
        'https://example.com/btx-sef',
        'Saved Explicit Hide Failed',
        1,
        1,
        1,
        now + 50,
        now + 50,
        now + 50,
      );
      insMeta.run(
        'm-btx-sef',
        'btx-saved-exphide-failed',
        '',
        'failed',
        'Keep failed error',
        now + 50,
        now + 50,
      );
      insJob.run(
        'j-btx-sef',
        'ai_process',
        'failed',
        JSON.stringify({
          articleId: 'btx-saved-exphide-failed',
          feedId: 'feed-batch-tx',
        }),
        '{}',
        'Keep failed error',
        now + 50,
        now + 50,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-btx-sef-hide', 'btx-saved-exphide-failed', 'hide', ?, '{}')`,
      ).run(now + 50);

      insArt.run(
        'btx-saved-exphide-ready',
        'feed-batch-tx',
        'https://example.com/btx-ser',
        'Saved Explicit Hide Ready',
        1,
        1,
        1,
        now + 40,
        now + 40,
        now + 40,
      );
      insMeta.run(
        'm-btx-ser',
        'btx-saved-exphide-ready',
        'Keep ready summary',
        'ready',
        '',
        now - 500,
        now - 500,
      );
      insJob.run(
        'crawl-btx-ser',
        'article_crawl',
        'completed',
        JSON.stringify({
          articleId: 'btx-saved-exphide-ready',
          feedId: 'feed-batch-tx',
        }),
        '{"upgraded":true,"source":"manual"}',
        '',
        now + 40,
        now + 40,
      );
      db.prepare(
        `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
         VALUES ('ui-btx-ser-hide', 'btx-saved-exphide-ready', 'hide', ?, '{}')`,
      ).run(now + 40);

      // Paused feed candidate -> skipped
      insArt.run(
        'btx-paused-feed',
        'feed-batch-paused',
        'https://example.com/btx-paused',
        'Paused Feed',
        0,
        0,
        0,
        now + 60,
        now + 60,
        now + 60,
      );
      insMeta.run(
        'm-btx-paused',
        'btx-paused-feed',
        '',
        'failed',
        'Paused error',
        now + 60,
        now + 60,
      );

      // Overflow candidates #26-#28 with ONLY failed-job evidence (no metadata row yet)
      for (let i = 0; i < 3; i += 1) {
        const id = `btx-overflow-${i}`;
        const ts = now - 1_000 - i * 10;
        insArt.run(
          id,
          'feed-batch-tx',
          `https://example.com/${id}`,
          `Overflow ${i}`,
          0,
          0,
          0,
          ts,
          ts,
          ts,
        );
        insJob.run(
          `j-${id}`,
          'ai_process',
          'failed',
          JSON.stringify({ articleId: id, feedId: 'feed-batch-tx' }),
          '{}',
          'HTTP 503',
          ts,
          ts,
        );
      }
    })();

    let explicitTxCount = 0;
    let autoCommitWriteCount = 0;
    let sqlExecutions = 0;
    const origTransaction = db.transaction.bind(db);
    const origPrepare = db.prepare.bind(db);

    const txSpy = vi.spyOn(db, 'transaction').mockImplementation(((
      fn: (...args: unknown[]) => unknown,
    ) => {
      const wrapped = origTransaction(fn);
      const countCall =
        (method: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => {
          if (!db.inTransaction) explicitTxCount += 1;
          return method(...args);
        };
      const proxy = countCall(wrapped) as ReturnType<typeof origTransaction>;
      proxy.deferred = countCall(wrapped.deferred.bind(wrapped));
      proxy.immediate = countCall(wrapped.immediate.bind(wrapped));
      proxy.exclusive = countCall(wrapped.exclusive.bind(wrapped));
      return proxy;
    }) as typeof db.transaction);

    const prepSpy = vi.spyOn(db, 'prepare').mockImplementation(((
      sql: string,
    ) => {
      const stmt = origPrepare(sql);
      const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (prop === 'run' || prop === 'get' || prop === 'all') {
            return (...args: unknown[]) => {
              sqlExecutions += 1;
              if (prop === 'run' && isWrite && !db.inTransaction) {
                autoCommitWriteCount += 1;
              }
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          }
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }) as typeof db.prepare);

    let retryRes: Response;
    try {
      retryRes = await post({ retryFailed: true });
    } finally {
      prepSpy.mockRestore();
      txSpy.mockRestore();
    }

    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual({
      success: true,
      queued: 25,
      limit: 25,
    });
    expect(explicitTxCount).toBe(1);
    expect(autoCommitWriteCount).toBe(0);
    expect(sqlExecutions).toBeLessThanOrEqual(25);

    // Truncation tombstones and failed jobs for the 25 queued candidates were cleared
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE id IN ('j-btx-failed-00', 'j-btx-failed-01', 'j-btx-failed-02')",
        )
        .pluck()
        .get(),
    ).toBe(0);

    // Metadata resets: failed, skipped, and pending -> 'pending' with empty error and null processed_at
    for (const id of [
      'btx-failed-00',
      'btx-skipped',
      'btx-pending',
      'btx-hoo-unsaved',
      'btx-hoo-saved',
    ]) {
      expect(
        db
          .prepare(
            'SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
          )
          .get(id),
      ).toEqual({
        analysis_status: 'pending',
        analysis_error: '',
        processed_at: null,
      });
    }

    // Stale ready keeps analysis_status = 'ready' and summary with null processed_at
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('btx-stale-ready'),
    ).toEqual({
      summary: 'Kept ready summary',
      analysis_status: 'ready',
      analysis_error: '',
      processed_at: null,
    });

    // Interactive payload flag set ONLY on hidden unsaved row, not on hidden saved row
    expect(
      db
        .prepare(
          `SELECT json_extract(payload, '$.articleId') AS article_id,
                  json_extract(payload, '$.interactive') AS interactive
           FROM jobs
           WHERE type = 'ai_process'
             AND status = 'queued'
             AND json_extract(payload, '$.articleId') IN ('btx-hoo-unsaved', 'btx-hoo-saved')
           ORDER BY article_id`,
        )
        .all(),
    ).toEqual([
      { article_id: 'btx-hoo-saved', interactive: null },
      { article_id: 'btx-hoo-unsaved', interactive: 1 },
    ]);

    // Explicitly hidden saved rows were skipped without mutating metadata or deleting failed jobs
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM jobs
           WHERE type = 'ai_process'
             AND status = 'queued'
             AND json_extract(payload, '$.articleId') IN ('btx-saved-exphide-failed', 'btx-saved-exphide-ready', 'btx-paused-feed')`,
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(
      db
        .prepare("SELECT COUNT(*) FROM jobs WHERE id = 'j-btx-sef'")
        .pluck()
        .get(),
    ).toBe(1);
    expect(
      db
        .prepare(
          'SELECT analysis_status, analysis_error, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('btx-saved-exphide-failed'),
    ).toEqual({
      analysis_status: 'failed',
      analysis_error: 'Keep failed error',
      processed_at: now + 50,
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('btx-saved-exphide-ready'),
    ).toEqual({
      summary: 'Keep ready summary',
      analysis_status: 'ready',
      processed_at: now - 500,
    });

    // Overflow candidates #26-#28 kept their failed jobs so a second retryFailed queues them
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE id IN ('j-btx-overflow-0', 'j-btx-overflow-1', 'j-btx-overflow-2')",
        )
        .pluck()
        .get(),
    ).toBe(3);

    const wave2Res = await post({ retryFailed: true });
    expect(wave2Res.status).toBe(200);
    expect(await wave2Res.json()).toEqual({
      success: true,
      queued: 3,
      limit: 25,
    });
  });

  it('advances non-secret ai_config_revision monotonically across save, credential rotation, toggle, and clear', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { AI_CONFIG_REVISION_SETTING, getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const db = getDb();

    expect(getAiConfigRevision(db)).toBe(0);

    const saveRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { apiKey: 'sk-rev-one' },
    });
    expect(saveRes.status).toBe(200);
    expect(getAiConfigRevision(db)).toBe(1);

    const rotateRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { apiKey: 'sk-rev-two-secret' },
    });
    expect(rotateRes.status).toBe(200);
    expect(getAiConfigRevision(db)).toBe(2);

    const pauseRes = await post({ enabled: false });
    expect(pauseRes.status).toBe(200);
    expect(getAiConfigRevision(db)).toBe(3);

    const resumeRes = await post({ enabled: true });
    expect(resumeRes.status).toBe(200);
    expect(getAiConfigRevision(db)).toBe(4);

    const clearRes = await post({ clear: true });
    expect(clearRes.status).toBe(200);
    expect(getAiConfigRevision(db)).toBe(5);

    const settingRow = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(AI_CONFIG_REVISION_SETTING) as { value: string } | undefined;
    expect(settingRow?.value).toBe('5');
    expect(settingRow?.value).not.toContain('sk-rev');
  });

  it('supports keyless loopback save, status, retryFailed, and clear while retaining stored keys on blank loopback edits', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const db = getDb();
    const now = Date.now();

    // Keyless non-loopback customBaseUrl (including non-loopback IPv4-mapped IPv6) is rejected
    const keylessPublic = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: {},
      customBaseUrl: 'https://public.example/v1',
    });
    expect(keylessPublic.status).toBe(400);

    const mappedPublicHttp = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: {},
      customBaseUrl: 'http://[::ffff:8.8.8.8]:11434/v1',
    });
    expect(mappedPublicHttp.status).toBe(400);

    // Keyless IPv4-mapped IPv6 loopback customBaseUrl succeeds and stores empty credential columns
    const mappedLoopback = await post({
      providerId: 'test-provider',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://[::ffff:127.0.0.1]:11434/v1/',
    });
    expect(mappedLoopback.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT api_key_encrypted, api_key_nonce, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      api_key_encrypted: '',
      api_key_nonce: '',
      custom_base_url: 'http://[::ffff:7f00:1]:11434/v1',
    });

    // Keyless loopback customBaseUrl succeeds
    const keylessLoopback = await post({
      providerId: 'test-provider',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://127.0.0.1:11434/v1/',
    });
    expect(keylessLoopback.status).toBe(200);

    const statusPayload = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(statusPayload.aiConfigured).toBe(true);
    expect(statusPayload.configs).toEqual([
      expect.objectContaining({
        provider_id: 'test-provider',
        model_id: 'llama3.2:latest',
        custom_base_url: 'http://127.0.0.1:11434/v1',
        has_api_key: false,
        model_available: true,
      }),
    ]);

    // retryFailed works for keyless loopback configs
    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('loop-feed', 'https://example.com/loop', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, fetched_at, created_at, updated_at)
       VALUES ('loop-art', 'loop-feed', 'https://example.com/loop/1', 'Loop Story', 'Summary text', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('loop-meta', 'loop-art', 'failed', 'Connection refused', ?, ?)`,
    ).run(now, now);

    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({ queued: 1 });

    // Clearing a keyless loopback config when customBaseUrl is removed without a key is rejected
    const clearUrlWithoutKey = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: {},
      customBaseUrl: '',
    });
    expect(clearUrlWithoutKey.status).toBe(400);

    // Saving a key on loopback and then updating the model with blank credentials retains the stored key
    expect(
      (
        await post({
          providerId: 'test-provider',
          modelId: 'llama3.2:latest',
          config: { TEST_API_KEY: 'local-gateway-token' },
          customBaseUrl: 'http://127.0.0.1:11434/v1',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await post({
          providerId: 'test-provider',
          modelId: 'qwen2.5:14b',
          config: {},
          customBaseUrl: 'http://localhost:11434/v1',
        })
      ).status,
    ).toBe(200);

    const savedRow = db
      .prepare(
        'SELECT api_key_encrypted, api_key_nonce, custom_base_url FROM provider_configs WHERE enabled = 1',
      )
      .get() as {
      api_key_encrypted: string;
      api_key_nonce: string;
      custom_base_url: string | null;
    };
    expect(savedRow.custom_base_url).toBe('http://localhost:11434/v1');
    expect(
      decryptProviderCredentials(
        savedRow.api_key_encrypted,
        savedRow.api_key_nonce,
      ),
    ).toEqual({ TEST_API_KEY: 'local-gateway-token' });
  });

  it('strips unconfirmed customBaseUrl on provider switches unless confirmCustomBaseUrl is true, preserves saved inactive provider rows, and rotates canonical multi-field credentials', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const db = getDb();

    // 1. Save OpenRouter with a custom gateway URL
    expect(
      (
        await post({
          providerId: 'openrouter',
          modelId: 'openrouter/auto',
          config: { OPENROUTER_API_KEY: 'or-key-1' },
          customBaseUrl: 'https://or-gateway.example/v1',
        })
      ).status,
    ).toBe(200);
    const rev1 = getAiConfigRevision(db);
    expect(rev1).toBeGreaterThanOrEqual(1);

    // 2. Switch to DeepSeek sending stale customBaseUrl WITHOUT confirmCustomBaseUrl -> stripped to null & OpenRouter row preserved as enabled = 0
    expect(
      (
        await post({
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          config: { DEEPSEEK_API_KEY: 'ds-key-1' },
          customBaseUrl: 'https://or-gateway.example/v1',
        })
      ).status,
    ).toBe(200);
    expect(getAiConfigRevision(db)).toBe(rev1 + 1);
    expect(
      db
        .prepare(
          'SELECT provider_id, model_id, custom_base_url, enabled FROM provider_configs ORDER BY provider_id',
        )
        .all(),
    ).toEqual([
      {
        provider_id: 'deepseek',
        model_id: 'deepseek-chat',
        custom_base_url: null,
        enabled: 1,
      },
      {
        provider_id: 'openrouter',
        model_id: 'openrouter/auto',
        custom_base_url: 'https://or-gateway.example/v1',
        enabled: 0,
      },
    ]);

    // Switching back to OpenRouter without re-entering credentials reactivates its preserved key and custom_base_url
    expect(
      (
        await post({
          providerId: 'openrouter',
          modelId: 'openrouter/auto',
          config: {},
        })
      ).status,
    ).toBe(200);
    expect(getAiConfigRevision(db)).toBe(rev1 + 2);
    expect(
      db
        .prepare(
          'SELECT provider_id, custom_base_url, enabled FROM provider_configs WHERE enabled = 1',
        )
        .all(),
    ).toEqual([
      {
        provider_id: 'openrouter',
        custom_base_url: 'https://or-gateway.example/v1',
        enabled: 1,
      },
    ]);

    // 3. Switch to Multi Field Provider WITH confirmCustomBaseUrl: true -> persists new customBaseUrl & preserves ORG_ID across bearer rotation
    expect(
      (
        await post({
          providerId: 'multi-field',
          modelId: 'multi-v1',
          config: {
            ORG_ID: 'org-acme',
            PRIMARY_API_KEY: 'primary-v1',
          },
          customBaseUrl: 'https://multi-proxy.example/v1',
          confirmCustomBaseUrl: true,
        })
      ).status,
    ).toBe(200);

    // Rotate bearer credential via BACKUP_TOKEN while leaving ORG_ID blank -> ORG_ID retained, PRIMARY_API_KEY replaced
    expect(
      (
        await post({
          providerId: 'multi-field',
          modelId: 'multi-v1',
          config: { BACKUP_TOKEN: 'backup-v2' },
        })
      ).status,
    ).toBe(200);

    const multiRow = db
      .prepare(
        'SELECT custom_base_url, api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
      )
      .get() as {
      custom_base_url: string | null;
      api_key_encrypted: string;
      api_key_nonce: string;
    };
    expect(multiRow.custom_base_url).toBe('https://multi-proxy.example/v1');
    expect(
      decryptProviderCredentials(
        multiRow.api_key_encrypted,
        multiRow.api_key_nonce,
      ),
    ).toEqual({
      ORG_ID: 'org-acme',
      BACKUP_TOKEN: 'backup-v2',
    });

    // Switching back to OpenRouter while sending Multi Field Provider's unconfirmed customBaseUrl strips the foreign URL and preserves OpenRouter's saved custom_base_url
    expect(
      (
        await post({
          providerId: 'openrouter',
          modelId: 'openrouter/auto',
          config: {},
          customBaseUrl: 'https://multi-proxy.example/v1',
        })
      ).status,
    ).toBe(200);
    expect(
      db
        .prepare(
          'SELECT provider_id, custom_base_url, enabled FROM provider_configs WHERE enabled = 1',
        )
        .all(),
    ).toEqual([
      {
        provider_id: 'openrouter',
        custom_base_url: 'https://or-gateway.example/v1',
        enabled: 1,
      },
    ]);
  });

  it('proves stale in-flight Provider A workers (200 OK and 401/429) cannot overwrite new Provider B config, set cooldowns, or persist stale summaries or digests', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { enqueueAiProcess, getJob, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const { getWeeklyDigestArticles } = await import('#lib/server/digest.ts');
    const db = getDb();
    const now = Date.UTC(2026, 11, 2, 15, 0, 0);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('f-race', 'https://example.com/race.xml', 'Race Feed', now, now);
    db.prepare(
      `INSERT INTO articles
         (id, feed_id, url, title, summary, content, published_at, fetched_at, heuristic_score, combined_score, created_at, updated_at)
       VALUES
         ('art-race-ok', 'f-race', 'https://example.com/race-ok', 'Race OK Story', 'Summary one.', 'Detailed article body for race ok story.', ?, ?, 90, 90, ?, ?),
         ('art-race-err', 'f-race', 'https://example.com/race-err', 'Race Error Story', 'Summary two.', 'Detailed article body for race error story.', ?, ?, 85, 85, ?, ?)`,
    ).run(
      now - 1_000,
      now - 1_000,
      now,
      now,
      now - 2_000,
      now - 2_000,
      now,
      now,
    );

    // 1. Configure Provider A (openrouter)
    expect(
      (
        await post({
          providerId: 'openrouter',
          modelId: 'openrouter/auto',
          config: { OPENROUTER_API_KEY: 'sk-provider-a' },
        })
      ).status,
    ).toBe(200);
    // Clear auto-backfill jobs so we control exact queued jobs
    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();

    const jobOk = enqueueAiProcess('art-race-ok', { now })!;
    const jobErr = enqueueAiProcess('art-race-err', { now: now + 1 })!;

    let notifyPhase1InFlight!: () => void;
    const phase1AllInFlight = new Promise<void>((resolve) => {
      notifyPhase1InFlight = resolve;
    });
    let releasePhase1!: () => void;
    const phase1Gate = new Promise<void>((resolve) => {
      releasePhase1 = resolve;
    });

    let notifyPhase2InFlight!: () => void;
    const phase2InFlight = new Promise<void>((resolve) => {
      notifyPhase2InFlight = resolve;
    });
    let releasePhase2!: () => void;
    const phase2Gate = new Promise<void>((resolve) => {
      releasePhase2 = resolve;
    });

    let providerACalls = 0;
    const observedProviderBAuth: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        const bodyText = String(init?.body ?? '');

        if (url.startsWith('https://openrouter.ai/')) {
          providerACalls += 1;
          if (providerACalls === 2) {
            notifyPhase1InFlight();
          }
          await phase1Gate;
          if (bodyText.includes('topSignal')) {
            return Response.json({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      headline: 'Stale Provider A Digest',
                      summary: 'Should be discarded.',
                      takeaways: ['Stale takeaway.'],
                      themes: [
                        {
                          name: 'Stale Theme',
                          summary: 'Stale summary.',
                          articleIds: ['art-race-ok'],
                        },
                      ],
                      topSignal: [
                        { articleId: 'art-race-ok', reason: 'Stale reason.' },
                      ],
                      worthYourTime: [],
                      whatChanged: [],
                      uncertainty: [],
                    }),
                  },
                },
              ],
            });
          }
          return Response.json({
            model: 'openrouter/auto',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    summary: 'Stale Provider A article summary',
                    topics: ['stale'],
                    entities: [],
                    contentType: 'news',
                    relevanceScore: 0.5,
                    noveltyScore: 0.5,
                    qualityScore: 0.5,
                    signals: ['concrete_update'],
                  }),
                },
              },
            ],
          });
        }

        if (url.startsWith('https://api.test-provider.example/')) {
          notifyPhase2InFlight();
          await phase2Gate;
          return new Response('Old key revoked / rate limited', {
            status: 429,
            headers: { 'retry-after': '300' },
          });
        }

        // Final Provider B (deepseek)
        observedProviderBAuth.push(auth);
        if (bodyText.includes('topSignal')) {
          return Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    headline: 'Fresh Provider B Digest',
                    summary: 'Grounded synthesis from Provider B.',
                    takeaways: ['Fresh Provider B takeaway.'],
                    themes: [
                      {
                        name: 'Fresh Systems',
                        summary: 'Provider B theme.',
                        articleIds: ['art-race-ok', 'art-race-err'],
                      },
                    ],
                    topSignal: [
                      {
                        articleId: 'art-race-ok',
                        reason: 'Fresh Provider B top story.',
                      },
                    ],
                    worthYourTime: [],
                    whatChanged: [],
                    uncertainty: [],
                  }),
                },
              },
            ],
          });
        }
        const isOkStory = bodyText.includes('Race OK Story');
        return Response.json({
          model: 'deepseek-chat',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: isOkStory
                    ? 'Fresh Provider B summary for OK'
                    : 'Fresh Provider B summary for Error',
                  topics: ['fresh-b'],
                  entities: [],
                  contentType: 'analysis',
                  relevanceScore: 0.92,
                  noveltyScore: 0.85,
                  qualityScore: 0.9,
                  signals: ['technical_depth'],
                }),
              },
            },
          ],
        });
      }),
    );

    // Phase 1: Start one in-flight AI enrichment job (200 OK) + one in-flight AI digest (200 OK) under Provider A (openrouter)
    const phase1WorkerPromise = runDueJobs({ now, maxJobs: 1 });
    const phase1DigestPromise = getWeeklyDigestArticles({
      now,
      windowDays: 7,
      forceRefresh: true,
    });

    await phase1AllInFlight;

    // Switch active config while Provider A 200 OK worker + digest are in flight
    expect(
      (
        await post({
          providerId: 'test-provider',
          modelId: 'test-model',
          config: { TEST_API_KEY: 'sk-interim' },
        })
      ).status,
    ).toBe(200);

    releasePhase1();
    await Promise.all([phase1WorkerPromise, phase1DigestPromise]);

    // Stale 200 OK article summary and digest were both discarded, and jobOk was requeued
    expect(
      db.prepare('SELECT COUNT(*) FROM article_ai_metadata').pluck().get(),
    ).toBe(0);
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
        )
        .get(),
    ).toBeUndefined();
    expect(getJob(jobOk.id)).toMatchObject({ status: 'queued', attempts: 0 });

    // Phase 2: Start one in-flight AI enrichment job (429) under test-provider, then switch to Provider B (deepseek) mid-flight
    const phase2WorkerPromise = runDueJobs({ now: now + 10, maxJobs: 1 });
    await phase2InFlight;

    const switchRes = await post({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: { DEEPSEEK_API_KEY: 'sk-provider-b' },
    });
    expect(switchRes.status).toBe(200);

    releasePhase2();
    await phase2WorkerPromise;

    // Verify Provider B active config & credentials remain completely intact while preserving prior saved provider rows as disabled
    const activeRows = db
      .prepare(
        'SELECT provider_id, model_id, custom_base_url, api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
      )
      .all() as Array<{
      provider_id: string;
      model_id: string;
      custom_base_url: string | null;
      api_key_encrypted: string;
      api_key_nonce: string;
    }>;
    expect(activeRows).toHaveLength(1);
    expect(
      db
        .prepare(
          'SELECT provider_id, enabled FROM provider_configs ORDER BY provider_id',
        )
        .all(),
    ).toEqual([
      { provider_id: 'deepseek', enabled: 1 },
      { provider_id: 'openrouter', enabled: 0 },
      { provider_id: 'test-provider', enabled: 0 },
    ]);
    expect(activeRows[0]).toMatchObject({
      provider_id: 'deepseek',
      model_id: 'deepseek-chat',
      custom_base_url: null,
    });
    expect(
      decryptProviderCredentials(
        activeRows[0]!.api_key_encrypted,
        activeRows[0]!.api_key_nonce,
      ),
    ).toEqual({ DEEPSEEK_API_KEY: 'sk-provider-b' });

    // Verify neither cooldown was set and no Provider A summary or digest cache was persisted
    expect(
      db
        .prepare(
          "SELECT key FROM app_settings WHERE key LIKE 'provider_cooldown_%'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          'SELECT article_id, analysis_status, summary FROM article_ai_metadata',
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'weekly_digest_cache'",
        )
        .get(),
    ).toBeUndefined();

    // Both interrupted jobs were requeued with attempts = 0 for immediate execution under Provider B
    expect(getJob(jobOk.id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(getJob(jobErr.id)).toMatchObject({ status: 'queued', attempts: 0 });

    // 4. Next worker tick and digest call enrich cleanly with Provider B
    const providerBBatch = await runDueJobs({
      now: Date.now() + 50,
      maxJobs: 2,
    });
    expect(providerBBatch).toMatchObject({ processed: 2, completed: 2 });

    const freshDigest = await getWeeklyDigestArticles({
      now: now + 5_000,
      windowDays: 7,
    });
    expect(freshDigest.cacheHit).toBe(false);
    expect(freshDigest.aiGenerated).toBe(true);
    expect(freshDigest.headline).toBe('Fresh Provider B Digest');

    expect(
      db
        .prepare(
          'SELECT article_id, analysis_status, summary FROM article_ai_metadata ORDER BY article_id',
        )
        .all(),
    ).toEqual([
      {
        article_id: 'art-race-err',
        analysis_status: 'ready',
        summary: 'Fresh Provider B summary for Error',
      },
      {
        article_id: 'art-race-ok',
        analysis_status: 'ready',
        summary: 'Fresh Provider B summary for OK',
      },
    ]);
    expect(
      observedProviderBAuth.every(
        (header) => header === 'Bearer sk-provider-b',
      ),
    ).toBe(true);
  });

  it('filters textless stale ready and skipped rows on retryFailed without starving failed jobs and includes interactive hide_on_open crawl upgrades', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const { recordPromptSnapshot } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const db = getDb();
    const now = Date.now();

    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('retry-batch-feed', 'https://example.com/retry-batch.xml', now, now);

    // Seed 30 newer textless stale ready rows and 30 newer textless skipped rows (> LIMIT 50 and > batch limit 25)
    for (let i = 0; i < 30; i += 1) {
      const readyId = `textless-ready-${i}`;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, 'retry-batch-feed', ?, ?, '', '<img src="https://example.com/p.jpg">', ?, ?, ?)`,
      ).run(
        readyId,
        `https://example.com/${readyId}`,
        `Image Only Ready ${i}`,
        now + i,
        now + i,
        now + i,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
         VALUES (?, ?, 'Preserved summary', 'ready', NULL, ?)`,
      ).run(`meta-${readyId}`, readyId, now + 10_000 + i);

      const skippedId = `textless-skipped-${i}`;
      db.prepare(
        `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
         VALUES (?, 'retry-batch-feed', ?, ?, '', '<div></div>', ?, ?, ?)`,
      ).run(
        skippedId,
        `https://example.com/${skippedId}`,
        `Empty Markup Skipped ${i}`,
        now + i,
        now + i,
        now + i,
      );
      db.prepare(
        `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, '', 'skipped', 'Article does not contain readable text', ?, ?)`,
      ).run(`meta-${skippedId}`, skippedId, now + 20_000 + i, now + 20_000 + i);
    }

    // Older legitimate failed row behind the 60 newer textless rows -> must NOT be starved
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-legit-failed', 'retry-batch-feed', 'https://example.com/legit-failed', 'Legitimate Failed Story', 'Readable summary', '<p>Readable body</p>', ?, ?, ?)`,
    ).run(now - 20_000, now - 20_000, now - 20_000);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-legit-failed', 'art-legit-failed', 'failed', '503 Service Unavailable', ?, ?)`,
    ).run(now - 20_000, now - 20_000);

    // Interactive hide_on_open crawl upgrade on a ready row with older processed_at -> retried as interactive
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-crawl-retry', 'retry-batch-feed', 'https://example.com/hoo-retry', 'HOO Crawl Retry', 'Short teaser', '<p>Full crawled publisher body loaded on open.</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now - 15_000, now - 15_000, now - 15_000);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-hoo-retry-open', 'art-hoo-crawl-retry', 'open', ?, '{}'),
         ('ui-hoo-retry-hide', 'art-hoo-crawl-retry', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now - 14_000, now - 14_000);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-hoo-crawl-retry', 'art-hoo-crawl-retry', 'Stale teaser summary', 'ready', ?, ?)`,
    ).run(now - 15_000, now - 15_000);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('crawl-hoo-retry', 'article_crawl', 'completed', ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-hoo-crawl-retry',
        feedId: 'retry-batch-feed',
      }),
      JSON.stringify({
        upgraded: true,
        status: 'upgraded',
        source: 'app_open',
      }),
      now - 10_000,
      now - 10_000,
    );

    // Unupgraded hide_on_open ready row -> skipped
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, hidden, saved, fetched_at, created_at, updated_at)
       VALUES ('art-hoo-settled', 'retry-batch-feed', 'https://example.com/hoo-settled', 'HOO Settled', 'Summary', '<p>Inline body</p>', 1, 1, 0, ?, ?, ?)`,
    ).run(now - 15_000, now - 15_000, now - 15_000);
    db.prepare(
      `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
       VALUES
         ('ui-hoo-settled-open', 'art-hoo-settled', 'open', ?, '{}'),
         ('ui-hoo-settled-hide', 'art-hoo-settled', 'hide', ?, '{"auto":true,"reason":"hide_on_open"}')`,
    ).run(now - 14_000, now - 14_000);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-hoo-settled', 'art-hoo-settled', 'Already accurate summary', 'ready', ?, ?)`,
    ).run(now - 12_000, now - 12_000);

    // Tracked bookmark with unchanged 1,600-char prefix and newer crawl -> skipped
    const prefix1700 =
      'Database storage engine WAL checkpoint throughput. '.repeat(35);
    const expandedTail = `<p>${prefix1700} Appendix beyond character 1700.</p>`;
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, saved, fetched_at, created_at, updated_at)
       VALUES ('art-1600-same-retry', 'retry-batch-feed', 'https://example.com/1600-same', 'WAL Study', 'Short summary', ?, 1, ?, ?, ?)`,
    ).run(expandedTail, now - 15_000, now - 15_000, now - 5_000);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, processed_at, created_at)
       VALUES ('meta-1600-same-retry', 'art-1600-same-retry', 'Valid 1600 summary', 'ready', ?, ?)`,
    ).run(now - 12_000, now - 12_000);
    recordPromptSnapshot(
      db,
      'art-1600-same-retry',
      {
        metadataId: 'meta-1600-same-retry',
        createdAt: now - 12_000,
        revision: 1,
        promptInput: normalizeArticlePromptInput({
          title: 'WAL Study',
          summary: 'Short summary',
          content: `<p>${prefix1700}</p>`,
        }),
        rankingInput: normalizeArticleRankingInput({
          title: 'WAL Study',
          summary: 'Short summary',
          aiSummary: 'Valid 1600 summary',
          content: `<p>${prefix1700}</p>`,
        }),
      },
      now - 12_000,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('crawl-1600-same', 'article_crawl', 'completed', ?, ?, ?, ?)`,
    ).run(
      JSON.stringify({
        articleId: 'art-1600-same-retry',
        feedId: 'retry-batch-feed',
      }),
      JSON.stringify({ upgraded: true, status: 'upgraded', source: 'manual' }),
      now - 5_000,
      now - 5_000,
    );

    const firstRetry = await post({ retryFailed: true });
    expect(firstRetry.status).toBe(200);
    expect(await firstRetry.json()).toEqual({
      success: true,
      queued: 2,
      limit: 25,
    });

    const queuedJobs = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId') AS article_id,
                COALESCE(json_extract(payload, '$.interactive'), 0) AS interactive
         FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'
         ORDER BY article_id`,
      )
      .all();
    expect(queuedJobs).toEqual([
      { article_id: 'art-hoo-crawl-retry', interactive: 1 },
      { article_id: 'art-legit-failed', interactive: 0 },
    ]);

    expect(
      db
        .prepare(
          'SELECT summary, analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-hoo-crawl-retry'),
    ).toEqual({
      summary: 'Stale teaser summary',
      analysis_status: 'ready',
      processed_at: null,
    });
    expect(
      db
        .prepare(
          'SELECT processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-hoo-settled'),
    ).toBe(now - 12_000);
    expect(
      db
        .prepare(
          'SELECT processed_at FROM article_ai_metadata WHERE article_id = ?',
        )
        .pluck()
        .get('art-1600-same-retry'),
    ).toBe(now - 12_000);

    // Second retryFailed call does not loop on any of the 60 textless rows
    const secondRetry = await post({ retryFailed: true });
    expect(secondRetry.status).toBe(200);
    expect(await secondRetry.json()).toEqual({
      success: true,
      queued: 0,
      limit: 25,
    });
  });

  it('accepts providerId custom with required base URL and model ID, optional loopback keys, and SSRF enforcement during registry outages', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const db = getDb();

    // Simulate models.dev outage
    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev'),
    );

    // Rejects custom provider without a base URL
    const missingUrl = await post({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      config: {},
    });
    expect(missingUrl.status).toBe(400);
    expect((await missingUrl.json()).error).toContain('base URL');

    // Rejects private LAN non-loopback URLs
    const lanRejected = await post({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://192.168.1.42:11434/v1',
    });
    expect(lanRejected.status).toBe(400);

    // Rejects public HTTPS URL without an API key
    const publicMissingKey = await post({
      providerId: 'custom',
      modelId: 'qwen2.5:7b',
      config: {},
      customBaseUrl: 'https://custom-llm.example/v1',
    });
    expect(publicMissingKey.status).toBe(400);
    expect((await publicMissingKey.json()).error).toContain('credential');

    // Accepts keyless loopback endpoint for custom provider
    const loopbackSave = await post({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://127.0.0.1:11434/v1/',
    });
    expect(loopbackSave.status).toBe(200);

    const getLoopback = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(getLoopback.aiConfigured).toBe(true);
    expect(getLoopback.configs).toEqual([
      expect.objectContaining({
        provider_id: 'custom',
        model_id: 'llama3.2:latest',
        custom_base_url: 'http://127.0.0.1:11434/v1',
        has_api_key: false,
        model_available: true,
      }),
    ]);

    // Accepts public HTTPS custom provider with API key even if another inactive row used the same URL
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('legacy-gw', 'openrouter', 'openrouter/auto', '', '', 'https://custom-llm.example/v1', 0, 1, 1)`,
    ).run();

    const publicSave = await post({
      providerId: 'custom',
      modelId: 'qwen2.5-coder:32b',
      config: { apiKey: 'sk-custom-secret-1234' },
      customBaseUrl: 'https://custom-llm.example/v1/',
    });
    expect(publicSave.status).toBe(200);

    const getPublic = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(getPublic.aiConfigured).toBe(true);
    expect(getPublic.configs).toEqual([
      expect.objectContaining({
        provider_id: 'custom',
        model_id: 'qwen2.5-coder:32b',
        custom_base_url: 'https://custom-llm.example/v1',
        has_api_key: true,
        model_available: true,
      }),
    ]);
    expect(JSON.stringify(getPublic)).not.toContain('sk-custom-secret-1234');
  });

  it('redacts legacy unredacted secrets in recentFailures analysis_error on GET /api/ai/config', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();
    const groqKey = ['gsk', 'legacyAnalysisKey98765'].join('_');
    const urlCreds = ['aiuser', 'aipass55'].join(':');

    db.prepare(
      'INSERT INTO feeds (id, url, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(
      'legacy-ai-feed',
      'https://example.com/rss',
      'AI Status Feed',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'legacy-ai-art',
      'legacy-ai-feed',
      'https://example.com/a1',
      'Legacy Failed Analysis',
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, 'failed', ?, ?, ?)`,
    ).run(
      'legacy-ai-meta',
      'legacy-ai-art',
      `Gateway HTTP 401 on https://${urlCreds}@gw.example/v1?auth=ai_q_tok with ${groqKey} and {"client_secret":"ai_json_cs"}`,
      now,
      now,
    );

    const res = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    const payload = await res.json();

    expect(payload.recentFailures).toHaveLength(1);
    expect(payload.recentFailures[0].analysis_error).toContain(
      'Gateway HTTP 401',
    );
    expect(payload.recentFailures[0].analysis_error).toContain('[REDACTED]');
    for (const secret of [
      'aiuser',
      'aipass55',
      'ai_q_tok',
      groqKey,
      'ai_json_cs',
    ]) {
      expect(payload.recentFailures[0].analysis_error).not.toContain(secret);
    }
  });

  it('rejects partial, cross-provider, and retryFailed requests with HTTP 409 when any stored provider_configs row fails decryption, preserves CLOUDFLARE_ACCOUNT_ID and single-secret verification, and resets cleanly on clear', async () => {
    const cryptoNode = await import('node:crypto');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      AI_SECRET_KEY_FINGERPRINT_SETTING,
      decryptProviderCredentials,
      getAiSecretKeyFingerprint,
    } = await import('#lib/server/ai/credentials.ts');
    const db = getDb();

    const post = (payload: Record<string, unknown>) =>
      POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);

    vi.mocked(getProvider).mockImplementation(async (id: string) => {
      if (id === 'cloudflare-workers-ai') {
        return {
          id,
          name: 'Cloudflare Workers AI',
          baseUrl: 'https://api.cloudflare.com/client/v4',
          requiredEnvVars: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
          models: [
            {
              id: '@cf/meta/llama-3.1-8b-instruct',
              name: 'Llama 3.1 8B',
              contextWindow: 32_000,
              inputPrice: 0,
              outputPrice: 0,
            },
            {
              id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
              name: 'Llama 3.3 70B',
              contextWindow: 64_000,
              inputPrice: 0,
              outputPrice: 0,
            },
          ],
        };
      }
      return defaultGetProvider(id);
    });

    const verifySingleSecretProviderRows = (secret: string): number => {
      const key = cryptoNode.default
        .createHash('sha256')
        .update(secret)
        .digest();
      const rows = db
        .prepare(
          `SELECT id, provider_id, api_key_encrypted, api_key_nonce
           FROM provider_configs
           WHERE COALESCE(api_key_encrypted, '') != ''
              OR COALESCE(api_key_nonce, '') != ''`,
        )
        .all() as Array<{
        id: string;
        provider_id: string;
        api_key_encrypted: string | null;
        api_key_nonce: string | null;
      }>;
      for (const row of rows) {
        const encrypted = String(row.api_key_encrypted ?? '');
        const nonceHex = String(row.api_key_nonce ?? '');
        const nonce = Buffer.from(nonceHex, 'hex');
        const authTag = Buffer.from(encrypted.slice(-32), 'hex');
        const ciphertext = encrypted.slice(0, -32);
        const decipher = cryptoNode.default.createDecipheriv(
          'aes-256-gcm',
          key,
          nonce,
        );
        decipher.setAuthTag(authTag);
        decipher.update(ciphertext, 'hex', 'utf8');
        decipher.final('utf8');
      }
      return rows.length;
    };

    const previousSecret = process.env.APP_SECRET;
    const secretA = 's'.repeat(32);
    const secretB = 't'.repeat(32);

    try {
      process.env.APP_SECRET = secretA;
      const expectedFpA = getAiSecretKeyFingerprint();

      // 1. Save Cloudflare multi-field credentials and also save OpenRouter so Cloudflare becomes disabled (enabled = 0)
      const saveCloudflare = await post({
        providerId: 'cloudflare-workers-ai',
        modelId: '@cf/meta/llama-3.1-8b-instruct',
        config: {
          CLOUDFLARE_ACCOUNT_ID: 'cf-account-preserved-123',
          CLOUDFLARE_API_TOKEN: 'cf-initial-token',
        },
      });
      expect(saveCloudflare.status).toBe(200);

      const saveOpenRouter = await post({
        providerId: 'openrouter',
        modelId: 'openrouter/auto',
        config: { OPENROUTER_API_KEY: 'or-initial-token' },
      });
      expect(saveOpenRouter.status).toBe(200);

      const storedFpA = db
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .pluck()
        .get(AI_SECRET_KEY_FINGERPRINT_SETTING) as string | undefined;
      expect(storedFpA).toBe(expectedFpA);
      expect(storedFpA).not.toContain(secretA);
      expect(verifySingleSecretProviderRows(secretA)).toBe(2);

      const snapshotBeforeMismatch = db
        .prepare(
          'SELECT id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, updated_at FROM provider_configs ORDER BY provider_id ASC',
        )
        .all();

      // 2. Simulate restored backup with mismatched APP_SECRET
      process.env.APP_SECRET = secretB;

      // Partial save rotating CLOUDFLARE_API_TOKEN must NOT drop CLOUDFLARE_ACCOUNT_ID or split keys
      const partialCloudflare = await post({
        providerId: 'cloudflare-workers-ai',
        modelId: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
        config: { CLOUDFLARE_API_TOKEN: 'cf-replacement-token' },
      });
      expect(partialCloudflare.status).toBe(409);
      const partialErr = (await partialCloudflare.json()).error as string;
      expect(partialErr).toContain('Restore APP_SECRET or clear');

      // Model-only save on active provider must also fail with 409
      const modelOnly = await post({
        providerId: 'openrouter',
        modelId: 'openrouter/auto',
        config: {},
      });
      expect(modelOnly.status).toBe(409);

      // Saving a brand-new provider while disabled rows remain unreadable must also fail with 409 (no split-key rows)
      const splitProvider = await post({
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        config: { DEEPSEEK_API_KEY: 'ds-new-secret-key' },
      });
      expect(splitProvider.status).toBe(409);

      // Even if active row is keyless, a disabled unreadable row still blocks saves with 409
      db.prepare(
        "UPDATE provider_configs SET api_key_encrypted = '', api_key_nonce = '', custom_base_url = 'http://127.0.0.1:11434/v1' WHERE provider_id = 'openrouter'",
      ).run();
      const disabledRowConflict = await post({
        providerId: 'openrouter',
        modelId: 'openrouter/auto',
        customBaseUrl: 'http://127.0.0.1:11434/v1',
        config: {},
      });
      expect(disabledRowConflict.status).toBe(409);

      // Restore exact pre-test OpenRouter ciphertext and verify retryFailed also returns actionable 409
      const origOpenRouter = snapshotBeforeMismatch.find(
        (r: unknown) =>
          (r as { provider_id: string }).provider_id === 'openrouter',
      ) as { api_key_encrypted: string; api_key_nonce: string };
      db.prepare(
        "UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, custom_base_url = NULL WHERE provider_id = 'openrouter'",
      ).run(origOpenRouter.api_key_encrypted, origOpenRouter.api_key_nonce);

      const retryDuringMismatch = await post({ retryFailed: true });
      expect(retryDuringMismatch.status).toBe(409);
      expect((await retryDuringMismatch.json()).error).toContain(
        'Restore APP_SECRET or clear',
      );

      // Neither CLOUDFLARE_ACCOUNT_ID nor disabled/active rows were mutated
      expect(
        db
          .prepare(
            'SELECT id, provider_id, model_id, api_key_encrypted, api_key_nonce, enabled, updated_at FROM provider_configs ORDER BY provider_id ASC',
          )
          .all(),
      ).toEqual(snapshotBeforeMismatch);

      // Restoring secretA proves all rows still pass docs/backup-restore.md single-secret verification and preserve CLOUDFLARE_ACCOUNT_ID
      process.env.APP_SECRET = secretA;
      expect(verifySingleSecretProviderRows(secretA)).toBe(2);
      const cfRow = db
        .prepare(
          "SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE provider_id = 'cloudflare-workers-ai'",
        )
        .get() as { api_key_encrypted: string; api_key_nonce: string };
      expect(
        decryptProviderCredentials(
          cfRow.api_key_encrypted,
          cfRow.api_key_nonce,
        ),
      ).toEqual({
        CLOUDFLARE_ACCOUNT_ID: 'cf-account-preserved-123',
        CLOUDFLARE_API_TOKEN: 'cf-initial-token',
      });

      // 3. Operator without original secretA clears saved settings under secretB and saves cleanly
      process.env.APP_SECRET = secretB;
      const expectedFpB = getAiSecretKeyFingerprint();
      const clearRes = await post({ clear: true });
      expect(clearRes.status).toBe(200);
      expect(await clearRes.json()).toEqual({ success: true, cleared: true });
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM provider_configs').get(),
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .get(AI_SECRET_KEY_FINGERPRINT_SETTING),
      ).toBeUndefined();

      const freshSaveUnderB = await post({
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        config: { DEEPSEEK_API_KEY: 'ds-fresh-after-clear' },
      });
      expect(freshSaveUnderB.status).toBe(200);
      expect(
        db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .pluck()
          .get(AI_SECRET_KEY_FINGERPRINT_SETTING),
      ).toBe(expectedFpB);
      expect(verifySingleSecretProviderRows(secretB)).toBe(1);
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });

  it('preserves ai_prompt_snapshots across { clear: true } and queues zero duplicate ai_process jobs when re-saving the same model or retrying unchanged post-crawl ready rows', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { recordPromptSnapshot, readPersistedPromptSnapshotForRow } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const { refillAiBackfillWave } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    const save1 = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-first-key' },
    });
    expect(save1.status).toBe(200);
    const rev1 = getAiConfigRevision(db);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(
      'feed-clear-keep',
      'https://example.com/clear-keep.xml',
      'Clear Keep',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, fetched_at, created_at, updated_at)
       VALUES ('art-clear-1', 'feed-clear-keep', 'https://example.com/ck1', 'Ready Story 1', '', '<p>Analyzed body one.</p>', 0, 1, 0, ?, ?, ?),
              ('art-clear-evicted', 'feed-clear-keep', 'https://example.com/ck2', 'Post-Crawl Unchanged Story', '', '<p>Analyzed body two.</p>', 0, 1, 0, ?, ?, ?)`,
    ).run(now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata
         (id, article_id, summary, analysis_status, provider_id, model_id, custom_base_url, processed_at, created_at)
       VALUES ('meta-ck-1', 'art-clear-1', 'Summary 1', 'ready', 'test-provider', 'test-model', '', ?, ?),
              ('meta-ck-2', 'art-clear-evicted', 'Summary 2', 'ready', 'test-provider', 'test-model', '', ?, ?)`,
    ).run(now, now, now, now);

    // Record snapshot for art-clear-1; simulate art-clear-evicted having an evicted snapshot + post-analysis unchanged crawl + historic failed ai_process job
    recordPromptSnapshot(
      db,
      'art-clear-1',
      {
        metadataId: 'meta-ck-1',
        createdAt: now,
        revision: rev1,
        promptInput: normalizeArticlePromptInput({
          title: 'Ready Story 1',
          summary: '',
          content: '<p>Analyzed body one.</p>',
        }),
        rankingInput: normalizeArticleRankingInput({
          title: 'Ready Story 1',
          summary: '',
          aiSummary: 'Summary 1',
          content: '<p>Analyzed body one.</p>',
        }),
        modelScope: {
          providerId: 'test-provider',
          modelId: 'test-model',
          customBaseUrl: '',
        },
        verifiedArticleUpdatedAt: now,
      },
      now,
    );
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
       VALUES ('crawl-ck-1', 'article_crawl', 'completed', ?, ?, ?, ?),
              ('crawl-ck-2', 'article_crawl', 'completed', ?, ?, ?, ?),
              ('old-fail-ck-2', 'ai_process', 'failed', ?, '{}', ?, ?)`,
    ).run(
      JSON.stringify({ articleId: 'art-clear-1', feedId: 'feed-clear-keep' }),
      JSON.stringify({ upgraded: true }),
      now + 100,
      now + 100,
      JSON.stringify({
        articleId: 'art-clear-evicted',
        feedId: 'feed-clear-keep',
      }),
      JSON.stringify({ upgraded: true, promptUnchanged: true }),
      now + 100,
      now + 100,
      JSON.stringify({
        articleId: 'art-clear-evicted',
        feedId: 'feed-clear-keep',
      }),
      now - 500,
      now - 500,
    );
    db.prepare("DELETE FROM jobs WHERE status = 'queued'").run();

    // POST { clear: true } preserves persisted prompt snapshots in app_settings and across hydration
    const { resetInMemoryPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const cleared = await post({ clear: true });
    expect(cleared.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM app_settings WHERE key = 'ai_prompt_snapshots' OR key LIKE 'ai_prompt_snapshots:delta:%'",
        )
        .pluck()
        .get(),
    ).toBeGreaterThan(0);
    resetInMemoryPromptSnapshots();
    expect(
      readPersistedPromptSnapshotForRow(db, 'art-clear-1', {
        metadataId: 'meta-ck-1',
        createdAt: now,
      }),
    ).not.toBeNull();

    // Re-saving the same model queues zero duplicate ai_process jobs
    const resaved = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-rotated-key' },
    });
    expect(resaved.status).toBe(200);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM jobs WHERE type = 'ai_process' AND status IN ('queued', 'processing')",
        )
        .pluck()
        .get(),
    ).toBe(0);
    expect(refillAiBackfillWave({ now: now + 500 })).toBe(0);

    // Explicit retryFailed and GET status also report 0 failed/stale jobs for unchanged post-crawl ready rows
    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({ queued: 0 });
    const statusJson = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(statusJson.aiJobCounts.failed).toBe(0);
  });

  it('resets failed and skipped metadata only for eligible readable articles on model or key updates and leaves zero paused, cleared, disliked, hidden, or read rows in analysisCounts.pending', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    const initial = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-initial-cfg' },
    });
    expect(initial.status).toBe(200);

    db.transaction(() => {
      db.prepare(
        `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
         VALUES ('cfg-feed-enabled', 'https://example.com/cfg-on.xml', 'Enabled Feed', 1, ?, ?),
                ('cfg-feed-paused', 'https://example.com/cfg-off.xml', 'Paused Feed', 0, ?, ?)`,
      ).run(now, now, now, now);

      const insArt = db.prepare(
        `INSERT INTO articles (
           id, feed_id, url, title, summary, content,
           read, saved, hidden, rejected, thumbs_down, cleared_at,
           fetched_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insMeta = db.prepare(
        `INSERT INTO article_ai_metadata (
           id, article_id, summary, analysis_status, analysis_error, processed_at, created_at
         ) VALUES (?, ?, '', ?, ?, ?, ?)`,
      );

      // Ineligible rows across paused, cleared, disliked, rejected, hidden, historical read, and textless stubs
      const ineligibleSeeds: Array<{
        id: string;
        feedId: string;
        summary: string;
        content: string;
        read: number;
        saved: number;
        hidden: number;
        rejected: number;
        thumbsDown: number;
        clearedAt: number | null;
        status: 'failed' | 'skipped' | 'pending';
        interaction?: { type: string; metadata: string };
      }> = [
        {
          id: 'inelig-paused-failed',
          feedId: 'cfg-feed-paused',
          summary: 'Readable',
          content: '<p>Readable paused failed</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'failed',
        },
        {
          id: 'inelig-paused-pending',
          feedId: 'cfg-feed-paused',
          summary: 'Readable',
          content: '<p>Readable paused pending</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'pending',
        },
        {
          id: 'inelig-cleared-failed',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Cleared failed</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: now - 1_000,
          status: 'failed',
        },
        {
          id: 'inelig-cleared-pending',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Cleared pending</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: now - 1_000,
          status: 'pending',
        },
        {
          id: 'inelig-disliked-skipped',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Disliked skipped</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 1,
          clearedAt: null,
          status: 'skipped',
        },
        {
          id: 'inelig-disliked-pending',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Disliked pending</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 1,
          clearedAt: null,
          status: 'pending',
        },
        {
          id: 'inelig-rejected-failed',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Rejected failed</p>',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 1,
          thumbsDown: 0,
          clearedAt: null,
          status: 'failed',
        },
        {
          id: 'inelig-hidden-manual-saved',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Saved manually hidden</p>',
          read: 0,
          saved: 1,
          hidden: 1,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'failed',
          interaction: { type: 'hide', metadata: '{}' },
        },
        {
          id: 'inelig-hidden-hoo-read',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Hide-on-open unsaved read</p>',
          read: 1,
          saved: 0,
          hidden: 1,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'failed',
          interaction: {
            type: 'hide',
            metadata: '{"auto":true,"reason":"hide_on_open"}',
          },
        },
        {
          id: 'inelig-hidden-pref-pending',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Preference model hidden</p>',
          read: 0,
          saved: 0,
          hidden: 1,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'pending',
          interaction: {
            type: 'hide',
            metadata: '{"auto":true,"reason":"preference_model"}',
          },
        },
        {
          id: 'inelig-read-failed',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Historical read failed</p>',
          read: 1,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'failed',
        },
        {
          id: 'inelig-read-skipped',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Historical read skipped</p>',
          read: 1,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'skipped',
        },
        {
          id: 'inelig-read-pending',
          feedId: 'cfg-feed-enabled',
          summary: 'Readable',
          content: '<p>Historical read pending</p>',
          read: 1,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'pending',
        },
        {
          id: 'inelig-textless-skipped',
          feedId: 'cfg-feed-enabled',
          summary: '',
          content: '<img src="https://example.com/only-image.jpg" />',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'skipped',
        },
        {
          id: 'inelig-textless-pending',
          feedId: 'cfg-feed-enabled',
          summary: '',
          content: '<img src="https://example.com/only-image-2.jpg" />',
          read: 0,
          saved: 0,
          hidden: 0,
          rejected: 0,
          thumbsDown: 0,
          clearedAt: null,
          status: 'pending',
        },
      ];

      for (const [idx, row] of ineligibleSeeds.entries()) {
        const ts = now - idx * 100;
        insArt.run(
          row.id,
          row.feedId,
          `https://example.com/${row.id}`,
          row.id,
          row.summary,
          row.content,
          row.read,
          row.saved,
          row.hidden,
          row.rejected,
          row.thumbsDown,
          row.clearedAt,
          ts,
          ts,
          ts,
        );
        insMeta.run(
          `meta-${row.id}`,
          row.id,
          row.status,
          row.status === 'failed' ? 'HTTP 503' : '',
          row.status === 'pending' ? null : ts,
          ts,
        );
        if (row.interaction) {
          db.prepare(
            `INSERT INTO user_interactions (id, article_id, interaction_type, timestamp, metadata)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(
            `ui-${row.id}`,
            row.id,
            row.interaction.type,
            ts,
            row.interaction.metadata,
          );
        }
      }

      // Eligible readable unread, saved, and permanent-truncation rows
      insArt.run(
        'elig-unread-failed',
        'cfg-feed-enabled',
        'https://example.com/euf',
        'Eligible Unread Failed',
        'Readable summary',
        '<p>Readable unread failed body</p>',
        0,
        0,
        0,
        0,
        0,
        null,
        now,
        now,
        now,
      );
      insMeta.run(
        'meta-euf',
        'elig-unread-failed',
        'failed',
        'HTTP 502',
        now,
        now,
      );

      insArt.run(
        'elig-unread-skipped',
        'cfg-feed-enabled',
        'https://example.com/eus',
        'Eligible Unread Skipped',
        'Readable summary',
        '<p>Readable unread skipped body</p>',
        0,
        0,
        0,
        0,
        0,
        null,
        now - 10,
        now - 10,
        now - 10,
      );
      insMeta.run(
        'meta-eus',
        'elig-unread-skipped',
        'skipped',
        '',
        now - 10,
        now - 10,
      );

      insArt.run(
        'elig-saved-read-failed',
        'cfg-feed-enabled',
        'https://example.com/esrf',
        'Eligible Saved Read Failed',
        'Readable summary',
        '<p>Readable saved bookmark body</p>',
        1,
        1,
        0,
        0,
        0,
        null,
        now - 20,
        now - 20,
        now - 20,
      );
      insMeta.run(
        'meta-esrf',
        'elig-saved-read-failed',
        'failed',
        'HTTP 500',
        now - 20,
        now - 20,
      );

      insArt.run(
        'elig-unread-trunc',
        'cfg-feed-enabled',
        'https://example.com/eut',
        'Eligible Unread Truncated',
        'Readable summary',
        '<p>Readable truncated body</p>',
        0,
        0,
        0,
        0,
        0,
        null,
        now - 30,
        now - 30,
        now - 30,
      );
      insMeta.run(
        'meta-eut',
        'elig-unread-trunc',
        'failed',
        'Truncated output token limit',
        now - 30,
        now - 30,
      );
      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, attempts, max_attempts, completed_at, created_at)
         VALUES ('job-eut-trunc', 'ai_process', 'failed', ?, '{"truncation":true}', 1, 3, ?, ?)`,
      ).run(
        JSON.stringify({
          articleId: 'elig-unread-trunc',
          feedId: 'cfg-feed-enabled',
        }),
        now - 30,
        now - 30,
      );
    })();

    // 1. Same-model credential rotation preserves truncation tombstones and leaves ZERO ineligible pending rows
    const keyRotateRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-rotated-cfg' },
    });
    expect(keyRotateRes.status).toBe(200);

    const pendingAfterKeyRotate = db
      .prepare(
        "SELECT article_id FROM article_ai_metadata WHERE analysis_status = 'pending' ORDER BY article_id",
      )
      .pluck()
      .all() as string[];
    expect(pendingAfterKeyRotate).toEqual([
      'elig-saved-read-failed',
      'elig-unread-failed',
      'elig-unread-skipped',
    ]);

    const statusAfterKeyRotate = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(statusAfterKeyRotate.analysisCounts.pending).toBe(3);

    // 2. Model switch also resets permanent truncation on eligible readable items, still leaving ZERO ineligible pending rows
    const modelSwitchRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model-v2',
      config: { TEST_API_KEY: 'sk-rotated-cfg' },
    });
    expect(modelSwitchRes.status).toBe(200);

    const pendingAfterModelSwitch = db
      .prepare(
        "SELECT article_id FROM article_ai_metadata WHERE analysis_status = 'pending' ORDER BY article_id",
      )
      .pluck()
      .all() as string[];
    expect(pendingAfterModelSwitch).toEqual([
      'elig-saved-read-failed',
      'elig-unread-failed',
      'elig-unread-skipped',
      'elig-unread-trunc',
    ]);

    const statusAfterModelSwitch = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(statusAfterModelSwitch.analysisCounts.pending).toBe(4);

    // 3. Once active AI jobs complete, analysisCounts.pending drops to 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          id: 'chatcmpl-cfg',
          model: 'test-model-v2',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Enriched summary after config update.',
                  topics: ['ai'],
                  entities: [],
                  contentType: 'news',
                  relevanceScore: 0.85,
                  noveltyScore: 0.7,
                  qualityScore: 0.8,
                  signals: ['primary_source'],
                  explanation: 'Completed cleanly.',
                }),
              },
            },
          ],
          usage: {
            prompt_tokens: 90,
            completion_tokens: 35,
            total_tokens: 125,
          },
        }),
      ),
    );

    await runDueJobs({ maxJobs: 10 });

    const finalStatus = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(finalStatus.analysisCounts.pending).toBe(0);
    expect(finalStatus.analysisCounts.ready).toBe(4);
  });

  it('reports failed ready refreshes in analysisCounts.failed and recentFailures with redacted <=500-char errors and clears diagnostics after retry succeeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { resetInMemoryPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { enqueueAiProcess, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    resetInMemoryPromptSnapshots();
    const db = getDb();
    const now = Date.now();

    const post = (payload: Record<string, unknown>) =>
      POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);

    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('diag-feed', 'https://diag.example/rss', 'Diagnostics Dispatch', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles
       (id, feed_id, url, title, summary, content, body_origin, fetched_at, created_at, updated_at)
       VALUES ('art-ready-diag', 'diag-feed', 'https://diag.example/post', 'Upgraded Ready Article', 'Teaser', '<p>Upgraded full crawled body.</p>', 'crawled', ?, ?, ?)`,
    ).run(now - 10_000, now - 10_000, now - 1_000);
    db.prepare(
      `INSERT INTO article_ai_metadata
       (id, article_id, summary, topics, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-ready-diag', 'art-ready-diag', 'Prior good summary', '["ai"]', 'ready', '', NULL, ?)`,
    ).run(now - 10_000);

    let shouldFail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (shouldFail) {
          return new Response(
            `HTTP 400 Invalid parameter with Bearer sk-live-supersecret1234567890abcdef ${'w'.repeat(550)}`,
            { status: 400 },
          );
        }
        return Response.json({
          model: 'test-model',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Refreshed full-text summary',
                  topics: ['ai', 'diagnostics'],
                  relevanceScore: 0.9,
                  qualityScore: 0.85,
                  noveltyScore: 0.7,
                }),
              },
            },
          ],
        });
      }),
    );

    enqueueAiProcess('art-ready-diag', { feedId: 'diag-feed', now });
    await runDueJobs({ now: now + 500, maxJobs: 2 });

    const diagBefore = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(diagBefore.analysisCounts.ready).toBe(1);
    expect(diagBefore.analysisCounts.failed).toBe(1);
    expect(diagBefore.aiJobCounts.failed).toBe(1);
    expect(diagBefore.recentFailures).toHaveLength(1);
    expect(diagBefore.recentFailures[0]).toMatchObject({
      article_id: 'art-ready-diag',
      title: 'Upgraded Ready Article',
      feed_title: 'Diagnostics Dispatch',
      analysis_status: 'failed',
      processed_at: now + 500,
    });
    expect(
      diagBefore.recentFailures[0].analysis_error.length,
    ).toBeLessThanOrEqual(500);
    expect(diagBefore.recentFailures[0].analysis_error).not.toContain(
      'sk-live-supersecret',
    );

    // Retry succeeds and clears failed counts and recentFailures
    shouldFail = false;

    const retryRes = await post({ retryFailed: true });
    expect(await retryRes.json()).toMatchObject({ success: true, queued: 1 });
    await runDueJobs({ now: now + 2_000, maxJobs: 2 });

    const diagAfter = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(diagAfter.analysisCounts.failed).toBe(0);
    expect(diagAfter.aiJobCounts.failed).toBe(0);
    expect(diagAfter.recentFailures).toEqual([]);
  });

  it('queues crawled ready rows (unread and saved, scoped and revision-bumped) across POST /api/ai/config, retryFailed, enqueueAiForEligibleArticles, and enqueueAiBackfill after switching AI models', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const { recordPromptSnapshot, resetInMemoryPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { enqueueAiBackfill, enqueueAiForEligibleArticles } =
      await import('#lib/server/feed/job-queue.ts');
    resetInMemoryPromptSnapshots();
    const db = getDb();
    const now = Date.now();

    const post = (payload: Record<string, unknown>) =>
      POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);

    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key-v1' },
    });

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('switch-feed', 'https://switch.example/rss', 'Switch Feed', 1, ?, ?)`,
    ).run(now, now);

    const prefix1700 = 'Compiler register allocation invariant check. '.repeat(
      40,
    );
    const upgradedBody = `<p>${prefix1700} Extended crawled appendix after character 1700.</p>`;

    const seedCrawledReady = (
      id: string,
      opts: {
        saved: number;
        read: number;
        scoped: boolean;
        truncated?: boolean;
      },
    ) => {
      db.prepare(
        `INSERT INTO articles
         (id, feed_id, url, title, summary, content, body_origin, read, saved, hidden, fetched_at, created_at, updated_at)
         VALUES (?, 'switch-feed', ?, ?, 'Short summary', ?, 'crawled', ?, ?, 0, ?, ?, ?)`,
      ).run(
        id,
        `https://switch.example/${id}`,
        `Title ${id}`,
        upgradedBody,
        opts.read,
        opts.saved,
        now - 20_000,
        now - 20_000,
        now - 2_000,
      );
      const processedAt = opts.truncated ? null : now - 15_000;
      const errText = opts.truncated
        ? 'Output limit reached during generation'
        : '';
      db.prepare(
        `INSERT INTO article_ai_metadata
         (id, article_id, summary, provider_id, model_id, analysis_status, analysis_error, processed_at, created_at)
         VALUES (?, ?, 'Model v1 summary', 'test-provider', 'test-model', 'ready', ?, ?, ?)`,
      ).run(`meta-${id}`, id, errText, processedAt, now - 15_000);

      recordPromptSnapshot(
        db,
        id,
        {
          metadataId: `meta-${id}`,
          createdAt: now - 15_000,
          revision: 1,
          modelScope: opts.scoped
            ? { providerId: 'test-provider', modelId: 'test-model' }
            : null,
          promptInput: normalizeArticlePromptInput({
            title: `Title ${id}`,
            summary: 'Short summary',
            content: `<p>${prefix1700}</p>`,
          }),
          rankingInput: normalizeArticleRankingInput({
            title: `Title ${id}`,
            summary: 'Short summary',
            aiSummary: 'Model v1 summary',
            content: `<p>${prefix1700}</p>`,
          }),
        },
        now - 15_000,
      );

      db.prepare(
        `INSERT INTO jobs (id, type, status, payload, result, completed_at, created_at)
         VALUES (?, 'article_crawl', 'completed', ?, ?, ?, ?)`,
      ).run(
        `crawl-${id}`,
        JSON.stringify({ articleId: id, feedId: 'switch-feed' }),
        JSON.stringify({ upgraded: true, status: 'upgraded', source: 'auto' }),
        now - 2_000,
        now - 2_000,
      );
    };

    seedCrawledReady('art-unread-scoped', { saved: 0, read: 0, scoped: true });
    seedCrawledReady('art-saved-scoped', { saved: 1, read: 1, scoped: true });
    seedCrawledReady('art-unread-unscoped', {
      saved: 0,
      read: 0,
      scoped: false,
    });
    seedCrawledReady('art-ready-truncated', {
      saved: 0,
      read: 0,
      scoped: true,
      truncated: true,
    });

    // Same-model credential rotation preserves permanent truncation tombstone on art-ready-truncated
    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key-rotated' },
    });
    expect(
      db
        .prepare(
          "SELECT analysis_error FROM article_ai_metadata WHERE article_id = 'art-ready-truncated'",
        )
        .pluck()
        .get(),
    ).toBe('Output limit reached during generation');
    db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();

    // 1) Switching AI model via POST /api/ai/config clears ready truncation error and queues all 4 crawled ready rows
    const switchRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model-v2',
      config: {},
    });
    expect(switchRes.status).toBe(200);

    const queuedOnSwitch = db
      .prepare(
        `SELECT json_extract(payload, '$.articleId')
         FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'
         ORDER BY 1`,
      )
      .pluck()
      .all();
    expect(queuedOnSwitch).toEqual([
      'art-ready-truncated',
      'art-saved-scoped',
      'art-unread-scoped',
      'art-unread-unscoped',
    ]);

    // Reset processed_at back to pre-crawl timestamp to test retryFailed, enqueueAiForEligibleArticles, and enqueueAiBackfill individually after model switch
    const resetCrawledReadyState = () => {
      db.prepare("DELETE FROM jobs WHERE type = 'ai_process'").run();
      db.prepare(
        `UPDATE article_ai_metadata
         SET processed_at = ?, analysis_error = ''
         WHERE article_id IN ('art-unread-scoped', 'art-saved-scoped', 'art-unread-unscoped')`,
      ).run(now - 15_000);
    };

    // 2) POST /api/ai/config { retryFailed: true } queues crawled ready rows after model switch
    resetCrawledReadyState();
    db.prepare(
      "UPDATE article_ai_metadata SET processed_at = ? WHERE article_id = 'art-ready-truncated'",
    ).run(now);
    const retryRes = await post({ retryFailed: true });
    expect(await retryRes.json()).toMatchObject({ success: true, queued: 3 });

    // 3) enqueueAiForEligibleArticles queues crawled ready rows after model switch
    resetCrawledReadyState();
    expect(
      enqueueAiForEligibleArticles(
        ['art-unread-scoped', 'art-saved-scoped', 'art-unread-unscoped'],
        { now: now + 5_000 },
      ),
    ).toBe(3);

    // 4) enqueueAiBackfill queues crawled ready rows after model switch
    resetCrawledReadyState();
    expect(enqueueAiBackfill({ now: now + 6_000, limit: 10 })).toBe(3);
  });

  it('allows manual retryFailed and executes retried jobs when ai_enabled is false and active credentials exist while keeping non-manual jobs paused', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    // Save valid provider config, then pause background AI
    const saveRes = await post({
      providerId: 'openai',
      modelId: 'test-model',
      config: { OPENAI_API_KEY: 'sk-paused-retry-test' },
      customBaseUrl: 'http://127.0.0.1:11434/v1',
      confirmCustomBaseUrl: true,
    });
    expect(saveRes.status).toBe(200);
    const pauseRes = await post({ enabled: false });
    expect(pauseRes.status).toBe(200);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-paused-retry', 'https://paused-retry.example/rss', 'Paused Retry Feed', 1, ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, published_at, fetched_at, created_at, updated_at)
       VALUES
         ('art-failed-manual', 'feed-paused-retry', 'https://paused-retry.example/1', 'Failed Story', 'Summary 1', '<p>Readable content for manual retry.</p>', ?, ?, ?, ?),
         ('art-bg-queued', 'feed-paused-retry', 'https://paused-retry.example/2', 'Background Story', 'Summary 2', '<p>Readable content for background job.</p>', ?, ?, ?, ?)`,
    ).run(now, now, now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, analysis_status, analysis_error, processed_at, created_at)
       VALUES ('meta-failed-manual', 'art-failed-manual', 'failed', 'Transient error', ?, ?)`,
    ).run(now - 5_000, now - 5_000);
    // Pre-existing non-manual background job should NOT run while ai_enabled = 'false'
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, attempts, max_attempts, created_at)
       VALUES ('job-bg-only', 'ai_process', 'queued', '{"articleId":"art-bg-queued","feedId":"feed-paused-retry"}', 0, 3, ?)`,
    ).run(now - 10_000);

    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({ success: true, queued: 1 });

    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: 'Recovered summary while background AI paused.',
                topics: ['Systems'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.8,
                noveltyScore: 0.7,
                qualityScore: 0.85,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Manual retry succeeded.',
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await runDueJobs({ now: now + 1_000, maxJobs: 5, types: ['ai_process'] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const manualMeta = db
      .prepare(
        'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-failed-manual') as {
      analysis_status: string;
      summary: string;
    };
    expect(manualMeta).toEqual({
      analysis_status: 'ready',
      summary: 'Recovered summary while background AI paused.',
    });

    const bgJob = db
      .prepare('SELECT status FROM jobs WHERE id = ?')
      .get('job-bg-only') as { status: string };
    expect(bgJob.status).toBe('queued');
  });

  it('filters ineligible read unsaved articles from retryFailed while preserving unread, saved, and interactively upgraded read articles', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { runDueJobs } = await import('#lib/server/feed/job-queue.ts');
    const { RECENT_AI_STALE_UPGRADE_WINDOW_MS } =
      await import('#lib/server/feed/enrichment-sql.ts');
    const db = getDb();
    const now = Date.now();
    const staleOldTs = now - RECENT_AI_STALE_UPGRADE_WINDOW_MS - 60_000;

    const saveRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'secret-key' },
    });
    expect(saveRes.status).toBe(200);

    db.prepare(
      `INSERT INTO feeds (id, url, title, enabled, created_at, updated_at)
       VALUES ('feed-read-filter', 'https://read-filter.example/rss', 'Read Filter Feed', 1, ?, ?)`,
    ).run(now, now);

    const insertArticle = db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, read, saved, hidden, published_at, fetched_at, created_at, updated_at)
       VALUES (?, 'feed-read-filter', ?, ?, 'Readable summary', '<p>Readable article body.</p>', ?, ?, 0, ?, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, analysis_status, analysis_error, processed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertJob = db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, completed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 3, ?, ?)`,
    );

    // 32 newer failed read, unsaved, non-hidden articles that would previously starve the 25-item batch.
    for (let i = 0; i < 32; i += 1) {
      const aid = `art-read-failed-${i}`;
      const ts = now - i * 1_000;
      insertArticle.run(
        aid,
        `https://read-filter.example/${aid}`,
        `Read Failed ${i}`,
        1,
        0,
        ts,
        ts,
        ts,
        ts,
      );
      insertMeta.run(
        `meta-${aid}`,
        aid,
        '',
        'failed',
        'HTTP 503',
        ts,
        ts - 100,
      );
      insertJob.run(
        `job-fail-${aid}`,
        'ai_process',
        'failed',
        JSON.stringify({ articleId: aid, feedId: 'feed-read-filter' }),
        '{}',
        'HTTP 503',
        ts,
        ts - 100,
      );
    }

    // Older failed unread unsaved article (eligible).
    const olderTs = now - 100_000;
    insertArticle.run(
      'art-unread-failed',
      'https://read-filter.example/unread-failed',
      'Unread Failed',
      0,
      0,
      olderTs,
      olderTs,
      olderTs,
      olderTs,
    );
    insertMeta.run(
      'meta-unread-failed',
      'art-unread-failed',
      '',
      'failed',
      'HTTP 503',
      olderTs,
      olderTs - 100,
    );

    // Older failed read saved article (eligible).
    insertArticle.run(
      'art-read-saved-failed',
      'https://read-filter.example/read-saved-failed',
      'Read Saved Failed',
      1,
      1,
      olderTs - 1_000,
      olderTs - 1_000,
      olderTs - 1_000,
      olderTs - 1_000,
    );
    insertMeta.run(
      'meta-read-saved-failed',
      'art-read-saved-failed',
      '',
      'failed',
      'HTTP 503',
      olderTs - 1_000,
      olderTs - 1_100,
    );

    // Read unsaved failed article WITH a completed interactive crawl upgrade (eligible with interactive: true).
    insertArticle.run(
      'art-read-interactive-failed',
      'https://read-filter.example/read-interactive-failed',
      'Read Interactive Failed',
      1,
      0,
      olderTs - 2_000,
      olderTs - 2_000,
      olderTs - 2_000,
      olderTs - 2_000,
    );
    insertMeta.run(
      'meta-read-interactive-failed',
      'art-read-interactive-failed',
      '',
      'failed',
      'HTTP 503',
      olderTs - 2_000,
      olderTs - 2_100,
    );
    insertJob.run(
      'job-crawl-read-interactive',
      'article_crawl',
      'completed',
      JSON.stringify({
        articleId: 'art-read-interactive-failed',
        feedId: 'feed-read-filter',
      }),
      JSON.stringify({ upgraded: true, source: 'manual' }),
      '',
      olderTs - 2_050,
      olderTs - 2_100,
    );

    // Stale >7-day read unsaved ready article with non-interactive crawl upgrade (must be excluded and keep processed_at).
    const staleReadyProcessedAt = staleOldTs - 10_000;
    insertArticle.run(
      'art-read-stale-ready',
      'https://read-filter.example/read-stale-ready',
      'Read Stale Ready',
      1,
      0,
      staleReadyProcessedAt,
      staleReadyProcessedAt,
      staleReadyProcessedAt,
      staleReadyProcessedAt,
    );
    insertMeta.run(
      'meta-read-stale-ready',
      'art-read-stale-ready',
      'Existing ready summary',
      'ready',
      '',
      staleReadyProcessedAt,
      staleReadyProcessedAt,
    );
    insertJob.run(
      'job-crawl-read-stale-bg',
      'article_crawl',
      'completed',
      JSON.stringify({
        articleId: 'art-read-stale-ready',
        feedId: 'feed-read-filter',
      }),
      JSON.stringify({ upgraded: true, source: 'background' }),
      '',
      staleOldTs,
      staleOldTs - 500,
    );

    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toMatchObject({ success: true, queued: 3 });

    const queuedJobs = db
      .prepare(
        `SELECT payload FROM jobs
         WHERE type = 'ai_process' AND status = 'queued'
         ORDER BY rowid ASC`,
      )
      .all() as Array<{ payload: string }>;
    const parsedPayloads = queuedJobs.map(
      (row) =>
        JSON.parse(row.payload) as {
          articleId: string;
          interactive?: boolean;
          manual?: boolean;
        },
    );

    expect(parsedPayloads.map((p) => p.articleId).sort()).toEqual([
      'art-read-interactive-failed',
      'art-read-saved-failed',
      'art-unread-failed',
    ]);

    const interactivePayload = parsedPayloads.find(
      (p) => p.articleId === 'art-read-interactive-failed',
    );
    expect(interactivePayload?.interactive).toBe(true);
    expect(interactivePayload?.manual).toBe(true);

    const savedPayload = parsedPayloads.find(
      (p) => p.articleId === 'art-read-saved-failed',
    );
    expect(savedPayload?.interactive).toBeUndefined();

    const unreadPayload = parsedPayloads.find(
      (p) => p.articleId === 'art-unread-failed',
    );
    expect(unreadPayload?.interactive).toBeUndefined();

    // Verify stale 7-day read ready row did NOT have processed_at cleared.
    const staleReadyRow = db
      .prepare(
        'SELECT analysis_status, processed_at FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-read-stale-ready') as {
      analysis_status: string;
      processed_at: number | null;
    };
    expect(staleReadyRow).toEqual({
      analysis_status: 'ready',
      processed_at: staleReadyProcessedAt,
    });

    // Verify the worker processes all 3 queued jobs (including the interactively upgraded read article) instead of skipping.
    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: 'Recovered retry summary.',
                topics: ['Tech'],
                entities: [],
                contentType: 'analysis',
                relevanceScore: 0.75,
                noveltyScore: 0.7,
                qualityScore: 0.8,
                likelyUserInterest: 'high',
                signals: [],
                explanation: 'Processed successfully.',
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await runDueJobs({ now: now + 1_000, maxJobs: 10, types: ['ai_process'] });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const interactiveMeta = db
      .prepare(
        'SELECT analysis_status, summary FROM article_ai_metadata WHERE article_id = ?',
      )
      .get('art-read-interactive-failed') as {
      analysis_status: string;
      summary: string;
    };
    expect(interactiveMeta).toEqual({
      analysis_status: 'ready',
      summary: 'Recovered retry summary.',
    });
  });

  it('rejects a stale confirmed replacement after another request saves credentials', async () => {
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const db = getDb();
    const post = (apiKey: string, replaceUnreadableCredentials = false) =>
      POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'openrouter',
            modelId: 'openrouter/auto',
            config: { OPENROUTER_API_KEY: apiKey },
            replaceUnreadableCredentials,
          }),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);

    const previousSecret = process.env.APP_SECRET;
    const enteredCatalog = Promise.withResolvers<void>();
    const releaseCatalog = Promise.withResolvers<void>();

    try {
      process.env.APP_SECRET = 'a'.repeat(32);
      expect((await post('old-test-key')).status).toBe(200);
      process.env.APP_SECRET = 'b'.repeat(32);
      vi.mocked(getProvider).mockImplementationOnce(async (id) => {
        enteredCatalog.resolve();
        await releaseCatalog.promise;
        return defaultGetProvider(id);
      });

      const stale = post('stale-test-key', true);
      await enteredCatalog.promise;
      try {
        expect((await post('winning-test-key', true)).status).toBe(200);
      } finally {
        releaseCatalog.resolve();
      }
      expect((await stale).status).toBe(409);

      const active = db
        .prepare(
          'SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
        )
        .get() as { api_key_encrypted: string; api_key_nonce: string };
      expect(
        decryptProviderCredentials(
          active.api_key_encrypted,
          active.api_key_nonce,
        ),
      ).toMatchObject({
        OPENROUTER_API_KEY: 'winning-test-key',
      });
    } finally {
      process.env.APP_SECRET = previousSecret;
    }
  });

  it('exposes unreadable state on GET /api/ai/config across active public, active loopback, and inactive rows and atomically replaces unreadable rows on confirmed POST', async () => {
    const cryptoNode = await import('node:crypto');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      AI_SECRET_KEY_FINGERPRINT_SETTING,
      decryptProviderCredentials,
      getAiSecretKeyFingerprint,
    } = await import('#lib/server/ai/credentials.ts');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { recordPromptSnapshot } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const { normalizeArticlePromptInput, normalizeArticleRankingInput } =
      await import('#lib/server/ai/prompts.ts');
    const db = getDb();

    const post = (payload: Record<string, unknown>) =>
      POST({
        request: new Request('http://localhost/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof POST>[0]);

    const get = () =>
      GET({
        locals: { sessionId: 'test-session' },
      } as Parameters<typeof GET>[0]);

    vi.mocked(getProvider).mockImplementation(async (id: string) => {
      if (id === 'cloudflare-workers-ai') {
        return {
          id,
          name: 'Cloudflare Workers AI',
          baseUrl: 'https://api.cloudflare.com/client/v4',
          requiredEnvVars: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
          models: [
            {
              id: '@cf/meta/llama-3.1-8b-instruct',
              name: 'Llama 3.1 8B',
              contextWindow: 32_000,
              inputPrice: 0,
              outputPrice: 0,
            },
          ],
        };
      }
      return defaultGetProvider(id);
    });

    const verifySingleSecretProviderRows = (secret: string): number => {
      const key = cryptoNode.default
        .createHash('sha256')
        .update(secret)
        .digest();
      const rows = db
        .prepare(
          `SELECT id, provider_id, api_key_encrypted, api_key_nonce
           FROM provider_configs
           WHERE COALESCE(api_key_encrypted, '') != ''
              OR COALESCE(api_key_nonce, '') != ''`,
        )
        .all() as Array<{
        id: string;
        provider_id: string;
        api_key_encrypted: string | null;
        api_key_nonce: string | null;
      }>;
      for (const row of rows) {
        const encrypted = String(row.api_key_encrypted ?? '');
        const nonceHex = String(row.api_key_nonce ?? '');
        const nonce = Buffer.from(nonceHex, 'hex');
        const authTag = Buffer.from(encrypted.slice(-32), 'hex');
        const ciphertext = encrypted.slice(0, -32);
        const decipher = cryptoNode.default.createDecipheriv(
          'aes-256-gcm',
          key,
          nonce,
        );
        decipher.setAuthTag(authTag);
        decipher.update(ciphertext, 'hex', 'utf8');
        decipher.final('utf8');
      }
      return rows.length;
    };

    const previousSecret = process.env.APP_SECRET;
    const secretA = 'a'.repeat(32);
    const secretB = 'b'.repeat(32);
    const secretC = 'c'.repeat(32);

    try {
      process.env.APP_SECRET = secretA;

      // Save Cloudflare (will become inactive) and OpenRouter (active public) under secretA
      expect(
        (
          await post({
            providerId: 'cloudflare-workers-ai',
            modelId: '@cf/meta/llama-3.1-8b-instruct',
            config: {
              CLOUDFLARE_ACCOUNT_ID: 'cf-acc-a',
              CLOUDFLARE_API_TOKEN: 'cf-tok-a',
            },
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await post({
            providerId: 'openrouter',
            modelId: 'openrouter/auto',
            config: { OPENROUTER_API_KEY: 'or-key-a' },
          })
        ).status,
      ).toBe(200);

      // Seed a persisted prompt snapshot and stale cooldown fingerprint
      db.prepare(
        `INSERT INTO feeds (id, url, title, created_at, updated_at)
         VALUES ('feed-unreadable', 'https://example.com/feed.xml', 'Example', 1, 1)`,
      ).run();
      db.prepare(
        `INSERT INTO articles (id, feed_id, guid, url, title, content, fetched_at, created_at, updated_at)
         VALUES ('art-unreadable', 'feed-unreadable', 'guid-u', 'https://example.com/u', 'Article', 'Body text', 1, 1, 1)`,
      ).run();
      recordPromptSnapshot(db, 'art-unreadable', {
        metadataId: 'meta-unreadable-1',
        createdAt: 1,
        revision: getAiConfigRevision(db),
        promptInput: normalizeArticlePromptInput({
          title: 'Article',
          author: null,
          content: 'Body text',
          summary: null,
        }),
        rankingInput: normalizeArticleRankingInput({
          title: 'Article',
          author: null,
          content: 'Body text',
          summary: null,
        }),
      });
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('provider_cooldown_ai_process_secret_fingerprint', 'stale-fp', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(Date.now());

      // Rotate to secretB -> both active public and inactive rows are unreadable
      process.env.APP_SECRET = secretB;
      const expectedFpB = getAiSecretKeyFingerprint();

      // Scenario 1: Active public unreadable + inactive unreadable
      const getPublicUnreadable = await (await get()).json();
      expect(getPublicUnreadable.hasUnreadableCredentials).toBe(true);
      expect(getPublicUnreadable.unreadableProviderIds).toEqual(
        expect.arrayContaining(['openrouter', 'cloudflare-workers-ai']),
      );
      expect(getPublicUnreadable.aiConfigured).toBe(false);
      expect(getPublicUnreadable.configs[0]).toMatchObject({
        provider_id: 'openrouter',
        has_api_key: false,
        credentials_unreadable: true,
      });
      expect(getPublicUnreadable.savedProviders).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider_id: 'openrouter',
            credentials_unreadable: true,
          }),
          expect.objectContaining({
            provider_id: 'cloudflare-workers-ai',
            credentials_unreadable: true,
          }),
        ]),
      );

      // Scenario 2: Active loopback row with unreadable ciphertext
      db.prepare(
        "UPDATE provider_configs SET custom_base_url = 'http://127.0.0.1:11434/v1' WHERE provider_id = 'openrouter'",
      ).run();
      const getLoopbackUnreadable = await (await get()).json();
      expect(getLoopbackUnreadable.hasUnreadableCredentials).toBe(true);
      expect(getLoopbackUnreadable.aiConfigured).toBe(false);
      expect(getLoopbackUnreadable.configs[0]).toMatchObject({
        provider_id: 'openrouter',
        custom_base_url: 'http://127.0.0.1:11434/v1',
        credentials_unreadable: true,
      });

      // Scenario 3: Active keyless loopback row is readable, while inactive Cloudflare row is unreadable
      db.prepare(
        "UPDATE provider_configs SET api_key_encrypted = '', api_key_nonce = '' WHERE provider_id = 'openrouter'",
      ).run();
      const getInactiveOnlyUnreadable = await (await get()).json();
      expect(getInactiveOnlyUnreadable.hasUnreadableCredentials).toBe(true);
      expect(getInactiveOnlyUnreadable.unreadableProviderIds).toEqual([
        'cloudflare-workers-ai',
      ]);
      expect(getInactiveOnlyUnreadable.aiConfigured).toBe(true);
      expect(getInactiveOnlyUnreadable.configs[0]).toMatchObject({
        provider_id: 'openrouter',
        credentials_unreadable: false,
      });
      expect(getInactiveOnlyUnreadable.savedProviders).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider_id: 'openrouter',
            credentials_unreadable: false,
          }),
          expect.objectContaining({
            provider_id: 'cloudflare-workers-ai',
            credentials_unreadable: true,
          }),
        ]),
      );

      // Default POST without replaceUnreadableCredentials still returns 409
      const unconfirmedLoopback = await post({
        providerId: 'openrouter',
        modelId: 'openrouter/auto',
        customBaseUrl: 'http://127.0.0.1:11434/v1',
        config: {},
      });
      expect(unconfirmedLoopback.status).toBe(409);

      // Confirmed replaceUnreadableCredentials with incomplete multi-field credentials returns 400 without mutating DB
      const incompleteCloudflare = await post({
        providerId: 'cloudflare-workers-ai',
        modelId: '@cf/meta/llama-3.1-8b-instruct',
        config: { CLOUDFLARE_API_TOKEN: 'cf-tok-b' },
        replaceUnreadableCredentials: true,
      });
      expect(incompleteCloudflare.status).toBe(400);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_settings WHERE key = 'ai_prompt_snapshots' OR key LIKE 'ai_prompt_snapshots:delta:%'",
          )
          .pluck()
          .get(),
      ).toBeGreaterThan(0);

      // Confirmed replaceUnreadableCredentials on active loopback purges inactive unreadable row atomically
      const revBeforeLoopbackReplace = getAiConfigRevision(db);
      const confirmedLoopbackReplace = await post({
        providerId: 'openrouter',
        modelId: 'openrouter/auto',
        customBaseUrl: 'http://127.0.0.1:11434/v1',
        config: {},
        replaceUnreadableCredentials: true,
      });
      expect(confirmedLoopbackReplace.status).toBe(200);
      expect(getAiConfigRevision(db)).toBeGreaterThan(revBeforeLoopbackReplace);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_settings WHERE key = 'ai_prompt_snapshots' OR key LIKE 'ai_prompt_snapshots:delta:%'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db.prepare('SELECT provider_id FROM provider_configs').pluck().all(),
      ).toEqual(['openrouter']);
      expect(
        db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .pluck()
          .get(AI_SECRET_KEY_FINGERPRINT_SETTING),
      ).toBe(expectedFpB);
      expect(
        db
          .prepare(
            "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_process_secret_fingerprint'",
          )
          .get(),
      ).toBeUndefined();

      const getAfterLoopbackReplace = await (await get()).json();
      expect(getAfterLoopbackReplace.hasUnreadableCredentials).toBe(false);
      expect(getAfterLoopbackReplace.unreadableProviderIds).toEqual([]);

      // Now save Cloudflare under secretB, rotate to secretC, and atomically replace active unreadable multi-field provider
      expect(
        (
          await post({
            providerId: 'cloudflare-workers-ai',
            modelId: '@cf/meta/llama-3.1-8b-instruct',
            config: {
              CLOUDFLARE_ACCOUNT_ID: 'cf-acc-b',
              CLOUDFLARE_API_TOKEN: 'cf-tok-b',
            },
          })
        ).status,
      ).toBe(200);
      recordPromptSnapshot(db, 'art-unreadable', {
        metadataId: 'meta-unreadable-2',
        createdAt: 2,
        revision: getAiConfigRevision(db),
        promptInput: normalizeArticlePromptInput({
          title: 'Article',
          author: null,
          content: 'Body text 2',
          summary: null,
        }),
        rankingInput: normalizeArticleRankingInput({
          title: 'Article',
          author: null,
          content: 'Body text 2',
          summary: null,
        }),
      });

      process.env.APP_SECRET = secretC;
      const expectedFpC = getAiSecretKeyFingerprint();
      const revBeforePublicReplace = getAiConfigRevision(db);

      const confirmedPublicReplace = await post({
        providerId: 'cloudflare-workers-ai',
        modelId: '@cf/meta/llama-3.1-8b-instruct',
        config: {
          CLOUDFLARE_ACCOUNT_ID: 'cf-acc-c',
          CLOUDFLARE_API_TOKEN: 'cf-tok-c',
        },
        replaceUnreadableCredentials: true,
      });
      expect(confirmedPublicReplace.status).toBe(200);
      expect(getAiConfigRevision(db)).toBeGreaterThan(revBeforePublicReplace);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM app_settings WHERE key = 'ai_prompt_snapshots' OR key LIKE 'ai_prompt_snapshots:delta:%'",
          )
          .pluck()
          .get(),
      ).toBe(0);
      expect(
        db
          .prepare('SELECT value FROM app_settings WHERE key = ?')
          .pluck()
          .get(AI_SECRET_KEY_FINGERPRINT_SETTING),
      ).toBe(expectedFpC);
      expect(verifySingleSecretProviderRows(secretC)).toBe(1);

      const cfRow = db
        .prepare(
          "SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE provider_id = 'cloudflare-workers-ai'",
        )
        .get() as { api_key_encrypted: string; api_key_nonce: string };
      expect(
        decryptProviderCredentials(
          cfRow.api_key_encrypted,
          cfRow.api_key_nonce,
        ),
      ).toEqual({
        CLOUDFLARE_ACCOUNT_ID: 'cf-acc-c',
        CLOUDFLARE_API_TOKEN: 'cf-tok-c',
      });

      const getAfterPublicReplace = await (await get()).json();
      expect(getAfterPublicReplace.hasUnreadableCredentials).toBe(false);
      expect(getAfterPublicReplace.unreadableProviderIds).toEqual([]);
      expect(getAfterPublicReplace.aiConfigured).toBe(true);
      expect(getAfterPublicReplace.configs[0]).toMatchObject({
        provider_id: 'cloudflare-workers-ai',
        has_api_key: true,
        credentials_unreadable: false,
      });
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });

  it('keeps GET aiCooldownUntil null during provider_cooldown_ai_digest and clears digest cooldown on save and clear branches', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const {
      AI_DIGEST_COOLDOWN_TYPE,
      getProviderCooldown,
      setProviderCooldown,
    } = await import('#lib/server/feed/job-queue.ts');
    const { GET, POST } = await import('./+server');
    const db = getDb();
    const now = Date.now();

    // 1. Clearing when no provider_configs exist still deletes provider_cooldown_ai_digest
    setProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, now + 15 * 60 * 1000, now);
    expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(
      now + 15 * 60 * 1000,
    );

    const emptyClearRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      }),
    } as never);
    expect(emptyClearRes.status).toBe(200);
    expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(0);

    // 2. Save a provider config, set digest cooldown, and confirm GET reports aiCooldownUntil: null
    const saveRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'custom',
          modelId: 'llama3.2',
          customBaseUrl: 'http://127.0.0.1:11434/v1',
          config: {},
        }),
      }),
    } as never);
    expect(saveRes.status).toBe(200);

    setProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, now + 15 * 60 * 1000, now);
    const getRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(getRes.status).toBe(200);
    expect(
      ((await getRes.json()) as { aiCooldownUntil: number | null })
        .aiCooldownUntil,
    ).toBeNull();

    // 3. Re-saving unchanged config clears provider_cooldown_ai_digest
    const unchangedSaveRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'custom',
          modelId: 'llama3.2',
          customBaseUrl: 'http://127.0.0.1:11434/v1',
          config: {},
        }),
      }),
    } as never);
    expect(unchangedSaveRes.status).toBe(200);
    expect(getProviderCooldown(AI_DIGEST_COOLDOWN_TYPE, db, now)).toBe(0);
  });

  it('persists and validates preferredReadingLanguage in app_settings via GET and POST /api/ai/config', async () => {
    const initialRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(initialRes.status).toBe(200);
    expect(
      ((await initialRes.json()) as { preferredReadingLanguage: string })
        .preferredReadingLanguage,
    ).toBe('en');

    const invalidRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredReadingLanguage: 'not a tag!' }),
      }),
    } as never);
    expect(invalidRes.status).toBe(400);

    const saveRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredReadingLanguage: 'zh-hans' }),
      }),
    } as never);
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toEqual({
      success: true,
      preferredReadingLanguage: 'zh-Hans',
    });

    const afterRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(afterRes.status).toBe(200);
    expect(
      ((await afterRes.json()) as { preferredReadingLanguage: string })
        .preferredReadingLanguage,
    ).toBe('zh-Hans');
  });

  it('persists catalog provider metadata on save, reuses it during outages for GET and retryFailed, returns 503 from retryFailed without fallback, and clears snapshot on clear', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { AI_PROVIDER_CATALOG_SNAPSHOT_SETTING } =
      await import('#lib/server/ai/runtime.ts');
    const { GET, POST } = await import('./+server');
    const db = getDb();

    // 1. Save catalog provider while models.dev is reachable -> persists snapshot
    const saveRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-catalog-outage-test' },
    });
    expect(saveRes.status).toBe(200);

    const savedSnapshotRow = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING) as
      { value: string } | undefined;
    expect(savedSnapshotRow).toBeDefined();
    expect(JSON.parse(savedSnapshotRow!.value)).toMatchObject({
      provider_id: 'test-provider',
      baseUrl: 'https://api.test-provider.example/v1',
      requiredEnvVars: ['TEST_API_KEY'],
    });

    // 2. During models.dev outage with persisted snapshot: GET reports model_available=true and retryFailed succeeds
    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );

    const outageGetRes = await GET({
      locals: { sessionId: 'sess-1' },
    } as never);
    expect(outageGetRes.status).toBe(200);
    const outageGetBody = (await outageGetRes.json()) as {
      aiConfigured: boolean;
      configs: Array<{ model_available: boolean }>;
    };
    expect(outageGetBody.aiConfigured).toBe(true);
    expect(outageGetBody.configs[0]?.model_available).toBe(true);

    const retryWithFallbackRes = await post({ retryFailed: true });
    expect(retryWithFallbackRes.status).toBe(200);

    // 3. Without persisted snapshot during outage: retryFailed returns HTTP 503 with retryable: true
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(
      AI_PROVIDER_CATALOG_SNAPSHOT_SETTING,
    );
    const retryWithoutFallbackRes = await post({ retryFailed: true });
    expect(retryWithoutFallbackRes.status).toBe(503);
    expect(await retryWithoutFallbackRes.json()).toMatchObject({
      retryable: true,
    });

    // 4. Clearing config removes any persisted snapshot
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`,
    ).run(
      AI_PROVIDER_CATALOG_SNAPSHOT_SETTING,
      savedSnapshotRow!.value,
      Date.now(),
    );
    const clearRes = await POST({
      locals: { sessionId: 'sess-1' },
      request: new Request('http://localhost/api/ai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      }),
    } as never);
    expect(clearRes.status).toBe(200);
    const afterClearSnapshot = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING);
    expect(afterClearSnapshot).toBeUndefined();
  });

  it('preserves named credential keys and existing persisted snapshot when saving during a models.dev outage', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { AI_PROVIDER_CATALOG_SNAPSHOT_SETTING } =
      await import('#lib/server/ai/runtime.ts');
    const db = getDb();

    // 1. Initial save while models.dev is reachable persists snapshot with requiredEnvVars=['TEST_API_KEY']
    const initialRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-initial-key' },
    });
    expect(initialRes.status).toBe(200);

    const snapshotBeforeOutage = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING) as
      { value: string } | undefined;
    expect(snapshotBeforeOutage).toBeDefined();

    // 2. Rotate key via generic apiKey during a models.dev outage -> stored under TEST_API_KEY, snapshot preserved
    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );

    const outageSaveRes = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { apiKey: 'sk-rotated-during-outage' },
    });
    expect(outageSaveRes.status).toBe(200);

    const savedRow = db
      .prepare(
        'SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE provider_id = ? AND enabled = 1',
      )
      .get('test-provider') as {
      api_key_encrypted: string | null;
      api_key_nonce: string | null;
    };
    expect(
      decryptProviderCredentials(
        savedRow.api_key_encrypted,
        savedRow.api_key_nonce,
      ),
    ).toEqual({ TEST_API_KEY: 'sk-rotated-during-outage' });

    const snapshotAfterOutage = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING) as
      { value: string } | undefined;
    expect(snapshotAfterOutage?.value).toBe(snapshotBeforeOutage?.value);
  });
});
