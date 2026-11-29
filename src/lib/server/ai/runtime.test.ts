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

vi.mock('./models-dev', () => ({
  getProvider: vi.fn(async (id: string) => {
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
    return undefined;
  }),
}));

describe('AI runtime configuration', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-ai-runtime-');
  });

  beforeEach(() => {
    testDb.reset();
    testDb.db
      .prepare("DELETE FROM app_settings WHERE key = 'ai_enabled'")
      .run();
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
    const dns = await import('node:dns/promises');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getConfiguredAiClient, isAiProcessingConfigured } =
      await import('./runtime');
    const db = getDb();
    const now = Date.now();

    vi.spyOn(dns.default, 'lookup').mockImplementation(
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
});
