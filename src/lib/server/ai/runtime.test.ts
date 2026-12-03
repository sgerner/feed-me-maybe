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
        name: 'Multi Key',
        baseUrl: 'https://1.1.1.1/v1',
        requiredEnvVars: ['PRIMARY_API_KEY', 'SECONDARY_API_KEY', 'ORG_ID'],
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
      .prepare("DELETE FROM app_settings WHERE key = 'ai_enabled'")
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

  it('prefers rotated provider credentials over legacy apiKey and sibling entries on outbound calls', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { mergeProviderCredentials } = await import('./credentials');
    const { getConfiguredAiClient } = await import('./runtime');
    const db = getDb();
    const now = Date.now();

    const fetchMock = vi.fn().mockImplementation(async () =>
      Response.json({
        choices: [{ message: { content: 'Short summary.' } }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      // Pre-existing row with both legacy apiKey and rotated OPENAI_API_KEY
      const shadowed = encrypt(
        JSON.stringify({
          apiKey: 'sk-old-revoked',
          OPENAI_API_KEY: 'sk-rotated-openai',
        }),
      );
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        'cfg-shadowed',
        'openai',
        'gpt-active',
        shadowed.encrypted,
        shadowed.nonce,
        'https://1.1.1.1/v1',
        now,
        now,
      );

      const openaiClient = await getConfiguredAiClient();
      expect(openaiClient).not.toBeNull();
      await openaiClient!.completeChat('System', 'Article body');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
        Authorization: 'Bearer sk-rotated-openai',
      });

      // Multi-field provider rotation from PRIMARY_API_KEY to SECONDARY_API_KEY
      const initialMulti = mergeProviderCredentials(
        {},
        { PRIMARY_API_KEY: 'key-primary-old', ORG_ID: 'org-42' },
        ['PRIMARY_API_KEY', 'SECONDARY_API_KEY', 'ORG_ID'],
      );
      const rotatedMulti = mergeProviderCredentials(
        initialMulti,
        { SECONDARY_API_KEY: 'key-secondary-new' },
        ['PRIMARY_API_KEY', 'SECONDARY_API_KEY', 'ORG_ID'],
      );
      expect(rotatedMulti).toEqual({
        ORG_ID: 'org-42',
        SECONDARY_API_KEY: 'key-secondary-new',
      });

      db.prepare('DELETE FROM provider_configs').run();
      const multiEncrypted = encrypt(JSON.stringify(rotatedMulti));
      db.prepare(
        'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)',
      ).run(
        'cfg-multi',
        'multi-key-provider',
        'multi-model',
        multiEncrypted.encrypted,
        multiEncrypted.nonce,
        now,
        now,
      );

      const multiClient = await getConfiguredAiClient();
      expect(multiClient).not.toBeNull();
      await multiClient!.completeChat('System', 'Article body');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe(
        'https://1.1.1.1/v1/chat/completions',
      );
      expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({
        Authorization: 'Bearer key-secondary-new',
      });
    } finally {
      vi.unstubAllGlobals();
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

  it('supports keyless and keyed loopback custom_base_url while never enabling loopback for catalog baseUrls', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('./crypto');
    const { getProvider } = await import('./models-dev');
    const { getConfiguredAiClient, isAiProcessingConfigured } =
      await import('./runtime');
    const db = getDb();
    const now = Date.now();

    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
    ] as never);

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
            { finish_reason: 'stop', message: { content: 'local-ok' } },
          ],
        });
      }),
    );

    // 1. Keyless HTTP and HTTPS loopback custom_base_url are configured and omit Authorization.
    const emptyCreds = encrypt(JSON.stringify({}));
    db.prepare(
      'INSERT INTO provider_configs (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
    ).run(
      'cfg-loopback',
      'openai',
      'llama3.2:3b',
      emptyCreds.encrypted,
      emptyCreds.nonce,
      'http://127.0.0.1:11434/v1',
      now,
      now,
    );

    expect(isAiProcessingConfigured()).toBe(true);
    const keylessHttpClient = await getConfiguredAiClient();
    expect(keylessHttpClient).not.toBeNull();
    expect(await keylessHttpClient!.completeChat('sys', 'hi')).toBe('local-ok');

    db.prepare(
      'UPDATE provider_configs SET custom_base_url = ? WHERE id = ?',
    ).run('https://localhost:8443/v1', 'cfg-loopback');
    expect(isAiProcessingConfigured()).toBe(true);
    const keylessHttpsClient = await getConfiguredAiClient();
    expect(keylessHttpsClient).not.toBeNull();
    expect(await keylessHttpsClient!.completeChat('sys', 'hi')).toBe(
      'local-ok',
    );

    // 2. Keyed loopback sends Bearer token.
    const keyedCreds = encrypt(
      JSON.stringify({ OPENAI_API_KEY: 'local-secret' }),
    );
    db.prepare(
      'UPDATE provider_configs SET api_key_encrypted = ?, api_key_nonce = ? WHERE id = ?',
    ).run(keyedCreds.encrypted, keyedCreds.nonce, 'cfg-loopback');
    const keyedLoopbackClient = await getConfiguredAiClient();
    expect(await keyedLoopbackClient!.completeChat('sys', 'hi')).toBe(
      'local-ok',
    );

    expect(seenCalls).toEqual([
      { url: 'http://127.0.0.1:11434/v1/chat/completions', auth: null },
      { url: 'https://localhost:8443/v1/chat/completions', auth: null },
      {
        url: 'https://localhost:8443/v1/chat/completions',
        auth: 'Bearer local-secret',
      },
    ]);

    // 3. Configured localhost AI endpoints reject empty, public, and mixed DNS answer sets before sending requests.
    const lookupSpy = vi.spyOn(dns, 'lookup');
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
        keyedLoopbackClient!.completeChat('sys', 'hi'),
      ).rejects.toMatchObject({ code: 'private_network' });
    }
    expect(seenCalls).toHaveLength(3);

    // 4. Without an explicit custom_base_url, catalog baseUrls never receive allowLoopback.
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

    const catalogClient = await getConfiguredAiClient();
    expect(catalogClient).not.toBeNull();
    await expect(
      catalogClient!.completeChat('sys', 'hi'),
    ).rejects.toMatchObject({ code: 'private_network' });
    expect(seenCalls).toHaveLength(3);
  });
});
