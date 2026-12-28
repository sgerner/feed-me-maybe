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

  function postTest(
    body: unknown,
    sessionId = 'test-session',
    signal?: AbortSignal,
  ) {
    return POST({
      request: new Request('http://localhost/api/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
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

  it('forwards model capability flags and expands probe token budget for reasoning models like deepseek/deepseek-r1 and o3-mini', async () => {
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    vi.mocked(getProvider).mockImplementation((async (id: string) => {
      if (id === 'openrouter') {
        return {
          id: 'openrouter',
          name: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          requiredEnvVars: ['OPENROUTER_API_KEY'],
          models: [
            {
              id: 'deepseek/deepseek-r1',
              name: 'DeepSeek R1',
              contextWindow: 128_000,
              inputPrice: 0.55,
              outputPrice: 2.19,
              reasoning: true,
              structuredOutput: true,
              temperature: true,
            },
          ],
        };
      }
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
              reasoning: true,
              structuredOutput: true,
              temperature: false,
            },
          ],
        };
      }
      return undefined;
    }) as never);

    const observedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        observedBodies.push(parsed);
        const budget = Number(
          parsed.max_completion_tokens ?? parsed.max_tokens ?? 0,
        );
        if (budget <= 64) {
          return Response.json({
            model: parsed.model,
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content: '',
                  reasoning: 'Thinking about Ping...',
                },
              },
            ],
          });
        }
        return Response.json({
          model: parsed.model,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: 'OK',
                reasoning: 'Short thought.',
              },
            },
          ],
        });
      }),
    );

    const r1Res = await postTest({
      providerId: 'openrouter',
      modelId: 'deepseek/deepseek-r1',
      config: { OPENROUTER_API_KEY: 'sk-or-test-key' },
      customBaseUrl: '',
    });
    expect(r1Res.status).toBe(200);
    const r1Payload = await r1Res.json();
    expect(r1Payload).toMatchObject({
      ok: true,
      status: 200,
      model: 'deepseek/deepseek-r1',
      error: null,
    });
    expect(observedBodies[0]).toMatchObject({
      model: 'deepseek/deepseek-r1',
      max_tokens: 1024,
      reasoning: { effort: 'low' },
    });
    expect(observedBodies[0]).not.toHaveProperty('max_completion_tokens');

    const o3Res = await postTest({
      providerId: 'openai',
      modelId: 'o3-mini',
      config: { OPENAI_API_KEY: 'sk-openai-test-key' },
      customBaseUrl: '',
    });
    expect(o3Res.status).toBe(200);
    const o3Payload = await o3Res.json();
    expect(o3Payload).toMatchObject({
      ok: true,
      status: 200,
      model: 'o3-mini',
      error: null,
    });
    expect(observedBodies[1]).toMatchObject({
      model: 'o3-mini',
      max_completion_tokens: 1024,
      reasoning_effort: 'low',
    });
    expect(observedBodies[1]).not.toHaveProperty('max_tokens');
    expect(observedBodies[1]).not.toHaveProperty('temperature');
  });

  it('redacts secrets crossing truncation boundaries in probe errors (400 chars) and resolved model names (200 chars)', async () => {
    const candidateSecret = 'probe-boundary-secret-1234567890';
    const leakedPrefix = candidateSecret.slice(0, 8);

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(
          new Error(`   \n${'e'.repeat(385)}${candidateSecret} failed`),
        )
        .mockRejectedValueOnce(
          new Error(`${'f'.repeat(395)}${candidateSecret}`),
        )
        .mockResolvedValueOnce(
          Response.json({
            model: `  ${'m'.repeat(185)}${candidateSecret}-v1  `,
            choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            model: `${'n'.repeat(195)}${candidateSecret}`,
            choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            model: '   ',
            choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
          }),
        ),
    );

    const probeBody = {
      providerId: 'openai',
      modelId: 'gpt-4o-mini',
      config: { OPENAI_API_KEY: candidateSecret },
      customBaseUrl: '',
    };

    const errRes = await postTest(probeBody);
    expect(errRes.status).toBe(200);
    const errPayload = await errRes.json();
    expect(errPayload.ok).toBe(false);
    expect(errPayload.error).toContain('[REDACTED]');
    expect(errPayload.error).not.toContain(candidateSecret);
    expect(errPayload.error).not.toContain(leakedPrefix);
    expect(errPayload.error.length).toBeLessThanOrEqual(400);

    const tightErrRes = await postTest(probeBody);
    expect(tightErrRes.status).toBe(200);
    const tightErrPayload = await tightErrRes.json();
    expect(tightErrPayload.ok).toBe(false);
    expect(tightErrPayload.error).not.toContain(candidateSecret);
    expect(tightErrPayload.error).not.toContain(candidateSecret.slice(0, 5));
    expect(tightErrPayload.error.length).toBeLessThanOrEqual(400);

    const modelRes = await postTest(probeBody);
    expect(modelRes.status).toBe(200);
    const modelPayload = await modelRes.json();
    expect(modelPayload.ok).toBe(true);
    expect(modelPayload.model).toContain('[REDACTED]');
    expect(modelPayload.model).not.toContain(candidateSecret);
    expect(modelPayload.model).not.toContain(leakedPrefix);
    expect(modelPayload.model.length).toBeLessThanOrEqual(200);

    const tightModelRes = await postTest(probeBody);
    expect(tightModelRes.status).toBe(200);
    const tightModelPayload = await tightModelRes.json();
    expect(tightModelPayload.ok).toBe(true);
    expect(tightModelPayload.model).not.toContain(candidateSecret);
    expect(tightModelPayload.model).not.toContain(candidateSecret.slice(0, 5));
    expect(tightModelPayload.model.length).toBeLessThanOrEqual(200);

    const blankModelRes = await postTest(probeBody);
    expect(blankModelRes.status).toBe(200);
    const blankModelPayload = await blankModelRes.json();
    expect(blankModelPayload).toMatchObject({
      ok: true,
      model: 'gpt-4o-mini',
    });
  });

  it('falls back to persisted catalog snapshot for base URL, named credentials, and model flags during models.dev outages, and rejects without a matching snapshot', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getProvider } = await import('#lib/server/ai/models-dev.ts');
    const { savePersistedCatalogProviderSnapshot } =
      await import('#lib/server/ai/catalog-snapshot.ts');
    const db = getDb();
    const now = Date.now();
    const storedSecret = 'sk-outage-snapshot-openai-key';
    const encrypted = encrypt(JSON.stringify({ OPENAI_API_KEY: storedSecret }));

    db.prepare(
      `INSERT INTO provider_configs
       (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
       VALUES ('cfg-outage', 'openai', 'o3-mini', ?, ?, NULL, 1, ?, ?)`,
    ).run(encrypted.encrypted, encrypted.nonce, now, now);

    savePersistedCatalogProviderSnapshot(
      {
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
            reasoning: true,
            structuredOutput: true,
            temperature: false,
          },
        ],
      },
      'o3-mini',
      now,
      db,
    );

    vi.mocked(getProvider).mockRejectedValue(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );

    let seenUrl = '';
    let seenAuth = '';
    let seenBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        seenUrl = url;
        seenAuth = new Headers(init?.headers).get('authorization') ?? '';
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          model: 'o3-mini',
          choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
        });
      }),
    );

    const okRes = await postTest({
      providerId: 'openai',
      modelId: 'o3-mini',
      config: {},
      customBaseUrl: '',
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      status: 200,
      model: 'o3-mini',
      error: null,
    });
    expect(seenUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(seenAuth).toBe(`Bearer ${storedSecret}`);
    expect(seenBody).toMatchObject({
      model: 'o3-mini',
      max_completion_tokens: 1024,
      reasoning_effort: 'low',
    });
    expect(seenBody).not.toHaveProperty('temperature');

    // Different provider without a matching snapshot is still rejected with HTTP 400
    const missingSnapshotRes = await postTest({
      providerId: 'openrouter',
      modelId: 'openai/gpt-4o-mini',
      config: { OPENROUTER_API_KEY: 'sk-or-test' },
      customBaseUrl: '',
    });
    expect(missingSnapshotRes.status).toBe(400);
    expect(await missingSnapshotRes.json()).toMatchObject({
      ok: false,
      error:
        'Model registry is unreachable. Enter a custom base URL to test this connection.',
    });
  });

  it('propagates request.signal to abort upstream fetch immediately and distinguishes cancellation from 10s timeout', async () => {
    const controller = new AbortController();
    let upstreamSignal: AbortSignal | null | undefined;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        upstreamSignal = init?.signal;
        markFetchStarted();
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(
                new DOMException('The operation was aborted.', 'AbortError'),
              );
            },
            { once: true },
          );
        });
      }),
    );

    const responsePromise = postTest(
      {
        providerId: 'custom',
        modelId: 'llama3.2:latest',
        customBaseUrl: 'http://127.0.0.1:11434/v1',
        config: {},
      },
      'test-session',
      controller.signal,
    );

    await fetchStarted;
    expect(upstreamSignal?.aborted).toBe(false);
    controller.abort();
    expect(upstreamSignal?.aborted).toBe(true);

    const abortedRes = await responsePromise;
    expect(abortedRes.status).toBe(200);
    expect(await abortedRes.json()).toMatchObject({
      ok: false,
      status: null,
      model: null,
      error: 'Connection test was cancelled.',
    });

    // Pre-aborted request.signal short-circuits without calling upstream fetch
    const preAbortedController = new AbortController();
    preAbortedController.abort();
    const fetchNeverCalled = vi.fn();
    vi.stubGlobal('fetch', fetchNeverCalled);

    const preAbortedRes = await postTest(
      {
        providerId: 'custom',
        modelId: 'llama3.2:latest',
        customBaseUrl: 'http://127.0.0.1:11434/v1',
        config: {},
      },
      'test-session',
      preAbortedController.signal,
    );
    expect(preAbortedRes.status).toBe(200);
    expect(await preAbortedRes.json()).toMatchObject({
      ok: false,
      status: null,
      durationMs: 0,
      model: null,
      error: 'Connection test was cancelled.',
    });
    expect(fetchNeverCalled).not.toHaveBeenCalled();

    // Non-request-aborted AbortError still reports the 10s timeout message
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(
          new DOMException('The operation was aborted.', 'AbortError'),
        ),
    );
    const timeoutAbortRes = await postTest({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      customBaseUrl: 'http://127.0.0.1:11434/v1',
      config: {},
    });
    expect(timeoutAbortRes.status).toBe(200);
    expect(await timeoutAbortRes.json()).toMatchObject({
      ok: false,
      status: null,
      model: null,
      error: 'Connection test timed out after 10s.',
    });
  });
});
