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
    if (id === 'openai') {
      return {
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        requiredEnvVars: ['OPENAI_API_KEY'],
        models: [{ id: 'gpt-active', temperature: true }],
      };
    }
    if (id === 'clarifai') {
      return {
        id: 'clarifai',
        name: 'Clarifai',
        baseUrl: 'https://api.clarifai.com/v2/ext/openai/v1',
        requiredEnvVars: ['CLARIFAI_PAT'],
        models: [{ id: 'clarifai-model', temperature: true }],
      };
    }
    if (id === 'runinfra') {
      return {
        id: 'runinfra',
        name: 'RunInfra',
        baseUrl: 'https://api.runinfra.com/v1',
        requiredEnvVars: ['RUNINFRA_KEY'],
        models: [{ id: 'runinfra-model', temperature: true }],
      };
    }
    if (id === 'abliteration-ai') {
      return {
        id: 'abliteration-ai',
        name: 'Abliteration',
        baseUrl: 'https://api.abliteration.ai/v1',
        requiredEnvVars: ['ABLITERATION_SECRET'],
        models: [{ id: 'abliteration-model', temperature: true }],
      };
    }
    if (id === 'multi-key-provider') {
      return {
        id: 'multi-key-provider',
        name: 'Multi Key Provider',
        baseUrl: 'https://api.multi.example/v1',
        requiredEnvVars: ['ORG_ID', 'PRIMARY_API_KEY', 'BACKUP_TOKEN'],
        models: [{ id: 'multi-model', temperature: true }],
      };
    }
    return undefined;
  },
}));

vi.mock('./models-dev', () => ({
  getProvider: vi.fn(defaultGetProvider),
}));

