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
        baseUrl: 'https://8.8.8.8/v1',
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
    if (id === 'generic-provider') {
      return {
        id,
        name: 'Generic Provider',
        baseUrl: 'https://1.0.0.1/v1',
        requiredEnvVars: [],
        models: [
          {
            id: 'generic-model',
            name: 'Generic Model',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
          },
        ],
      };
    }
    if (id === 'multi-field') {
      return {
        id,
        name: 'Multi Field',
        baseUrl: 'https://8.8.4.4/v1',
        requiredEnvVars: ['PRIMARY_API_KEY', 'SECONDARY_API_KEY', 'ORG_ID'],
        models: [
          {
            id: 'multi-model',
            name: 'Multi Model',
            contextWindow: 16_000,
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
        "DELETE FROM app_settings WHERE key IN ('ai_enabled', 'ai_config_revision', 'ai_prompt_snapshots', 'provider_cooldown_ai_process')",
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

  it('strips unconfirmed cross-provider custom URLs, preserves inactive provider rows as disabled, and routes outbound requests only to the target provider', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getConfiguredAiClient } = await import('#lib/server/ai/runtime.ts');
    const db = getDb();

    const saveOpenRouter = await post({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
      config: { OPENROUTER_API_KEY: 'sk-or-proxy' },
      customBaseUrl: 'https://openrouter-gateway.example/v1',
    });
    expect(saveOpenRouter.status).toBe(200);

    // Unconfirmed customBaseUrl carried over during switch to DeepSeek is stripped
    const switchToDeepSeek = await post({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: { DEEPSEEK_API_KEY: 'sk-deepseek-fresh' },
      customBaseUrl: 'https://openrouter-gateway.example/v1',
    });
    expect(switchToDeepSeek.status).toBe(200);

    const rows = db
      .prepare(
        'SELECT provider_id, model_id, custom_base_url, enabled FROM provider_configs ORDER BY enabled DESC, provider_id ASC',
      )
      .all();
    expect(rows).toEqual([
      {
        provider_id: 'deepseek',
        model_id: 'deepseek-chat',
        custom_base_url: null,
        enabled: 1,
      },
      {
        provider_id: 'openrouter',
        model_id: 'openrouter/auto',
        custom_base_url: 'https://openrouter-gateway.example/v1',
        enabled: 0,
      },
    ]);

    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: 'Brief summary.' } }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const client = await getConfiguredAiClient();
      expect(client).not.toBeNull();
      await client!.completeChat('System', 'Article content');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://8.8.8.8/v1/chat/completions',
      );
      expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
        Authorization: 'Bearer sk-deepseek-fresh',
      });
    } finally {
      vi.unstubAllGlobals();
    }

    // Explicitly confirmed cross-provider customBaseUrl is kept when valid
    const confirmedGatewaySwitch = await post({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
      config: { OPENROUTER_API_KEY: 'sk-or-confirmed' },
      customBaseUrl: 'https://confirmed-gateway.example/v1/',
      confirmCustomBaseUrl: true,
    });
    expect(confirmedGatewaySwitch.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT provider_id, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      provider_id: 'openrouter',
      custom_base_url: 'https://confirmed-gateway.example/v1',
    });
  });

  it('replaces legacy apiKey and sibling bearer keys on rotation while preserving credentials on blank save', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { getConfiguredAiClient } = await import('#lib/server/ai/runtime.ts');
    const db = getDb();
    const now = Date.now();

    // Seed legacy plain-text encrypted key on test-provider
    const legacy = encrypt('sk-legacy-plaintext');
    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('legacy-row', 'test-provider', 'test-model', ?, ?, NULL, 1, ?, ?)`,
    ).run(legacy.encrypted, legacy.nonce, now, now);

    // Rotate via TEST_API_KEY: removes legacy apiKey entry
    const rotated = await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'sk-rotated-v2' },
    });
    expect(rotated.status).toBe(200);

    const rowAfterLegacyRotation = db
      .prepare(
        'SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
      )
      .get() as { api_key_encrypted: string; api_key_nonce: string };
    expect(
      decryptProviderCredentials(
        rowAfterLegacyRotation.api_key_encrypted,
        rowAfterLegacyRotation.api_key_nonce,
      ),
    ).toEqual({ TEST_API_KEY: 'sk-rotated-v2' });

    // GET /api/ai/config never exposes decrypted credentials
    const getPayload = await (
      await GET({ locals: { sessionId: 'test-session' } } as Parameters<
        typeof GET
      >[0])
    ).json();
    expect(JSON.stringify(getPayload)).not.toContain('sk-rotated-v2');
    expect(JSON.stringify(getPayload)).not.toContain('sk-legacy-plaintext');

    // Blank save changing model preserves rotated credential
    const blankSave = await post({
      providerId: 'test-provider',
      modelId: 'test-model-v2',
      config: {},
    });
    expect(blankSave.status).toBe(200);

    const fetchMock = vi
      .fn()
      .mockImplementation(async () =>
        Response.json({ choices: [{ message: { content: 'Summary.' } }] }),
      );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const clientAfterLegacy = await getConfiguredAiClient();
      await clientAfterLegacy!.completeChat('System', 'Body');
      expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
        Authorization: 'Bearer sk-rotated-v2',
      });

      // Generic provider rotation
      await post({
        providerId: 'generic-provider',
        modelId: 'generic-model',
        config: { apiKey: 'sk-generic-1' },
      });
      await post({
        providerId: 'generic-provider',
        modelId: 'generic-model',
        config: { apiKey: 'sk-generic-2' },
      });
      const genericClient = await getConfiguredAiClient();
      await genericClient!.completeChat('System', 'Body');
      expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({
        Authorization: 'Bearer sk-generic-2',
      });

      // Multi-field provider rotation across sibling bearer keys
      await post({
        providerId: 'multi-field',
        modelId: 'multi-model',
        config: { PRIMARY_API_KEY: 'sk-primary-1', ORG_ID: 'team-1' },
      });
      await post({
        providerId: 'multi-field',
        modelId: 'multi-model',
        config: { SECONDARY_API_KEY: 'sk-secondary-2' },
      });
      const multiRow = db
        .prepare(
          'SELECT api_key_encrypted, api_key_nonce FROM provider_configs WHERE enabled = 1',
        )
        .get() as { api_key_encrypted: string; api_key_nonce: string };
      expect(
        decryptProviderCredentials(
          multiRow.api_key_encrypted,
          multiRow.api_key_nonce,
        ),
      ).toEqual({
        ORG_ID: 'team-1',
        SECONDARY_API_KEY: 'sk-secondary-2',
      });
      const multiClient = await getConfiguredAiClient();
      await multiClient!.completeChat('System', 'Body');
      expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({
        Authorization: 'Bearer sk-secondary-2',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('advances ai_config_revision on provider, model, URL, credential, and clear changes, clearing cooldowns and queued retry backoffs', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const db = getDb();
    const now = Date.now();

    expect(getAiConfigRevision(db)).toBe(0);

    // 1. Initial configuration -> revision 1
    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: { TEST_API_KEY: 'key-1' },
    });
    expect(getAiConfigRevision(db)).toBe(1);

    // No-op blank save -> stays revision 1
    await post({
      providerId: 'test-provider',
      modelId: 'test-model',
      config: {},
    });
    expect(getAiConfigRevision(db)).toBe(1);

    // 2. Model change -> revision 2
    await post({
      providerId: 'test-provider',
      modelId: 'test-model-v2',
      config: {},
    });
    expect(getAiConfigRevision(db)).toBe(2);

    // 3. Custom URL change -> revision 3
    await post({
      providerId: 'test-provider',
      modelId: 'test-model-v2',
      config: {},
      customBaseUrl: 'https://public.example/v1',
    });
    expect(getAiConfigRevision(db)).toBe(3);

    // 4. Credential rotation -> revision 4 (also resets queued retry job + cooldown)
    db.prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('provider_cooldown_ai_process', ?, ?)`,
    ).run(String(now + 90_000), now);
    db.prepare(
      `INSERT INTO jobs (id, type, status, payload, result, error_message, attempts, max_attempts, scheduled_at, created_at)
       VALUES ('retry-ai-job', 'ai_process', 'queued', '{"articleId":"art-1"}', '{"retryAt":9999999999999}', 'HTTP 429', 2, 3, ?, ?)`,
    ).run(now + 120_000, now - 5_000);

    const beforeRotate = Date.now();
    await post({
      providerId: 'test-provider',
      modelId: 'test-model-v2',
      config: { TEST_API_KEY: 'key-2' },
      customBaseUrl: 'https://public.example/v1',
    });
    expect(getAiConfigRevision(db)).toBe(4);
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        )
        .get(),
    ).toBeUndefined();
    const resetJob = db
      .prepare(
        'SELECT attempts, scheduled_at, error_message, result FROM jobs WHERE id = ?',
      )
      .get('retry-ai-job') as {
      attempts: number;
      scheduled_at: number;
      error_message: string;
      result: string;
    };
    expect(resetJob.attempts).toBe(0);
    expect(resetJob.scheduled_at).toBeGreaterThanOrEqual(beforeRotate);
    expect(resetJob.scheduled_at).toBeLessThanOrEqual(Date.now());
    expect(resetJob.error_message).toBe('');
    expect(resetJob.result).toBe('{}');

    // 5. Provider switch -> revision 5
    await post({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: { DEEPSEEK_API_KEY: 'ds-key' },
    });
    expect(getAiConfigRevision(db)).toBe(5);

    // 6. Clear -> revision 6
    await post({ clear: true });
    expect(getAiConfigRevision(db)).toBe(6);

    // Repeated clear when already empty -> stays revision 6
    await post({ clear: true });
    expect(getAiConfigRevision(db)).toBe(6);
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

  it('prevents stale worker completions or errors from overwriting new provider config while keeping loopback opt-in scoped to AI requests', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { validatePublicUrl, SafeFetchError } =
      await import('#lib/server/network.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { enqueueAiProcess, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    // General network SSRF helper still rejects loopback HTTP; loopback opt-in in AI config save does not weaken validatePublicUrl or fetchSafe.
    expect(() => validatePublicUrl('http://127.0.0.1:11434/v1')).toThrow(
      SafeFetchError,
    );

    // 1. Configure initial OpenRouter provider with a custom gateway URL.
    const initialSave = await post({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
      config: { OPENROUTER_API_KEY: 'sk-old-openrouter' },
      customBaseUrl: 'https://openrouter-gateway.example/v1',
    });
    expect(initialSave.status).toBe(200);

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('coord-feed', 'https://example.com/coord', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'stale-ok-article',
      'coord-feed',
      'guid-stale-ok',
      'https://example.com/coord/1',
      'Coordination Story One',
      'Detailed article summary with enough text for background AI enrichment.',
      '<p>Detailed article content with enough text for background AI enrichment.</p>',
      now,
      now,
      now,
    );
    const job1 = enqueueAiProcess('stale-ok-article', { feedId: 'coord-feed' });
    expect(job1).not.toBeNull();

    // Mid-flight during Provider A's 200 OK call, user switches to DeepSeek.
    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        fetchCalls.push({ url, auth: headers.get('authorization') });

        if (fetchCalls.length === 1) {
          const switched = await post({
            providerId: 'deepseek',
            modelId: 'deepseek-chat',
            config: { DEEPSEEK_API_KEY: 'sk-new-deepseek' },
          });
          expect(switched.status).toBe(200);

          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Stale OpenRouter summary that must be discarded',
                    topics: ['stale'],
                    entities: [],
                    contentType: 'news',
                    relevanceScore: 0.2,
                    noveltyScore: 0.2,
                    qualityScore: 0.2,
                    likelyUserInterest: 'low',
                    signals: [],
                    explanation: 'Stale result',
                  }),
                },
              },
            ],
          });
        }

        if (fetchCalls.length === 2) {
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Fresh DeepSeek summary',
                    topics: ['fresh'],
                    entities: ['DeepSeek'],
                    contentType: 'analysis',
                    relevanceScore: 0.85,
                    noveltyScore: 0.75,
                    qualityScore: 0.9,
                    likelyUserInterest: 'high',
                    signals: ['technical_depth'],
                    explanation: 'Enriched by DeepSeek',
                  }),
                },
              },
            ],
          });
        }

        if (fetchCalls.length === 3) {
          const switchedAgain = await post({
            providerId: 'generic-provider',
            modelId: 'generic-model',
            config: { apiKey: 'sk-final-generic' },
          });
          expect(switchedAgain.status).toBe(200);
          return new Response(
            JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
            { status: 429, headers: { 'Content-Type': 'application/json' } },
          );
        }

        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Final Generic Provider summary',
                  topics: ['verified'],
                  entities: [],
                  contentType: 'news',
                  relevanceScore: 0.8,
                  noveltyScore: 0.7,
                  qualityScore: 0.8,
                  likelyUserInterest: 'high',
                  signals: [],
                  explanation: 'Enriched by Generic Provider',
                }),
              },
            },
          ],
        });
      },
    );
    vi.stubGlobal('fetch', fetchMock);

    // Tick 1: Stale 200 OK from OpenRouter is discarded; DeepSeek config stays intact; job is requeued.
    await runDueJobs({ maxJobs: 1 });
    expect(fetchCalls[0]).toEqual({
      url: 'https://openrouter-gateway.example/v1/chat/completions',
      auth: 'Bearer sk-old-openrouter',
    });

    const activeAfterStaleOk = db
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
    expect(activeAfterStaleOk).toHaveLength(1);
    expect(activeAfterStaleOk[0]).toMatchObject({
      provider_id: 'deepseek',
      model_id: 'deepseek-chat',
      custom_base_url: null,
    });
    expect(
      decryptProviderCredentials(
        activeAfterStaleOk[0].api_key_encrypted,
        activeAfterStaleOk[0].api_key_nonce,
      ),
    ).toEqual({ DEEPSEEK_API_KEY: 'sk-new-deepseek' });
    expect(
      db
        .prepare(
          "SELECT enabled, custom_base_url FROM provider_configs WHERE provider_id = 'openrouter'",
        )
        .get(),
    ).toEqual({
      enabled: 0,
      custom_base_url: 'https://openrouter-gateway.example/v1',
    });

    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('stale-ok-article'),
    ).toBeUndefined();
    expect(
      db
        .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
        .get(job1!.id),
    ).toEqual({ status: 'queued', attempts: 0 });

    // Tick 2: Requeued job runs against DeepSeek and persists fresh metadata.
    await runDueJobs({ maxJobs: 1 });
    expect(fetchCalls[1]).toEqual({
      url: 'https://8.8.8.8/v1/chat/completions',
      auth: 'Bearer sk-new-deepseek',
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('stale-ok-article'),
    ).toEqual({
      summary: 'Fresh DeepSeek summary',
      analysis_status: 'ready',
    });

    // 2. Enqueue a second article; mid-flight 429 from DeepSeek is superseded by saving Generic Provider.
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'stale-err-article',
      'coord-feed',
      'guid-stale-err',
      'https://example.com/coord/2',
      'Coordination Story Two',
      'Another article with sufficient text to run through the enrichment worker.',
      '<p>Another article with sufficient text to run through the enrichment worker.</p>',
      now,
      now,
      now,
    );
    const job2 = enqueueAiProcess('stale-err-article', {
      feedId: 'coord-feed',
    });
    expect(job2).not.toBeNull();

    // Tick 3: Stale 429 from DeepSeek cannot set cooldown, mark failed, or overwrite Generic Provider config.
    await runDueJobs({ maxJobs: 1 });
    expect(fetchCalls[2]).toEqual({
      url: 'https://8.8.8.8/v1/chat/completions',
      auth: 'Bearer sk-new-deepseek',
    });
    expect(
      db
        .prepare(
          "SELECT value FROM app_settings WHERE key = 'provider_cooldown_ai_process'",
        )
        .get(),
    ).toBeUndefined();
    const activeAfterStaleErr = db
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
    expect(activeAfterStaleErr).toHaveLength(1);
    expect(activeAfterStaleErr[0]).toMatchObject({
      provider_id: 'generic-provider',
      model_id: 'generic-model',
      custom_base_url: null,
    });
    expect(
      decryptProviderCredentials(
        activeAfterStaleErr[0].api_key_encrypted,
        activeAfterStaleErr[0].api_key_nonce,
      ),
    ).toEqual({ apiKey: 'sk-final-generic' });
    expect(
      db
        .prepare(
          'SELECT provider_id, enabled FROM provider_configs ORDER BY provider_id ASC',
        )
        .all(),
    ).toEqual([
      { provider_id: 'deepseek', enabled: 0 },
      { provider_id: 'generic-provider', enabled: 1 },
      { provider_id: 'openrouter', enabled: 0 },
    ]);
    expect(
      db
        .prepare('SELECT status, attempts FROM jobs WHERE id = ?')
        .get(job2!.id),
    ).toEqual({ status: 'queued', attempts: 0 });

    // Tick 4: Requeued job succeeds immediately on Generic Provider.
    await runDueJobs({ maxJobs: 1 });
    expect(fetchCalls[3]).toEqual({
      url: 'https://1.0.0.1/v1/chat/completions',
      auth: 'Bearer sk-final-generic',
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('stale-err-article'),
    ).toEqual({
      summary: 'Final Generic Provider summary',
      analysis_status: 'ready',
    });
  });

  it('supports keyless HTTP/HTTPS loopback saves, custom model IDs without customBaseUrl, and blocks switching away from loopback without credentials', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { fetchSafe } = await import('#lib/server/network.ts');
    const { enqueueAiProcess, runDueJobs } =
      await import('#lib/server/feed/job-queue.ts');
    const db = getDb();
    const now = Date.now();

    // 1. Keyless HTTP loopback save succeeds and reports aiConfigured: true, has_api_key: false.
    const keylessHttp = await post({
      providerId: 'generic-provider',
      modelId: 'llama3.2:3b',
      config: {},
      customBaseUrl: 'http://127.0.0.1:11434/v1/',
    });
    expect(keylessHttp.status).toBe(200);

    const getAfterHttp = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    expect(await getAfterHttp.json()).toMatchObject({
      aiConfigured: true,
      configs: [
        {
          provider_id: 'generic-provider',
          model_id: 'llama3.2:3b',
          custom_base_url: 'http://127.0.0.1:11434/v1',
          has_api_key: false,
          model_available: true,
        },
      ],
    });

    // retryFailed works on a keyless loopback configuration without demanding an API key.
    const retryRes = await post({ retryFailed: true });
    expect(retryRes.status).toBe(200);

    // 2. Keyless HTTPS loopback and IPv4-mapped IPv6 loopback saves also succeed and strip trailing slashes,
    // while non-loopback IPv4-mapped IPv6 addresses reject.
    const keylessHttps = await post({
      providerId: 'generic-provider',
      modelId: 'qwen2.5-coder:7b',
      config: {},
      customBaseUrl: 'https://[::1]:8443/v1/',
    });
    expect(keylessHttps.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT model_id, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      model_id: 'qwen2.5-coder:7b',
      custom_base_url: 'https://[::1]:8443/v1',
    });

    const keylessMappedIpv6 = await post({
      providerId: 'generic-provider',
      modelId: 'qwen2.5-coder:7b',
      config: {},
      customBaseUrl: 'http://[::ffff:127.0.0.1]:11434/v1/',
    });
    expect(keylessMappedIpv6.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT model_id, custom_base_url FROM provider_configs WHERE enabled = 1',
        )
        .get(),
    ).toEqual({
      model_id: 'qwen2.5-coder:7b',
      custom_base_url: 'http://[::ffff:7f00:1]:11434/v1',
    });

    const nonLoopbackMappedIpv6 = await post({
      providerId: 'generic-provider',
      modelId: 'qwen2.5-coder:7b',
      config: { apiKey: 'sk-private-mapped' },
      customBaseUrl: 'http://[::ffff:10.0.0.1]:11434/v1',
    });
    expect(nonLoopbackMappedIpv6.status).toBe(400);

    // 3. Clearing customBaseUrl or switching to a non-loopback endpoint without credentials fails with 400.
    const clearedWithoutKey = await post({
      providerId: 'generic-provider',
      modelId: 'generic-model',
      config: {},
      customBaseUrl: '',
    });
    expect(clearedWithoutKey.status).toBe(400);
    expect(await clearedWithoutKey.json()).toEqual({
      error: 'Enter a provider credential before saving this configuration.',
    });

    const publicWithoutKey = await post({
      providerId: 'generic-provider',
      modelId: 'generic-model',
      config: {},
      customBaseUrl: 'https://proxy.example/v1',
    });
    expect(publicWithoutKey.status).toBe(400);
    expect(await publicWithoutKey.json()).toEqual({
      error: 'Enter a provider credential before saving this configuration.',
    });

    // 4. Custom model ID with blank customBaseUrl succeeds when credentials are provided, while invalid custom model IDs reject.
    const invalidCustomModel = await post({
      providerId: 'test-provider',
      modelId: 'bad model id with spaces',
      config: { TEST_API_KEY: 'sk-test-custom-model' },
      customBaseUrl: '',
    });
    expect(invalidCustomModel.status).toBe(400);

    const customModelNoUrl = await post({
      providerId: 'test-provider',
      modelId: 'gpt-4.1-mini-2026-preview',
      config: { TEST_API_KEY: 'sk-test-custom-model' },
      customBaseUrl: '',
    });
    expect(customModelNoUrl.status).toBe(200);
    expect(
      await (
        await GET({
          locals: { sessionId: 'test-session' },
        } as Parameters<typeof GET>[0])
      ).json(),
    ).toMatchObject({
      aiConfigured: true,
      configs: [
        {
          provider_id: 'test-provider',
          model_id: 'gpt-4.1-mini-2026-preview',
          custom_base_url: null,
          has_api_key: true,
          model_available: true,
        },
      ],
    });

    // 5. Stale worker result from test-provider cannot overwrite a newly saved keyless loopback config,
    // while non-AI fetchSafe calls still reject loopback URLs.
    await expect(fetchSafe('http://127.0.0.1:11434/v1')).rejects.toMatchObject({
      code: 'private_network',
    });

    // Point test-provider at a public IP literal so test-db's DNS mock isn't needed for the first call.
    await post({
      providerId: 'generic-provider',
      modelId: 'generic-model',
      config: { apiKey: 'sk-cloud-before-loopback' },
      customBaseUrl: '',
    });

    db.prepare(
      'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
    ).run('loopback-race-feed', 'https://example.com/race', now, now);
    db.prepare(
      `INSERT INTO articles (id, feed_id, guid, url, title, summary, content, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'loopback-race-article',
      'loopback-race-feed',
      'guid-loopback-race',
      'https://example.com/race/1',
      'Loopback Race Story',
      'Substantive text for testing mid-flight transition to keyless loopback.',
      '<p>Substantive text for testing mid-flight transition to keyless loopback.</p>',
      now,
      now,
      now,
    );
    const raceJob = enqueueAiProcess('loopback-race-article', {
      feedId: 'loopback-race-feed',
    });
    expect(raceJob).not.toBeNull();

    const seenCalls: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        seenCalls.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization'),
        });
        if (seenCalls.length === 1) {
          const switchedToLoopback = await post({
            providerId: 'openrouter',
            modelId: 'llama3.2:3b',
            config: {},
            customBaseUrl: 'http://127.0.0.1:11434/v1',
            confirmCustomBaseUrl: true,
          });
          expect(switchedToLoopback.status).toBe(200);
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Stale cloud summary',
                    topics: ['stale'],
                    entities: [],
                    contentType: 'news',
                    relevanceScore: 0.3,
                    noveltyScore: 0.3,
                    qualityScore: 0.3,
                    likelyUserInterest: 'low',
                    signals: [],
                    explanation: 'Stale cloud response',
                  }),
                },
              },
            ],
          });
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Fresh keyless Ollama summary',
                  topics: ['local'],
                  entities: ['Ollama'],
                  contentType: 'analysis',
                  relevanceScore: 0.9,
                  noveltyScore: 0.8,
                  qualityScore: 0.9,
                  likelyUserInterest: 'high',
                  signals: ['specific_details'],
                  explanation: 'Enriched by local loopback server',
                }),
              },
            },
          ],
        });
      }),
    );

    await runDueJobs({ maxJobs: 1 });
    expect(seenCalls[0]).toEqual({
      url: 'https://1.0.0.1/v1/chat/completions',
      auth: 'Bearer sk-cloud-before-loopback',
    });
    expect(
      db
        .prepare('SELECT summary FROM article_ai_metadata WHERE article_id = ?')
        .get('loopback-race-article'),
    ).toBeUndefined();

    await runDueJobs({ maxJobs: 1 });
    expect(seenCalls[1]).toEqual({
      url: 'http://127.0.0.1:11434/v1/chat/completions',
      auth: null,
    });
    expect(
      db
        .prepare(
          'SELECT summary, analysis_status FROM article_ai_metadata WHERE article_id = ?',
        )
        .get('loopback-race-article'),
    ).toEqual({
      summary: 'Fresh keyless Ollama summary',
      analysis_status: 'ready',
    });
  });

  it('retains inactive provider credentials and custom URLs across provider switches and clears prompt snapshots on clear', async () => {
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockImplementation((async (
      hostname: string,
    ) => {
      if (hostname === 'openrouter-saved.example') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '8.8.8.8', family: 4 }];
    }) as never);

    const { getDb } = await import('#lib/server/db/index.ts');
    const { getConfiguredAiClient } = await import('#lib/server/ai/runtime.ts');
    const { writeAnalyzedPromptSnapshot, readAnalyzedPromptSnapshots } =
      await import('#lib/server/ai/prompt-snapshots.ts');
    const db = getDb();

    // 1. Save OpenRouter with a custom gateway URL and API key.
    const saveOr = await post({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
      config: { OPENROUTER_API_KEY: 'sk-or-retained' },
      customBaseUrl: 'https://openrouter-saved.example/v1',
      confirmCustomBaseUrl: true,
    });
    expect(saveOr.status).toBe(200);

    // 2. Switch to DeepSeek: OpenRouter remains saved with enabled = 0; GET exposes non-secret savedProviders.
    const saveDs = await post({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: { DEEPSEEK_API_KEY: 'sk-ds-retained' },
      customBaseUrl: '',
    });
    expect(saveDs.status).toBe(200);

    const getRes = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    const getBody = (await getRes.json()) as {
      configs: Array<Record<string, unknown>>;
      savedProviders: Array<Record<string, unknown>>;
    };
    expect(getBody.configs).toHaveLength(1);
    expect(getBody.configs[0]).toMatchObject({
      provider_id: 'deepseek',
      enabled: 1,
      has_api_key: true,
    });
    expect(getBody.savedProviders).toEqual([
      expect.objectContaining({
        provider_id: 'deepseek',
        model_id: 'deepseek-chat',
        custom_base_url: null,
        enabled: 1,
        has_api_key: true,
      }),
      expect.objectContaining({
        provider_id: 'openrouter',
        model_id: 'openrouter/auto',
        custom_base_url: 'https://openrouter-saved.example/v1',
        enabled: 0,
        has_api_key: true,
      }),
    ]);
    expect(JSON.stringify(getBody)).not.toContain('sk-or-retained');
    expect(JSON.stringify(getBody)).not.toContain('sk-ds-retained');

    // 3. Switch back to OpenRouter with blank config and its own saved customBaseUrl (no confirmCustomBaseUrl needed):
    // both credential and custom gateway URL are retained!
    const switchBack = await post({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
      config: {},
      customBaseUrl: 'https://openrouter-saved.example/v1',
    });
    expect(switchBack.status).toBe(200);

    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        choices: [{ message: { content: 'Restored gateway response' } }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const client = await getConfiguredAiClient();
      expect(client).not.toBeNull();
      await client!.completeChat('Sys', 'Hello');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://openrouter-saved.example/v1/chat/completions',
      );
      expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
        Authorization: 'Bearer sk-or-retained',
      });
    } finally {
      vi.unstubAllGlobals();
    }

    // 4. Clearing configuration removes saved provider configs and persisted prompt snapshots.
    writeAnalyzedPromptSnapshot(
      'art-snap-clear',
      { rev: 1, promptHash: 'hash-p', rankingHash: 'hash-r' },
      Date.now(),
      db,
    );
    expect(readAnalyzedPromptSnapshots(db)['art-snap-clear']).toBeDefined();

    const cleared = await post({ clear: true });
    expect(cleared.status).toBe(200);
    expect(
      db.prepare('SELECT COUNT(*) FROM provider_configs').pluck().get(),
    ).toBe(0);
    expect(readAnalyzedPromptSnapshots(db)).toEqual({});
  });
});
