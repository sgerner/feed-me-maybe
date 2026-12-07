import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CUSTOM_AI_PROVIDER,
  CUSTOM_AI_PROVIDER_ID,
  getProvider,
  getProviders,
} from './models-dev';

describe('models.dev catalog compatibility', () => {
  afterEach(() => {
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
});
