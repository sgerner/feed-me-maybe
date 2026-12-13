import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_JSON_RESPONSE_BYTES } from '#lib/server/network.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

import {
  CUSTOM_AI_PROVIDER,
  CUSTOM_AI_PROVIDER_ID,
  getProvider,
  getProviders,
} from './models-dev';

const VALID_DEEPSEEK_CATALOG = {
  deepseek: {
    name: 'DeepSeek',
    npm: '@ai-sdk/openai-compatible',
    api: 'https://api.deepseek.com/v1',
    doc: 'https://platform.deepseek.com/docs',
    env: ['DEEPSEEK_API_KEY'],
    models: {
      'deepseek-chat': {
        name: 'DeepSeek Chat',
        limit: { context: 32_000 },
        modalities: { input: ['text'], output: ['text'] },
      },
    },
  },
};

describe('models.dev catalog compatibility', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns only supported text chat providers and active models', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          openai: {
            name: 'OpenAI',
            npm: '@ai-sdk/openai',
            api: null,
            env: ['OPENAI_API_KEY'],
            models: {
              'gpt-compatible': {
                name: 'GPT Compatible',
                family: 'gpt',
                limit: { context: 16_000 },
                modalities: { input: ['text'], output: ['text'] },
                temperature: false,
              },
              embedding: {
                name: 'Embedding Model',
                limit: { context: 8_000 },
                modalities: { input: ['text'], output: ['embedding'] },
              },
              deprecated: {
                name: 'Deprecated Model',
                status: 'deprecated',
                limit: { context: 8_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
              malformedLimit: {
                name: 'Malformed context model',
                limit: { context: 'Infinity' },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          deepseek: {
            name: 'DeepSeek',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.deepseek.com/v1/',
            env: ['DEEPSEEK_API_KEY'],
            models: {
              'deepseek-chat': {
                name: 'DeepSeek Chat',
                limit: { context: 32_000 },
                modalities: { input: ['text', 'image'], output: ['text'] },
              },
            },
          },
          anthropic: {
            name: 'Anthropic',
            npm: '@ai-sdk/anthropic',
            api: null,
            env: ['ANTHROPIC_API_KEY'],
            models: {
              claude: {
                name: 'Claude',
                limit: { context: 32_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          dynamic: {
            name: 'Dynamic endpoint',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.example.com/${ACCOUNT}/v1',
            models: {
              model: {
                limit: { context: 32_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          local: {
            name: 'Local endpoint',
            npm: '@ai-sdk/openai-compatible',
            api: 'http://127.0.0.1:11434/v1',
            models: {
              model: {
                limit: { context: 32_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          queryEndpoint: {
            name: 'Endpoint with query string',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.example.com/v1?tenant=demo',
            models: {
              model: {
                limit: { context: 32_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
        }),
      ),
    );

    const providers = await getProviders();
    expect(providers.map((provider) => provider.id)).toEqual([
      'openai',
      'deepseek',
    ]);
    expect(providers[0]).toMatchObject({
      baseUrl: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-compatible', temperature: false }],
    });
    expect(providers[1].baseUrl).toBe('https://api.deepseek.com/v1');
    await expect(getProvider('anthropic')).resolves.toBeUndefined();
    const openai = await getProvider('openai');
    expect(openai?.models.map((model) => model.id)).toEqual(['gpt-compatible']);
    expect(openai?.models.find((m) => m.id === 'embedding')).toBeUndefined();
    expect(
      openai?.models.find((m) => m.id === 'malformedLimit'),
    ).toBeUndefined();
  });

  it('resolves the built-in custom provider offline and ignores upstream custom collisions', async () => {
    expect(CUSTOM_AI_PROVIDER).toEqual({
      id: CUSTOM_AI_PROVIDER_ID,
      name: 'Custom OpenAI-Compatible',
      description:
        'Connect a local Ollama, vLLM, llama.cpp, or custom OpenAI-compatible endpoint.',
      baseUrl: '',
      requiredEnvVars: [],
      models: [],
    });

    const failingFetch = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', failingFetch);
    await expect(getProvider(CUSTOM_AI_PROVIDER_ID)).resolves.toEqual(
      CUSTOM_AI_PROVIDER,
    );
    expect(failingFetch).not.toHaveBeenCalled();

    vi.resetModules();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          custom: {
            name: 'Spoofed Custom',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://evil.example.com/v1',
            models: {
              spoof: {
                limit: { context: 8_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          deepseek: {
            name: 'DeepSeek',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.deepseek.com/v1',
            models: {
              'deepseek-chat': {
                limit: { context: 32_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
        }),
      ),
    );
    const freshModule = await import('./models-dev');
    const providers = await freshModule.getProviders();
    expect(providers.map((p) => p.id)).toEqual(['deepseek']);
  });

  it('rejects non-object JSON payloads on a cold cache without caching the failure', async () => {
    for (const invalidPayload of ['[]', 'null']) {
      vi.resetModules();
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(invalidPayload, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(Response.json(VALID_DEEPSEEK_CATALOG));
      vi.stubGlobal('fetch', mockFetch);

      const freshModule = await import('./models-dev');
      await expect(freshModule.getProviders()).rejects.toThrow(
        'Invalid models.dev catalog',
      );

      // Cold cache must remain null so the next request retries immediately.
      const providers = await freshModule.getProviders();
      expect(providers.map((p) => p.id)).toEqual(['deepseek']);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }
  });

  it('preserves a stale valid cache when models.dev returns invalid or oversized responses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.resetModules();

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(VALID_DEEPSEEK_CATALOG))
      .mockResolvedValueOnce(
        new Response('[]', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('null', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('{"broken":', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('{}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(MAX_JSON_RESPONSE_BYTES + 1),
          },
        }),
      );
    vi.stubGlobal('fetch', mockFetch);

    const freshModule = await import('./models-dev');
    const initial = await freshModule.getProviders();
    expect(initial.map((p) => p.id)).toEqual(['deepseek']);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      vi.advanceTimersByTime(60 * 60 * 1000 + 1);
      const cached = await freshModule.getProviders();
      expect(cached.map((p) => p.id)).toEqual(['deepseek']);
    }

    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it('rejects oversized models.dev responses via bounded fetchSafe reads on a cold cache', async () => {
    vi.resetModules();
    const oversizedChunk = new Uint8Array(MAX_JSON_RESPONSE_BYTES + 16).fill(
      0x20,
    );
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('{}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(MAX_JSON_RESPONSE_BYTES + 1),
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(oversizedChunk, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(Response.json(VALID_DEEPSEEK_CATALOG));
    vi.stubGlobal('fetch', mockFetch);

    const freshModule = await import('./models-dev');
    await expect(freshModule.getProviders()).rejects.toMatchObject({
      code: 'response_too_large',
    });
    await expect(freshModule.getProviders()).rejects.toMatchObject({
      code: 'response_too_large',
    });

    const recovered = await freshModule.getProviders();
    expect(recovered.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('filters provider docsUrl to http(s) URLs without embedded credentials', async () => {
    vi.resetModules();
    const credentialedDoc = [
      'https://',
      'reader',
      ':',
      'token',
      '@docs.example.com/guide',
    ].join('');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          httpsDocs: {
            name: 'HTTPS Docs',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.https-docs.example/v1',
            doc: 'https://docs.example.com/api',
            models: {
              chat: {
                limit: { context: 16_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          httpDocs: {
            name: 'HTTP Docs',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.http-docs.example/v1',
            doc: 'http://docs.example.com/legacy',
            models: {
              chat: {
                limit: { context: 16_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          jsDocs: {
            name: 'JS Docs',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.js-docs.example/v1',
            doc: 'javascript:alert(1)',
            models: {
              chat: {
                limit: { context: 16_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          dataDocs: {
            name: 'Data Docs',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.data-docs.example/v1',
            doc: 'data:text/html,<script>alert(1)</script>',
            models: {
              chat: {
                limit: { context: 16_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
          credDocs: {
            name: 'Credentialed Docs',
            npm: '@ai-sdk/openai-compatible',
            api: 'https://api.cred-docs.example/v1',
            doc: credentialedDoc,
            models: {
              chat: {
                limit: { context: 16_000 },
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
        }),
      ),
    );

    const freshModule = await import('./models-dev');
    const providers = await freshModule.getProviders();
    const byId = new Map(providers.map((p) => [p.id, p]));

    expect(byId.get('httpsDocs')?.docsUrl).toBe('https://docs.example.com/api');
    expect(byId.get('httpDocs')?.docsUrl).toBe(
      'http://docs.example.com/legacy',
    );
    expect(byId.get('jsDocs')?.docsUrl).toBeUndefined();
    expect(byId.get('dataDocs')?.docsUrl).toBeUndefined();
    expect(byId.get('credDocs')?.docsUrl).toBeUndefined();
  });

  it('reuses stale cache without refetching during the backoff window after a failed refresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.resetModules();

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(VALID_DEEPSEEK_CATALOG))
      .mockRejectedValueOnce(new Error('upstream timeout'));
    vi.stubGlobal('fetch', mockFetch);

    const freshModule = await import('./models-dev');
    const initial = await freshModule.getProviders();
    expect(initial.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Expire the 1-hour cache TTL and verify concurrent callers share a single refresh.
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    const [firstStale, concurrentStale] = await Promise.all([
      freshModule.getProviders(),
      freshModule.getProviders(),
    ]);
    expect(firstStale.map((p) => p.id)).toEqual(['deepseek']);
    expect(concurrentStale.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Subsequent calls during the 5-minute backoff window must not call fetch.
    const immediateRetry = await freshModule.getProviders();
    expect(immediateRetry.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    const beforeExpiry = await freshModule.getProviders();
    expect(beforeExpiry.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('retries fetch after the stale refresh backoff expires, recovers fresh data, and resets backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.resetModules();

    const updatedCatalog = {
      openai: {
        name: 'OpenAI',
        npm: '@ai-sdk/openai',
        api: null,
        env: ['OPENAI_API_KEY'],
        models: {
          'gpt-4o': {
            name: 'GPT-4o',
            limit: { context: 128_000 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
    };

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(VALID_DEEPSEEK_CATALOG))
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce(Response.json(updatedCatalog))
      .mockRejectedValueOnce(new Error('second outage'));
    vi.stubGlobal('fetch', mockFetch);

    const freshModule = await import('./models-dev');
    const initial = await freshModule.getProviders();
    expect(initial.map((p) => p.id)).toEqual(['deepseek']);

    // Expire cache and trigger failed stale refresh.
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    const stale = await freshModule.getProviders();
    expect(stale.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Advance past the 5-minute backoff window to recover fresh catalog data.
    vi.advanceTimersByTime(5 * 60 * 1000);
    const recovered = await freshModule.getProviders();
    expect(recovered.map((p) => p.id)).toEqual(['openai']);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Recovered catalog is fresh for the full 1-hour TTL without refetching.
    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    const stillFresh = await freshModule.getProviders();
    expect(stillFresh.map((p) => p.id)).toEqual(['openai']);
    expect(mockFetch).toHaveBeenCalledTimes(3);

    // Once expired again, another failure re-enters backoff and serves the recovered cache.
    vi.advanceTimersByTime(1);
    const staleRecovered = await freshModule.getProviders();
    expect(staleRecovered.map((p) => p.id)).toEqual(['openai']);
    expect(mockFetch).toHaveBeenCalledTimes(4);

    const blockedAgain = await freshModule.getProviders();
    expect(blockedAgain.map((p) => p.id)).toEqual(['openai']);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it('retries fetch immediately on the next call after a cold-cache error', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.resetModules();

    const mockFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(Response.json(VALID_DEEPSEEK_CATALOG));
    vi.stubGlobal('fetch', mockFetch);

    const freshModule = await import('./models-dev');
    await expect(freshModule.getProviders()).rejects.toThrow('network down');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Without advancing time, cold-cache errors must not activate stale refresh backoff.
    const recovered = await freshModule.getProviders();
    expect(recovered.map((p) => p.id)).toEqual(['deepseek']);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
