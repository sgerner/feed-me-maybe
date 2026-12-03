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
  defaultGetProvider: async (id: string) =>
    id === 'test-provider'
      ? {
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
        }
      : undefined,
}));

vi.mock('#lib/server/ai/models-dev.ts', () => ({
  getProvider: vi.fn(defaultGetProvider),
}));

vi.mock('#lib/server/network.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/network.ts')>();
  return {
    ...actual,
    assertPublicNetworkUrl: vi.fn(async (value: string) => new URL(value)),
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
        "DELETE FROM app_settings WHERE key IN ('ai_enabled', 'provider_cooldown_ai_process')",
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

  it('accepts a custom model ID only with a validated custom endpoint', async () => {
    const response = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { TEST_API_KEY: 'secret-key' },
      customBaseUrl: 'https://public.example/v1',
    });
    expect(response.status).toBe(200);

    const { getDb } = await import('#lib/server/db/index.ts');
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

    // Rejects arbitrary http://, query strings, and fragments, while normalizing trailing slashes and allowing loopback http://
    for (const badBaseUrl of [
      'http://public.example/v1',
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

    const loopback = await post({
      providerId: 'test-provider',
      modelId: 'local-llama:8b',
      config: { TEST_API_KEY: 'secret-key' },
      customBaseUrl: 'http://127.0.0.1:11434/v1/',
    });
    expect(loopback.status).toBe(200);
    expect(
      getDb()
        .prepare(
          'SELECT custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({ custom_base_url: 'http://127.0.0.1:11434/v1' });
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
    ).toEqual({ apiKey: 'sk-rotated-during-outage' });
  });

  it('advances ai_config_revision on active provider/model changes, preserves ready summaries while backfilling unanalyzed articles, and requeues mid-flight stale worker jobs with attempts = 0', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const { runDueJobs, enqueueAiProcess } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'true', ?)",
    ).run(now);
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, enabled, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    ).run('inactive-other', 'other-provider', 'other-model', now, now);

    db.prepare(
      'INSERT INTO feeds (id, url, title, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run('rev-feed', 'https://rev.example/rss', 'Revision Feed', now, now);

    db.prepare(
      `INSERT INTO articles (id, feed_id, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES ('art-already-ready', 'rev-feed', 'https://rev.example/ready', 'Ready Story', 'Summary.', '<p>Already analyzed body.</p>', ?, ?, ?),
              ('art-inflight', 'rev-feed', 'https://rev.example/inflight', 'Inflight Story', 'Summary.', '<p>Body analyzed across config switch.</p>', ?, ?, ?)`,
    ).run(now, now, now, now, now, now);
    db.prepare(
      `INSERT INTO article_ai_metadata (id, article_id, summary, topics, ai_relevance_score, analysis_status, processed_at, created_at)
       VALUES ('meta-already-ready', 'art-already-ready', 'Preserved v1 ready summary.', '["ai"]', 0.9, 'ready', ?, ?)`,
    ).run(now - 5_000, now - 5_000);

    const revBefore = getAiConfigRevision(db);
    const savedV1 = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-v1' },
    });
    expect(savedV1.status).toBe(200);
    const revV1 = getAiConfigRevision(db);
    expect(revV1).toBe(revBefore + 1);

    // Inactive row for another provider is preserved, and already-ready article is NOT re-queued
    expect(
      db
        .prepare(
          "SELECT enabled FROM provider_configs WHERE id = 'inactive-other'",
        )
        .get(),
    ).toEqual({ enabled: 0 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM jobs WHERE type = 'ai_process' AND json_extract(payload, '$.articleId') = 'art-already-ready'",
        )
        .get(),
    ).toEqual({ count: 0 });

    const inflightJob = enqueueAiProcess('art-inflight', {
      feedId: 'rev-feed',
      now,
    });
    expect(inflightJob).not.toBeNull();

    let switchedMidFlight = false;
    const seenModels: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body || '{}')) as {
          model?: string;
        };
        seenModels.push(parsed.model || '');
        if (!switchedMidFlight) {
          switchedMidFlight = true;
          const savedV2 = await post({
            providerId: 'test-provider',
            modelId: 'test-model-v2',
            config: {},
          });
          expect(savedV2.status).toBe(200);
        }
        const summaryText =
          parsed.model === 'test-model-v2'
            ? 'Fresh v2 summary'
            : 'Stale v1 summary that must be discarded';
        return Response.json({
          id: 'cmpl-rev',
          model: parsed.model,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: summaryText,
                  topics: ['revision'],
                  entities: [],
                  contentType: 'analysis',
                  signals: ['primary_source'],
                  relevanceScore: 0.85,
                  noveltyScore: 0.8,
                  qualityScore: 0.85,
                }),
              },
            },
          ],
        });
      }),
    );

    const runStart = Date.now() + 500;
    const firstRun = await runDueJobs({ now: runStart, maxJobs: 1 });
    expect(firstRun).toMatchObject({
      processed: 1,
      completed: 0,
      retried: 1,
      failed: 0,
    });
    expect(getAiConfigRevision(db)).toBe(revV1 + 1);

    // Stale v1 output was NOT committed, and the job was requeued with attempts = 0
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM article_ai_metadata WHERE article_id = 'art-inflight'",
        )
        .get(),
    ).toEqual({ count: 0 });
    expect(
      db
        .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
        .get(inflightJob!.id),
    ).toEqual({ status: 'queued', attempts: 0 });

    // Next worker run completes cleanly with test-model-v2 while Ready Story stays untouched
    const secondRun = await runDueJobs({ now: Date.now() + 1_000, maxJobs: 2 });
    expect(secondRun.completed).toBe(1);
    expect(seenModels).toEqual(['test-model', 'test-model-v2']);
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-inflight'),
    ).toEqual({
      summary: 'Fresh v2 summary',
      analysis_status: 'ready',
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('art-already-ready'),
    ).toEqual({
      summary: 'Preserved v1 ready summary.',
      analysis_status: 'ready',
    });
  });
});