describe('AI runtime configuration', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-ai-runtime-');
  });

  beforeEach(async () => {
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key IN ('ai_enabled', 'ai_config_revision')",
      )
      .run();
    const { getProvider } = await import('./models-dev');
    vi.mocked(getProvider).mockImplementation(defaultGetProvider as never);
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

  it('builds a client when a configured model was removed from models.dev catalog', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ apiKey: 'sk-test-1234' }));

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-retired-model',
      'openai',
      'gpt-retired-from-catalog',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    const client = await getConfiguredAiClient();
    expect(client).not.toBeNull();
  });

  it('recognizes _PAT, _KEY, and _SECRET provider credential variable names', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    for (const [providerId, envKey] of [
      ['clarifai', 'CLARIFAI_PAT'],
      ['runinfra', 'RUNINFRA_KEY'],
      ['abliteration-ai', 'ABLITERATION_SECRET'],
    ] as const) {
      db.prepare('DELETE FROM provider_configs').run();
      const creds = encrypt(JSON.stringify({ [envKey]: 'secret-val-123' }));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
      ).run(
        `cfg-${providerId}`,
        providerId,
        `${providerId}-model`,
        creds.encrypted,
        creds.nonce,
        now,
        now,
      );
      expect(await getConfiguredAiClient()).not.toBeNull();
    }
  });

  it('prefers named provider credentials over legacy apiKey values while keeping restored plaintext backups working', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    const authHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        authHeaders.push(headers.get('authorization') ?? '');
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        });
      }),
    );

    const mixedCreds = encrypt(
      JSON.stringify({
        apiKey: 'sk-stale-legacy-key',
        OPENAI_API_KEY: 'sk-fresh-named-key',
      }),
    );
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-mixed',
      'openai',
      'gpt-active',
      mixedCreds.encrypted,
      mixedCreds.nonce,
      now,
      now,
    );

    const mixedClient = await getConfiguredAiClient();
    expect(mixedClient).not.toBeNull();
    await mixedClient!.completeChat('sys', 'user');
    expect(authHeaders).toEqual(['Bearer sk-fresh-named-key']);

    // Legacy plain-text backup row still authenticates when no named key exists
    db.prepare('DELETE FROM provider_configs').run();
    const legacyPlainCreds = encrypt('sk-restored-backup-key');
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-legacy',
      'openai',
      'gpt-active',
      legacyPlainCreds.encrypted,
      legacyPlainCreds.nonce,
      now,
      now,
    );

    const legacyClient = await getConfiguredAiClient();
    expect(legacyClient).not.toBeNull();
    await legacyClient!.completeChat('sys', 'user');
    expect(authHeaders[1]).toBe('Bearer sk-restored-backup-key');
  });

  it('falls back to custom_base_url when models.dev throws on a cold cache and throws retryable 503 without one', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getProvider } = await import('./models-dev');
    const { ProviderHttpError } = await import('./provider-error');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );

    const creds = encrypt(
      JSON.stringify({
        apiKey: 'sk-stale',
        OPENAI_API_KEY: 'sk-custom-endpoint-key',
      }),
    );
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-no-custom-url',
      'openai',
      'gpt-active',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    const outageError = await getConfiguredAiClient().catch((err) => err);
    expect(outageError).toBeInstanceOf(ProviderHttpError);
    expect((outageError as InstanceType<typeof ProviderHttpError>).status).toBe(
      503,
    );
    expect(
      (outageError as InstanceType<typeof ProviderHttpError>).permanent,
    ).toBe(false);
    expect(
      (outageError as InstanceType<typeof ProviderHttpError>).activateCooldown,
    ).toBe(true);

    db.prepare(
      'UPDATE provider_configs SET custom_base_url = ?, model_id = ? WHERE id = ?',
    ).run(
      'https://proxy.example.com/v1',
      'local-llama:8b',
      'cfg-no-custom-url',
    );

    const requestedUrls: string[] = [];
    const authHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        requestedUrls.push(String(input));
        authHeaders.push(new Headers(init?.headers).get('authorization') ?? '');
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        });
      }),
    );

    const fallbackClient = await getConfiguredAiClient();
    expect(fallbackClient).not.toBeNull();
    await fallbackClient!.completeChat('sys', 'user');
    expect(requestedUrls).toEqual([
      'https://proxy.example.com/v1/chat/completions',
    ]);
    expect(authHeaders).toEqual(['Bearer sk-custom-endpoint-key']);
  });

  it('persists resolved catalog provider metadata in app_settings, reuses it during outages, ignores invalid snapshots, and keeps unknown providers returning null', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getProvider } = await import('./models-dev');
    const { ProviderHttpError } = await import('./provider-error');
    const { AI_PROVIDER_CATALOG_SNAPSHOT_SETTING, getConfiguredAiClient } =
      await import('./runtime');
    const db = getDb();
    const now = Date.now();

    vi.mocked(getProvider).mockImplementation((async (id: string) => {
      if (id === 'openai') {
        return {
          id: 'openai',
          name: 'OpenAI',
          description: 'Should not be persisted',
          baseUrl: 'https://api.openai.com/v1',
          docsUrl: 'https://platform.openai.com/docs',
          requiredEnvVars: ['OPENAI_API_KEY'],
          models: [
            {
              id: 'o3-mini',
              name: 'o3-mini',
              contextWindow: 200_000,
              inputPrice: 1.1,
              outputPrice: 4.4,
              temperature: false,
              structuredOutput: true,
              reasoning: true,
            },
          ],
        };
      }
      return undefined;
    }) as never);

    const creds = encrypt(
      JSON.stringify({
        apiKey: 'sk-legacy',
        OPENAI_API_KEY: 'sk-snapshot-key',
      }),
    );
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-snapshot',
      'openai',
      'o3-mini',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    const initialClient = await getConfiguredAiClient();
    expect(initialClient).not.toBeNull();

    const storedRow = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING) as { value: string };
    expect(JSON.parse(storedRow.value)).toEqual({
      provider_id: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      model: {
        id: 'o3-mini',
        temperature: false,
        structuredOutput: true,
        reasoning: true,
      },
    });

    // Simulate cold-start catalog outage: client resolves from persisted snapshot with flags & env vars intact
    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev: ETIMEDOUT'),
    );
    const observedBodies: Array<Record<string, unknown>> = [];
    const observedAuth: string[] = [];
    const observedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        observedUrls.push(String(input));
        observedAuth.push(
          new Headers(init?.headers).get('authorization') ?? '',
        );
        observedBodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
        });
      }),
    );

    const fallbackClient = await getConfiguredAiClient();
    expect(fallbackClient).not.toBeNull();
    await fallbackClient!.completeChat('sys', 'user', 256, { jsonMode: true });
    expect(observedUrls).toEqual([
      'https://api.openai.com/v1/chat/completions',
    ]);
    expect(observedAuth).toEqual(['Bearer sk-snapshot-key']);
    expect(observedBodies[0]).toMatchObject({
      model: 'o3-mini',
      max_completion_tokens: 256,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    });
    expect(observedBodies[0]).not.toHaveProperty('temperature');

    // Malformed, mismatched, non-HTTPS, and loopback baseUrl snapshots are ignored and reject with 503
    for (const invalidValue of [
      '{not-json',
      JSON.stringify({
        provider_id: 'other-provider',
        baseUrl: 'https://api.openai.com/v1',
        requiredEnvVars: ['OPENAI_API_KEY'],
      }),
      JSON.stringify({
        provider_id: 'openai',
        baseUrl: 'http://api.openai.com/v1',
        requiredEnvVars: ['OPENAI_API_KEY'],
      }),
      JSON.stringify({
        provider_id: 'openai',
        baseUrl: 'https://localhost:8443/v1',
        requiredEnvVars: ['OPENAI_API_KEY'],
      }),
    ]) {
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING, invalidValue, now);
      await expect(getConfiguredAiClient()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ProviderHttpError &&
          err.status === 503 &&
          !err.permanent,
      );
    }

    // Unknown provider (getProvider resolves to undefined) still returns null
    vi.mocked(getProvider).mockResolvedValue(undefined);
    await expect(getConfiguredAiClient()).resolves.toBeNull();
  });

  it('resolves canonical rotated bearer credentials while preserving non-secret env vars', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { decryptProviderCredentials, mergeProviderCredentials } =
      await import('./credentials');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    const initialMerged = mergeProviderCredentials(
      { apiKey: 'legacy-key', PRIMARY_API_KEY: 'old-primary', ORG_ID: 'org-1' },
      { BACKUP_TOKEN: 'rotated-backup-token' },
      ['ORG_ID', 'PRIMARY_API_KEY', 'BACKUP_TOKEN'],
    );
    expect(initialMerged).toEqual({
      ORG_ID: 'org-1',
      BACKUP_TOKEN: 'rotated-backup-token',
    });

    const creds = encrypt(JSON.stringify(initialMerged));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-multi',
      'multi-key-provider',
      'multi-model',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    expect(decryptProviderCredentials(creds.encrypted, creds.nonce)).toEqual({
      ORG_ID: 'org-1',
      BACKUP_TOKEN: 'rotated-backup-token',
    });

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
    expect(authHeaders).toEqual(['Bearer rotated-backup-token']);
  });

  it('builds keyless and keyed clients for loopback custom_base_url while rejecting keyless public endpoints', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient, isAiProcessingConfigured } =
      await import('./runtime');
    const db = getDb();
    const now = Date.now();

    const emptyCreds = encrypt(JSON.stringify({}));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-loopback',
      'openai',
      'llama3.2:latest',
      emptyCreds.encrypted,
      emptyCreds.nonce,
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );

    expect(isAiProcessingConfigured()).toBe(true);

    const dns = await import('node:dns/promises');
    const { getProvider } = await import('./models-dev');
    const lookupSpy = vi
      .spyOn(dns.default, 'lookup')
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);

    const seenCalls: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        seenCalls.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization'),
        });
        return Response.json({
          choices: [
            { finish_reason: 'stop', message: { content: 'local-summary' } },
          ],
        });
      }),
    );

    const keylessClient = await getConfiguredAiClient();
    expect(keylessClient).not.toBeNull();
    await expect(keylessClient!.completeChat('sys', 'user')).resolves.toBe(
      'local-summary',
    );

    // Keyless HTTPS localhost is also supported
    db.prepare(
      'UPDATE provider_configs SET custom_base_url = ? WHERE id = ?',
    ).run('https://localhost:8443/v1', 'cfg-loopback');
    expect(isAiProcessingConfigured()).toBe(true);
    const keylessHttpsClient = await getConfiguredAiClient();
    expect(keylessHttpsClient).not.toBeNull();
    await expect(keylessHttpsClient!.completeChat('sys', 'user')).resolves.toBe(
      'local-summary',
    );

    // Keyed loopback sends Bearer token
    const keyedCreds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'local-secret' }),
    );
    db.prepare(
      'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ? WHERE id = ?',
    ).run(keyedCreds.encrypted, keyedCreds.nonce, 'cfg-loopback');
    const keyedLoopbackClient = await getConfiguredAiClient();
    await expect(
      keyedLoopbackClient!.completeChat('sys', 'user'),
    ).resolves.toBe('local-summary');

    expect(seenCalls).toEqual([
      { url: 'http://127.0.0.1:11434/v1/chat/completions', auth: null },
      { url: 'https://localhost:8443/v1/chat/completions', auth: null },
      {
        url: 'https://localhost:8443/v1/chat/completions',
        auth: 'Bearer local-secret',
      },
    ]);

    // Configured localhost AI endpoints reject empty, public, and mixed DNS answer sets before sending requests
    for (const rejectedAnswers of [
      [],
      [{ address: '93.184.216.34', family: 4 }],
      [
        { address: '127.0.0.1', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    ]) {
      lookupSpy.mockResolvedValueOnce(rejectedAnswers as never);
      await expect(
        keyedLoopbackClient!.completeChat('sys', 'user'),
      ).rejects.toMatchObject({ code: 'private_network' });
    }
    expect(seenCalls).toHaveLength(3);

    // Without an explicit custom_base_url, catalog baseUrls never receive allowLoopback
    vi.mocked(getProvider).mockResolvedValue({
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'http://127.0.0.1:11434/v1',
      requiredEnvVars: ['OPENAI_API_KEY'],
      models: [{ id: 'gpt-active', temperature: true }],
    } as never);
    db.prepare(
      'UPDATE provider_configs SET custom_base_url = NULL WHERE id = ?',
    ).run('cfg-loopback');
    const catalogLoopbackClient = await getConfiguredAiClient();
    expect(catalogLoopbackClient).not.toBeNull();
    await expect(
      catalogLoopbackClient!.completeChat('sys', 'user'),
    ).rejects.toMatchObject({ code: 'private_network' });
    expect(seenCalls).toHaveLength(3);

    // Switching custom_base_url to a public HTTPS endpoint without credentials disables AI processing
    db.prepare(
      'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, custom_base_url = ? WHERE id = ?',
    ).run(
      emptyCreds.encrypted,
      emptyCreds.nonce,
      'https://proxy.example.com/v1',
      'cfg-loopback',
    );
    expect(isAiProcessingConfigured()).toBe(false);
    await expect(getConfiguredAiClient()).resolves.toBeNull();
  });

  it('returns normalized getConfiguredAiModelScope for active configs and empty scope when paused or missing', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiModelScope } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    db.prepare('DELETE FROM provider_configs').run();
    expect(getConfiguredAiModelScope()).toEqual({
      providerId: '',
      modelId: '',
      customBaseUrl: '',
    });

    const creds = encrypt(JSON.stringify({ OPENAI_API_KEY: 'sk-scope' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-scope',
      ' openai ',
      ' gpt-4o-mini ',
      creds.encrypted,
      creds.nonce,
      ' https://gateway.example/v1/// ',
      now,
      now,
    );

    const initialScope = getConfiguredAiModelScope(db);
    expect(initialScope).toEqual({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      customBaseUrl: 'https://gateway.example/v1',
    });

    // Credential rotation does not alter the normalized model scope
    const rotatedCreds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'sk-rotated' }),
    );
    db.prepare(
      'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, updated_at = ? WHERE id = ?',
    ).run(rotatedCreds.encrypted, rotatedCreds.nonce, now + 1000, 'cfg-scope');
    expect(getConfiguredAiModelScope()).toEqual(initialScope);

    db.prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);
    expect(getConfiguredAiModelScope(db)).toEqual({
      providerId: '',
      modelId: '',
      customBaseUrl: '',
    });
  });

  it('blocks loopback and public AI client calls with zero HTTP requests when stored ciphertexts fail decryption while preserving keyless loopback', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient, isAiProcessingConfigured } =
      await import('./runtime');
    const db = getDb();
    const now = Date.now();
    const previousSecret = process.env.APP_SECRET;
    const secretA = 'a'.repeat(32);
    const secretB = 'b'.repeat(32);

    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
    ] as never);

    const seenAuthHeaders: Array<string | null> = [];
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      seenAuthHeaders.push(new Headers(init?.headers).get('authorization'));
      return Response.json({
        choices: [
          { finish_reason: 'stop', message: { content: 'loopback-ok' } },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      process.env.APP_SECRET = secretA;
      const keyedLoopback = encrypt(
        JSON.stringify({ apiKey: 'local-gateway-token' }),
      );
      db.prepare(
        `INSERT INTO provider_configs
           (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        'cfg-mismatch-loopback',
        'custom',
        'llama3.2:latest',
        keyedLoopback.encrypted,
        keyedLoopback.nonce,
        'http://127.0.0.1:11434/v1',
        now,
        now,
      );

      // Mismatched APP_SECRET blocks loopback client creation with zero HTTP calls
      process.env.APP_SECRET = secretB;
      expect(isAiProcessingConfigured()).toBe(false);
      await expect(getConfiguredAiClient()).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      // Restoring matching APP_SECRET resumes authenticated loopback calls
      process.env.APP_SECRET = secretA;
      expect(isAiProcessingConfigured()).toBe(true);
      const restoredClient = await getConfiguredAiClient();
      expect(restoredClient).not.toBeNull();
      await expect(restoredClient!.completeChat('sys', 'user')).resolves.toBe(
        'loopback-ok',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(seenAuthHeaders).toEqual(['Bearer local-gateway-token']);

      // Empty ciphertext + empty nonce continues to support unauthenticated loopback
      process.env.APP_SECRET = secretB;
      db.prepare(
        "UPDATE provider_configs SET api_key_encrypted = '', api_key_nonce = '' WHERE id = ?",
      ).run('cfg-mismatch-loopback');
      expect(isAiProcessingConfigured()).toBe(true);
      const emptyKeylessClient = await getConfiguredAiClient();
      expect(emptyKeylessClient).not.toBeNull();
      await expect(
        emptyKeylessClient!.completeChat('sys', 'user'),
      ).resolves.toBe('loopback-ok');
      expect(seenAuthHeaders[1]).toBeNull();
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });

  it('decouples background AI checks from manual AI checks when ai_enabled is false', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const {
      getConfiguredAiClient,
      getConfiguredAiModelScope,
      getManualAiClient,
      getManualAiModelScope,
      isAiProcessingConfigured,
      isManualAiConfigured,
    } = await import('./runtime');
    const db = getDb();
    const now = Date.now();
    const creds = encrypt(JSON.stringify({ OPENAI_API_KEY: 'sk-manual-test' }));

    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-paused',
      'openai',
      'gpt-active',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('ai_enabled', 'false', ?)",
    ).run(now);

    expect(isAiProcessingConfigured(db)).toBe(false);
    expect(getConfiguredAiModelScope(db)).toEqual({
      providerId: '',
      modelId: '',
      customBaseUrl: '',
    });
    await expect(getConfiguredAiClient()).resolves.toBeNull();

    expect(isManualAiConfigured(db)).toBe(true);
    expect(getManualAiModelScope(db)).toEqual({
      providerId: 'openai',
      modelId: 'gpt-active',
      customBaseUrl: '',
    });
    const manualClient = await getManualAiClient();
    expect(manualClient).not.toBeNull();
  });

  it('forwards supportsTemperature, supportsStructuredOutput, and isReasoning from AiModel to createAiClient', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getProvider } = await import('./models-dev');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    vi.mocked(getProvider).mockImplementation((async (id: string) => {
      if (id === 'openai') {
        return {
          id: 'openai',
          name: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          requiredEnvVars: ['OPENAI_API_KEY'],
          models: [
            {
              id: 'o3-mini',
              name: 'o3-mini',
              contextWindow: 200_000,
              inputPrice: 1.1,
              outputPrice: 4.4,
              temperature: false,
              structuredOutput: true,
              reasoning: true,
            },
            {
              id: 'gpt-no-json',
              name: 'GPT No JSON',
              contextWindow: 128_000,
              inputPrice: 0.15,
              outputPrice: 0.6,
              temperature: true,
              structuredOutput: false,
              reasoning: false,
            },
          ],
        };
      }
      return undefined;
    }) as never);

    const observedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        observedBodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{}' } }],
        });
      }),
    );

    const creds = encrypt(JSON.stringify({ OPENAI_API_KEY: 'sk-caps-test' }));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
    ).run(
      'cfg-o3-mini',
      'openai',
      'o3-mini',
      creds.encrypted,
      creds.nonce,
      now,
      now,
    );

    const reasoningClient = await getConfiguredAiClient();
    expect(reasoningClient).not.toBeNull();
    await reasoningClient!.completeChat('sys', 'user', 512, { jsonMode: true });

    expect(observedBodies[0]).toMatchObject({
      model: 'o3-mini',
      max_completion_tokens: 512,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    });
    expect(observedBodies[0]).not.toHaveProperty('max_tokens');
    expect(observedBodies[0]).not.toHaveProperty('temperature');

    db.prepare('UPDATE provider_configs SET model_id = ? WHERE id = ?').run(
      'gpt-no-json',
      'cfg-o3-mini',
    );
    const standardClient = await getConfiguredAiClient();
    expect(standardClient).not.toBeNull();
    await standardClient!.completeChat('sys', 'user', 512, { jsonMode: true });

    expect(observedBodies[1]).toMatchObject({
      model: 'gpt-no-json',
      max_tokens: 512,
      temperature: 0.1,
    });
    expect(observedBodies[1]).not.toHaveProperty('max_completion_tokens');
    expect(observedBodies[1]).not.toHaveProperty('response_format');
  });
});
