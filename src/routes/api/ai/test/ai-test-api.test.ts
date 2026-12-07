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
            id: 'gpt-4o-mini',
            name: 'GPT-4o mini',
            contextWindow: 128_000,
            inputPrice: 0.15,
            outputPrice: 0.6,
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

import { POST } from './+server';

describe('POST /api/ai/test', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-ai-test-api-');
  });

  beforeEach(async () => {
    testDb.reset();
    testDb.db
      .prepare(
        "DELETE FROM app_settings WHERE key IN ('ai_enabled', 'ai_config_revision')",
      )
      .run();
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    vi.mocked(getProvider).mockImplementation(defaultGetProvider);
    vi.spyOn(dns, 'lookup').mockImplementation((async (hostname: string) => {
      if (hostname === 'localhost') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    }) as never);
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

  function postTest(body: unknown, sessionId = 'test-session') {
    return POST({
      request: new Request('http://localhost/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      locals: sessionId ? { sessionId } : {},
    } as Parameters<typeof POST>[0]);
  }

  it('probes a keyless loopback custom endpoint without mutating database state', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        model: 'llama3.2:3b-instruct-q4_K_M',
        choices: [
          {
            finish_reason: 'stop',
            message: { content: 'OK' },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await postTest({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      customBaseUrl: 'http://127.0.0.1:11434/v1/',
      config: {},
    });

    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      ok: true,
      status: 200,
      model: 'llama3.2:3b-instruct-q4_K_M',
      error: null,
    });
    expect(typeof result.durationMs).toBe('number');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe('http://127.0.0.1:11434/v1/chat/completions');
    const headers = new Headers(calledInit.headers);
    expect(headers.has('authorization')).toBe(false);

    // Database state must remain completely untouched
    const { getDb } = await import('#lib/server/db/index.ts');
    const { getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const db = getDb();
    expect(
      db.prepare('SELECT COUNT(*) FROM provider_configs').pluck().get(),
    ).toBe(0);
    expect(getAiConfigRevision(db)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) FROM jobs').pluck().get()).toBe(0);
  });

  it('reuses encrypted stored credentials when testing a saved provider with blank API key and leaves stored credentials unchanged when testing a candidate key', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { decryptProviderCredentials } =
      await import('#lib/server/ai/credentials.ts');
    const { advanceAiConfigRevision, getAiConfigRevision } =
      await import('#lib/server/ai/config-revision.ts');
    const db = getDb();
    const now = Date.now();
    const storedSecret = 'sk-stored-openai-secret-9999';
    const encrypted = encrypt(JSON.stringify({ OPENAI_API_KEY: storedSecret }));

    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-saved', 'openai', 'gpt-4o-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(encrypted.encrypted, encrypted.nonce, now, now);
    advanceAiConfigRevision(now, db);
    const revBefore = getAiConfigRevision(db);

    const seenAuthHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('authorization') ?? '');
        return Response.json({
          model: 'gpt-4o-mini-2024-07-18',
          choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
        });
      }),
    );

    // 1. Blank config reuses stored encrypted credential
    const blankKeyTest = await postTest({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      config: {},
      customBaseUrl: '',
    });
    expect(blankKeyTest.status).toBe(200);
    const blankPayload = await blankKeyTest.json();
    expect(blankPayload).toMatchObject({
      ok: true,
      status: 200,
      model: 'gpt-4o-mini-2024-07-18',
      error: null,
    });
    expect(JSON.stringify(blankPayload)).not.toContain(storedSecret);
    expect(seenAuthHeaders[0]).toBe(`Bearer ${storedSecret}`);

    // 2. Typing a candidate key probes with the candidate key without overwriting DB
    const candidateSecret = 'sk-candidate-unsaved-1234';
    const candidateKeyTest = await postTest({
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      config: { OPENAI_API_KEY: candidateSecret },
      customBaseUrl: '',
    });
    expect(candidateKeyTest.status).toBe(200);
    expect(seenAuthHeaders[1]).toBe(`Bearer ${candidateSecret}`);

    const savedRow = db
      .prepare(
        'SELECT api_key_encrypted, api_key_nonce, updated_at FROM provider_configs WHERE id = ?',
      )
      .get('cfg-saved') as {
      api_key_encrypted: string;
      api_key_nonce: string;
      updated_at: number;
    };
    expect(savedRow.updated_at).toBe(now);
    expect(
      decryptProviderCredentials(
        savedRow.api_key_encrypted,
        savedRow.api_key_nonce,
      ),
    ).toEqual({ OPENAI_API_KEY: storedSecret });
    expect(getAiConfigRevision(db)).toBe(revBefore);
  });

  it('enforces SSRF protections against private LAN IPs, non-loopback HTTP, and DNS rebinding to private ranges', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    for (const unsafeUrl of [
      'http://192.168.1.50:11434/v1',
      'https://10.0.0.12:8443/v1',
      'http://public.example/v1',
      'https://user:pass@public.example/v1',
    ]) {
      const res = await postTest({
        providerId: 'custom',
        modelId: 'llama3',
        customBaseUrl: unsafeUrl,
        config: { apiKey: 'sk-test-secret' },
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.ok).toBe(false);
    }

    // Host resolving to private IP via DNS is blocked before fetch
    vi.spyOn(dns, 'lookup').mockResolvedValueOnce([
      { address: '192.168.10.25', family: 4 },
    ] as never);
    const dnsRebound = await postTest({
      providerId: 'custom',
      modelId: 'llama3',
      customBaseUrl: 'https://rebind.example/v1',
      config: { apiKey: 'sk-test-secret' },
    });
    expect(dnsRebound.status).toBe(400);
    expect((await dnsRebound.json()).error).toContain('public HTTPS host');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('redacts secrets from upstream HTTP errors and handles network timeouts cleanly', async () => {
    const rawSecret = 'my-custom-bearer-secret-xyz987';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: `Invalid key ${rawSecret} and token sk-live-secret99999999 or Authorization: Bearer ${rawSecret}`,
            },
          }),
          {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      ),
    );

    const unauthorized = await postTest({
      providerId: 'custom',
      modelId: 'custom-model',
      customBaseUrl: 'https://llm.example/v1',
      config: { apiKey: rawSecret },
    });
    expect(unauthorized.status).toBe(200);
    const unauthPayload = await unauthorized.json();
    expect(unauthPayload.ok).toBe(false);
    expect(unauthPayload.status).toBe(401);
    expect(unauthPayload.error).toContain('HTTP 401');
    expect(unauthPayload.error).toContain('[REDACTED]');
    expect(JSON.stringify(unauthPayload)).not.toContain(rawSecret);
    expect(JSON.stringify(unauthPayload)).not.toContain(
      'sk-live-secret99999999',
    );

    // Timeout error
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(
          new DOMException('The operation was aborted', 'TimeoutError'),
        ),
    );
    const timedOut = await postTest({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      customBaseUrl: 'http://127.0.0.1:11434/v1',
      config: {},
    });
    expect(timedOut.status).toBe(200);
    const timeoutPayload = await timedOut.json();
    expect(timeoutPayload).toMatchObject({
      ok: false,
      status: null,
      model: null,
      error: 'Connection test timed out after 10s.',
    });
  });

  it('rejects unauthenticated loopback connection probes with HTTP 409 when stored credentials fail decryption', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const db = getDb();
    const now = Date.now();
    const previousSecret = process.env.APP_SECRET;
    const secretA = 'a'.repeat(32);
    const secretB = 'b'.repeat(32);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    try {
      process.env.APP_SECRET = secretA;
      const stored = encrypt(
        JSON.stringify({ apiKey: 'loopback-gateway-key' }),
      );
      db.prepare(
        `INSERT INTO provider_configs
           (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES ('cfg-loopback-mismatch', 'custom', 'llama3.2:latest', ?, ?, 'http://127.0.0.1:11434/v1', 1, ?, ?)`,
      ).run(stored.encrypted, stored.nonce, now, now);

      process.env.APP_SECRET = secretB;
      const mismatchProbe = await postTest({
        providerId: 'custom',
        modelId: 'llama3.2:latest',
        customBaseUrl: 'http://127.0.0.1:11434/v1',
        config: {},
      });
      expect(mismatchProbe.status).toBe(409);
      const payload = await mismatchProbe.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toContain('Restore APP_SECRET or clear');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });
});
