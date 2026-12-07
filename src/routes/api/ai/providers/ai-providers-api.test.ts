import { afterEach, describe, expect, it, vi } from 'vitest';
import { CUSTOM_AI_PROVIDER, getProviders } from '#lib/server/ai/models-dev.ts';

vi.mock('#lib/server/ai/models-dev.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('#lib/server/ai/models-dev.ts')>();
  return {
    ...actual,
    getProviders: vi.fn(),
  };
});

import { GET } from './+server';

describe('GET /api/ai/providers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated requests with HTTP 401', async () => {
    const response = await GET({
      locals: {},
    } as Parameters<typeof GET>[0]);
    expect(response.status).toBe(401);
  });

  it('appends the built-in custom provider to catalog providers', async () => {
    vi.mocked(getProviders).mockResolvedValue([
      {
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
      },
    ]);

    const response = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      providers: Array<{ id: string }>;
      degraded?: boolean;
    };
    expect(payload.degraded).toBeUndefined();
    expect(payload.providers.map((p) => p.id)).toEqual(['openai', 'custom']);
    expect(payload.providers[1]).toEqual(CUSTOM_AI_PROVIDER);
  });

  it('returns the built-in custom provider with degraded flag when models.dev fails', async () => {
    vi.mocked(getProviders).mockRejectedValue(
      new Error('Failed to fetch models.dev: Service Unavailable'),
    );

    const response = await GET({
      locals: { sessionId: 'test-session' },
    } as Parameters<typeof GET>[0]);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      providers: unknown[];
      degraded?: boolean;
      error?: string;
    };
    expect(payload.degraded).toBe(true);
    expect(payload.error).toContain('Failed to fetch models.dev');
    expect(payload.providers).toEqual([CUSTOM_AI_PROVIDER]);
  });
});
