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
        models: [
          {
            id: 'gpt-active',
            name: 'GPT Active',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
            temperature: true,
          },
        ],
      };
    }
    if (id === 'clarifai') {
      return {
        id: 'clarifai',
        name: 'Clarifai',
        baseUrl: 'https://api.clarifai.com/v2/ext/openai/v1',
        requiredEnvVars: ['CLARIFAI_PAT'],
        models: [
          {
            id: 'clarifai-model',
            name: 'Clarifai Model',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
            temperature: true,
          },
        ],
      };
    }
    if (id === 'runinfra') {
      return {
        id: 'runinfra',
        name: 'RunInfra',
        baseUrl: 'https://api.runinfra.com/v1',
        requiredEnvVars: ['RUNINFRA_KEY'],
        models: [
          {
            id: 'runinfra-model',
            name: 'RunInfra Model',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
            temperature: true,
          },
        ],
      };
    }
    if (id === 'abliteration-ai') {
      return {
        id: 'abliteration-ai',
        name: 'Abliteration',
        baseUrl: 'https://api.abliteration.ai/v1',
        requiredEnvVars: ['ABLITERATION_SECRET'],
        models: [
          {
            id: 'abliteration-model',
            name: 'Abliteration Model',
            contextWindow: 16_000,
            inputPrice: 0,
            outputPrice: 0,
            temperature: true,
          },
        ],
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
      .prepare("DELETE FROM app_settings WHERE key = 'ai_enabled'")
      .run();
    const { getProvider } = await import('./models-dev');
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

  it('configures keyless and keyed loopback endpoints and dispatches local HTTP/HTTPS requests without Authorization when keyless', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient, isAiProcessingConfigured } =
      await import('./runtime');
    const db = getDb();
    const now = Date.now();

    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '127.0.0.1', family: 4 }] as never,
    );
    const fetchMock = vi.fn().mockImplementation(async () =>
      Response.json({
        choices: [{ message: { content: 'Loopback summary.' } }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const emptyCreds = encrypt(JSON.stringify({}));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-keyless-loopback',
      'openai',
      'llama3.2:3b',
      emptyCreds.encrypted,
      emptyCreds.nonce,
      'http://localhost:11434/v1',
      now,
      now,
    );

    expect(isAiProcessingConfigured()).toBe(true);
    const keylessClient = await getConfiguredAiClient();
    expect(keylessClient).not.toBeNull();
    await expect(
      keylessClient?.completeChat('System.', 'Local article body'),
    ).resolves.toBe('Loopback summary.');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://localhost:11434/v1/chat/completions',
    );
    expect(
      fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>,
    ).not.toHaveProperty('Authorization');

    // Keyed HTTPS loopback includes Authorization header
    const keyedCreds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'local-secret' }),
    );
    db.prepare(
      'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, custom_base_url = ? WHERE id = ?',
    ).run(
      keyedCreds.encrypted,
      keyedCreds.nonce,
      'https://[::1]:11434/v1',
      'cfg-keyless-loopback',
    );

    const keyedClient = await getConfiguredAiClient();
    await expect(
      keyedClient?.completeChat('System.', 'Local article body'),
    ).resolves.toBe('Loopback summary.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://[::1]:11434/v1/chat/completions',
    );
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer local-secret',
    });

    // Non-loopback keyless config remains unconfigured and returns null
    db.prepare(
      'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ?, custom_base_url = ? WHERE id = ?',
    ).run(
      emptyCreds.encrypted,
      emptyCreds.nonce,
      'https://public.example/v1',
      'cfg-keyless-loopback',
    );
    expect(isAiProcessingConfigured()).toBe(false);
    expect(await getConfiguredAiClient()).toBeNull();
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

  it('falls back to custom_base_url when models.dev throws on a cold cache and returns null without one', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getProvider } = await import('./models-dev');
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

    await expect(getConfiguredAiClient()).resolves.toBeNull();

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
});
