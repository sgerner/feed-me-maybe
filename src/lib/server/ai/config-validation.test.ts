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
import { encrypt } from '#lib/server/ai/crypto.ts';
import { UNREADABLE_AI_CREDENTIALS_ERROR } from '#lib/server/ai/credentials.ts';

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
    if (id === 'openrouter') {
      return {
        id: 'openrouter',
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        requiredEnvVars: ['OPENROUTER_API_KEY'],
        models: [
          {
            id: 'openai/gpt-4o-mini',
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

import { getProvider } from '#lib/server/ai/models-dev.ts';
import {
  resolveValidatedAiConfigRequest,
  validateCustomBaseUrl,
} from './config-validation.ts';

describe('config-validation', () => {
  let testDb: TestDbHandle;
  const originalAppSecret = process.env.APP_SECRET;

  beforeAll(() => {
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';
    testDb = createTestDb('feed-me-maybe-config-validation-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.mocked(getProvider).mockReset();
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
  });

  afterAll(() => {
    testDb.cleanup();
    if (originalAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = originalAppSecret;
  });

  function insertProviderRow(row: {
    id: string;
    providerId: string;
    modelId: string;
    customBaseUrl?: string | null;
    enabled?: number;
    encrypted?: string;
    nonce?: string;
    updatedAt?: number;
  }) {
    const now = row.updatedAt ?? Date.now();
    testDb.db
      .prepare(
        `INSERT INTO provider_configs
         (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.providerId,
        row.modelId,
        row.encrypted ?? '',
        row.nonce ?? '',
        row.customBaseUrl ?? null,
        row.enabled ?? 1,
        now,
        now,
      );
  }

  describe('payload guards and safeConfig trimming', () => {
    it('rejects missing or blank providerId/modelId and malformed optional fields', async () => {
      const saveOpts = {
        unreadableCredentialsPolicy: 'all_rows' as const,
        db: testDb.db,
      };

      expect(
        await resolveValidatedAiConfigRequest(
          { providerId: null, modelId: 'gpt-4o-mini' },
          saveOpts,
        ),
      ).toEqual({
        ok: false,
        status: 400,
        error: 'providerId and modelId required',
      });

      expect(
        await resolveValidatedAiConfigRequest(
          { providerId: 'openai', modelId: '   ' },
          saveOpts,
        ),
      ).toEqual({
        ok: false,
        status: 400,
        error: 'providerId and modelId required',
      });

      for (const badPayload of [
        { providerId: 'openai', modelId: 'gpt-4o-mini', config: [] },
        { providerId: 'openai', modelId: 'gpt-4o-mini', config: null },
        { providerId: 'openai', modelId: 'gpt-4o-mini', customBaseUrl: 123 },
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          confirmCustomBaseUrl: 'true',
        },
      ]) {
        expect(
          await resolveValidatedAiConfigRequest(badPayload, saveOpts),
        ).toEqual({
          ok: false,
          status: 400,
          error: 'Invalid AI configuration',
        });
      }
    });

    it('trims providerId, modelId, and non-empty string entries in safeConfig', async () => {
      const result = await resolveValidatedAiConfigRequest(
        {
          providerId: ' openai ',
          modelId: ' gpt-4o-mini ',
          config: {
            OPENAI_API_KEY: '  sk-trimmed-key  ',
            EMPTY: '   ',
            NON_STRING: 42,
          },
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          db: testDb.db,
        },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.providerId).toBe('openai');
      expect(result.modelId).toBe('gpt-4o-mini');
      expect(result.safeConfig).toEqual({ OPENAI_API_KEY: 'sk-trimmed-key' });
      expect(result.resolvedBaseUrl).toBe('https://api.openai.com/v1');
    });
  });

  describe('cross-provider URL stripping', () => {
    it('strips unconfirmed URLs that match another provider or cross-provider catalog switches, unless confirmed', async () => {
      insertProviderRow({
        id: 'cfg-custom',
        providerId: 'custom',
        modelId: 'llama3',
        customBaseUrl: 'https://gateway.example/v1',
        enabled: 1,
      });

      // Unconfirmed URL matching another provider is stripped
      const stripped = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: 'https://gateway.example/v1/',
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          db: testDb.db,
        },
      );
      expect(stripped.ok).toBe(true);
      if (!stripped.ok) return;
      expect(stripped.validatedBaseUrl).toBeNull();
      expect(stripped.resolvedBaseUrl).toBe('https://api.openai.com/v1');

      // Confirmed URL is preserved and normalized
      const confirmed = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: 'https://gateway.example/v1/',
          confirmCustomBaseUrl: true,
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          db: testDb.db,
        },
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;
      expect(confirmed.validatedBaseUrl).toBe('https://gateway.example/v1');
      expect(confirmed.resolvedBaseUrl).toBe('https://gateway.example/v1');

      // Unconfirmed brand-new URL during cross-provider switch to catalog model is also stripped
      const crossProviderStripped = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openrouter',
          modelId: 'openai/gpt-4o-mini',
          customBaseUrl: 'https://other-proxy.example/v1',
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          db: testDb.db,
        },
      );
      expect(crossProviderStripped.ok).toBe(true);
      if (!crossProviderStripped.ok) return;
      expect(crossProviderStripped.validatedBaseUrl).toBeNull();
      expect(crossProviderStripped.resolvedBaseUrl).toBe(
        'https://openrouter.ai/api/v1',
      );
    });

    it('preserves a URL that already matches the target provider row without confirmation', async () => {
      insertProviderRow({
        id: 'cfg-openai',
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: 'https://openai-proxy.example/v1',
        enabled: 0,
      });
      insertProviderRow({
        id: 'cfg-openrouter',
        providerId: 'openrouter',
        modelId: 'openai/gpt-4o-mini',
        customBaseUrl: null,
        enabled: 1,
      });

      const result = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: 'https://openai-proxy.example/v1/',
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          db: testDb.db,
        },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.validatedBaseUrl).toBe('https://openai-proxy.example/v1');
    });

    it('requires a custom base URL for the custom provider when confirmCustomBaseUrl is false and no saved URL exists', async () => {
      const result = await resolveValidatedAiConfigRequest(
        {
          providerId: 'custom',
          modelId: 'llama3',
          customBaseUrl: 'http://127.0.0.1:11434/v1',
          confirmCustomBaseUrl: false,
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          db: testDb.db,
        },
      );
      expect(result).toEqual({
        ok: false,
        status: 400,
        error: 'Enter a custom base URL for the custom provider.',
      });
    });
  });

  describe('SSRF checks and URL validation', () => {
    it('blocks private IPs, non-loopback HTTP, embedded credentials, and DNS rebinding while allowing loopback and public HTTPS', async () => {
      expect(await validateCustomBaseUrl('not-a-url')).toEqual({
        ok: false,
        error: 'Custom base URL must be a valid HTTPS or loopback URL',
      });

      for (const unsafeUrl of [
        'http://public.example/v1',
        'https://user:pass@public.example/v1',
        'https://public.example/v1?token=abc',
        'https://public.example/v1#frag',
      ]) {
        const res = await validateCustomBaseUrl(unsafeUrl);
        expect(res.ok).toBe(false);
      }

      vi.spyOn(dns, 'lookup').mockResolvedValueOnce([
        { address: '10.0.0.5', family: 4 },
      ] as never);
      expect(await validateCustomBaseUrl('https://rebind.example/v1')).toEqual({
        ok: false,
        error: 'Custom base URL must resolve to a public HTTPS host',
      });

      expect(await validateCustomBaseUrl('http://127.0.0.1:11434/v1/')).toEqual(
        {
          ok: true,
          url: 'http://127.0.0.1:11434/v1',
        },
      );

      expect(await validateCustomBaseUrl('https://llm.example/v1///')).toEqual({
        ok: true,
        url: 'https://llm.example/v1',
      });
    });
  });

  describe('catalogUnavailable fallback policy', () => {
    it('allows save mode with an existing provider row when catalog is unreachable, but rejects without an existing row', async () => {
      vi.mocked(getProvider).mockRejectedValue(new Error('models.dev offline'));

      const withoutExisting = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          requireResolvedBaseUrl: false,
          allowCatalogUnavailableWithExisting: true,
          db: testDb.db,
        },
      );
      expect(withoutExisting).toEqual({
        ok: false,
        status: 400,
        error: 'Select a supported text chat model and provider.',
      });

      insertProviderRow({
        id: 'cfg-openai',
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: null,
        enabled: 1,
      });

      const withExisting = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
        },
        {
          unreadableCredentialsPolicy: 'all_rows',
          requireResolvedBaseUrl: false,
          allowCatalogUnavailableWithExisting: true,
          db: testDb.db,
        },
      );
      expect(withExisting.ok).toBe(true);
      if (!withExisting.ok) return;
      expect(withExisting.catalogUnavailable).toBe(true);
      expect(withExisting.validatedBaseUrl).toBeNull();
    });

    it('requires a non-empty resolvedBaseUrl in test mode when catalog is unreachable', async () => {
      vi.mocked(getProvider).mockRejectedValue(new Error('models.dev offline'));
      insertProviderRow({
        id: 'cfg-openai',
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        customBaseUrl: null,
        enabled: 1,
      });

      const withoutUrl = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
        },
        {
          unreadableCredentialsPolicy: 'target_without_incoming_credential',
          requireResolvedBaseUrl: true,
          allowCatalogUnavailableWithExisting: false,
          redactUrlError: true,
          db: testDb.db,
        },
      );
      expect(withoutUrl).toEqual({
        ok: false,
        status: 400,
        error:
          'Model registry is unreachable. Enter a custom base URL to test this connection.',
      });

      const withUrl = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          customBaseUrl: 'https://proxy.example/v1',
          confirmCustomBaseUrl: true,
        },
        {
          unreadableCredentialsPolicy: 'target_without_incoming_credential',
          requireResolvedBaseUrl: true,
          allowCatalogUnavailableWithExisting: false,
          redactUrlError: true,
          db: testDb.db,
        },
      );
      expect(withUrl.ok).toBe(true);
      if (!withUrl.ok) return;
      expect(withUrl.catalogUnavailable).toBe(true);
      expect(withUrl.resolvedBaseUrl).toBe('https://proxy.example/v1');
    });

    it('falls back to a matching persisted catalog snapshot during outages for resolvedBaseUrl and requiredEnvVars, and ignores mismatched or custom snapshots', async () => {
      const { savePersistedCatalogProviderSnapshot } =
        await import('./catalog-snapshot.ts');
      vi.mocked(getProvider).mockRejectedValue(new Error('models.dev offline'));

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
              temperature: false,
              structuredOutput: true,
              reasoning: true,
            },
          ],
        },
        'o3-mini',
        Date.now(),
        testDb.db,
      );

      // Matching provider uses persisted snapshot in test mode
      const matchingTest = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openai',
          modelId: 'o3-mini',
        },
        {
          unreadableCredentialsPolicy: 'target_without_incoming_credential',
          requireResolvedBaseUrl: true,
          allowCatalogUnavailableWithExisting: false,
          redactUrlError: true,
          db: testDb.db,
        },
      );
      expect(matchingTest.ok).toBe(true);
      if (!matchingTest.ok) return;
      expect(matchingTest.catalogUnavailable).toBe(true);
      expect(matchingTest.provider).toBeUndefined();
      expect(matchingTest.resolvedBaseUrl).toBe('https://api.openai.com/v1');
      expect(matchingTest.requiredEnvVars).toEqual(['OPENAI_API_KEY']);
      expect(matchingTest.persistedSnapshot).toMatchObject({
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

      // Mismatched provider does NOT use openai's snapshot and still fails with 400
      const mismatchedTest = await resolveValidatedAiConfigRequest(
        {
          providerId: 'openrouter',
          modelId: 'openai/gpt-4o-mini',
        },
        {
          unreadableCredentialsPolicy: 'target_without_incoming_credential',
          requireResolvedBaseUrl: true,
          allowCatalogUnavailableWithExisting: false,
          redactUrlError: true,
          db: testDb.db,
        },
      );
      expect(mismatchedTest).toEqual({
        ok: false,
        status: 400,
        error:
          'Model registry is unreachable. Enter a custom base URL to test this connection.',
      });

      // Custom provider never uses a persisted catalog snapshot
      const customWithoutUrl = await resolveValidatedAiConfigRequest(
        {
          providerId: 'custom',
          modelId: 'llama3.2:latest',
        },
        {
          unreadableCredentialsPolicy: 'target_without_incoming_credential',
          requireResolvedBaseUrl: true,
          allowCatalogUnavailableWithExisting: false,
          redactUrlError: true,
          db: testDb.db,
        },
      );
      expect(customWithoutUrl).toEqual({
        ok: false,
        status: 400,
        error: 'Enter a custom base URL for the custom provider.',
      });
    });

    it('enforces snapshot requiredEnvVars when replacing unreadable credentials during an outage', async () => {
      const { savePersistedCatalogProviderSnapshot } =
        await import('./catalog-snapshot.ts');
      vi.mocked(getProvider).mockRejectedValue(new Error('models.dev offline'));

      savePersistedCatalogProviderSnapshot(
        {
          id: 'cloudflare-workers-ai',
          name: 'Cloudflare Workers AI',
          baseUrl: 'https://api.cloudflare.com/client/v4/accounts',
          requiredEnvVars: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
          models: [],
        },
        '@cf/meta/llama-3.1-8b-instruct',
        Date.now(),
        testDb.db,
      );

      const prevSecret = process.env.APP_SECRET;
      try {
        process.env.APP_SECRET = 'a'.repeat(32);
        const stored = encrypt(
          JSON.stringify({
            CLOUDFLARE_ACCOUNT_ID: 'acc-1',
            CLOUDFLARE_API_TOKEN: 'tok-1',
          }),
        );
        insertProviderRow({
          id: 'cfg-cf-unreadable',
          providerId: 'cloudflare-workers-ai',
          modelId: '@cf/meta/llama-3.1-8b-instruct',
          encrypted: stored.encrypted,
          nonce: stored.nonce,
          enabled: 1,
        });
        process.env.APP_SECRET = 'b'.repeat(32);

        const missingAccountId = await resolveValidatedAiConfigRequest(
          {
            providerId: 'cloudflare-workers-ai',
            modelId: '@cf/meta/llama-3.1-8b-instruct',
            config: { CLOUDFLARE_API_TOKEN: 'tok-new' },
            replaceUnreadableCredentials: true,
          },
          {
            unreadableCredentialsPolicy: 'all_rows',
            allowCatalogUnavailableWithExisting: true,
            db: testDb.db,
          },
        );
        expect(missingAccountId).toEqual({
          ok: false,
          status: 400,
          error:
            'Enter all required credentials (CLOUDFLARE_ACCOUNT_ID) before replacing unreadable AI settings.',
        });
      } finally {
        if (prevSecret === undefined) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = prevSecret;
      }
    });
  });

  describe('HTTP 409 unreadable credential scopes', () => {
    it('all_rows rejects any unreadable row before calling getProvider or validateCustomBaseUrl', async () => {
      const prevSecret = process.env.APP_SECRET;
      try {
        process.env.APP_SECRET = 'a'.repeat(32);
        const stored = encrypt(JSON.stringify({ OPENROUTER_API_KEY: 'sk-or' }));
        insertProviderRow({
          id: 'cfg-openrouter-unreadable',
          providerId: 'openrouter',
          modelId: 'openai/gpt-4o-mini',
          encrypted: stored.encrypted,
          nonce: stored.nonce,
          enabled: 0,
        });

        process.env.APP_SECRET = 'b'.repeat(32);
        const dnsSpy = vi.spyOn(dns, 'lookup');

        const result = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            customBaseUrl: 'https://unreached.example/v1',
            confirmCustomBaseUrl: true,
          },
          {
            unreadableCredentialsPolicy: 'all_rows',
            db: testDb.db,
          },
        );

        expect(result).toEqual({
          ok: false,
          status: 409,
          error: UNREADABLE_AI_CREDENTIALS_ERROR,
        });
        expect(getProvider).not.toHaveBeenCalled();
        expect(dnsSpy).not.toHaveBeenCalled();
      } finally {
        if (prevSecret === undefined) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = prevSecret;
      }
    });

    it('replaceUnreadableCredentials validates boolean type, requires complete credentials for non-loopback or multi-field providers, and allows valid loopback endpoints', async () => {
      const prevSecret = process.env.APP_SECRET;
      try {
        process.env.APP_SECRET = 'a'.repeat(32);
        const stored = encrypt(
          JSON.stringify({
            CLOUDFLARE_ACCOUNT_ID: 'cf-acc-old',
            CLOUDFLARE_API_TOKEN: 'cf-tok-old',
          }),
        );
        insertProviderRow({
          id: 'cfg-cf-unreadable',
          providerId: 'cloudflare-workers-ai',
          modelId: '@cf/meta/llama-3.1-8b-instruct',
          encrypted: stored.encrypted,
          nonce: stored.nonce,
          enabled: 1,
        });

        process.env.APP_SECRET = 'b'.repeat(32);

        vi.mocked(getProvider).mockImplementation(async (id: string) => {
          if (id === 'cloudflare-workers-ai') {
            return {
              id,
              name: 'Cloudflare Workers AI',
              baseUrl: 'https://api.cloudflare.com/client/v4',
              requiredEnvVars: [
                'CLOUDFLARE_ACCOUNT_ID',
                'CLOUDFLARE_API_TOKEN',
              ],
              models: [
                {
                  id: '@cf/meta/llama-3.1-8b-instruct',
                  name: 'Llama 3.1 8B',
                  contextWindow: 32_000,
                  inputPrice: 0,
                  outputPrice: 0,
                },
              ],
            };
          }
          return defaultGetProvider(id);
        });

        // Non-boolean replaceUnreadableCredentials -> 400
        const badType = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            replaceUnreadableCredentials: 'yes',
          },
          { unreadableCredentialsPolicy: 'all_rows', db: testDb.db },
        );
        expect(badType).toEqual({
          ok: false,
          status: 400,
          error: 'Invalid AI configuration',
        });

        // Explicit false still returns 409
        const explicitFalse = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            config: { OPENAI_API_KEY: 'sk-new' },
            replaceUnreadableCredentials: false,
          },
          { unreadableCredentialsPolicy: 'all_rows', db: testDb.db },
        );
        expect(explicitFalse).toEqual({
          ok: false,
          status: 409,
          error: UNREADABLE_AI_CREDENTIALS_ERROR,
        });

        // Partial multi-field replacement (missing CLOUDFLARE_ACCOUNT_ID) -> 400
        const missingAccountId = await resolveValidatedAiConfigRequest(
          {
            providerId: 'cloudflare-workers-ai',
            modelId: '@cf/meta/llama-3.1-8b-instruct',
            config: { CLOUDFLARE_API_TOKEN: 'cf-tok-new' },
            replaceUnreadableCredentials: true,
          },
          { unreadableCredentialsPolicy: 'all_rows', db: testDb.db },
        );
        expect(missingAccountId.ok).toBe(false);
        if (!missingAccountId.ok) {
          expect(missingAccountId.status).toBe(400);
          expect(missingAccountId.error).toContain('CLOUDFLARE_ACCOUNT_ID');
        }

        // Non-loopback replacement without any credential -> 400
        const missingKey = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            config: {},
            replaceUnreadableCredentials: true,
          },
          { unreadableCredentialsPolicy: 'all_rows', db: testDb.db },
        );
        expect(missingKey.ok).toBe(false);
        if (!missingKey.ok) {
          expect(missingKey.status).toBe(400);
        }

        // Complete multi-field replacement -> ok
        const completeCloudflare = await resolveValidatedAiConfigRequest(
          {
            providerId: 'cloudflare-workers-ai',
            modelId: '@cf/meta/llama-3.1-8b-instruct',
            config: {
              CLOUDFLARE_ACCOUNT_ID: 'cf-acc-new',
              CLOUDFLARE_API_TOKEN: 'cf-tok-new',
            },
            replaceUnreadableCredentials: true,
          },
          { unreadableCredentialsPolicy: 'all_rows', db: testDb.db },
        );
        expect(completeCloudflare.ok).toBe(true);
        if (completeCloudflare.ok) {
          expect(completeCloudflare.replaceUnreadableCredentials).toBe(true);
        }

        // Valid loopback replacement with empty config -> ok
        const loopbackReplace = await resolveValidatedAiConfigRequest(
          {
            providerId: 'custom',
            modelId: 'llama3.2:latest',
            customBaseUrl: 'http://127.0.0.1:11434/v1',
            confirmCustomBaseUrl: true,
            config: {},
            replaceUnreadableCredentials: true,
          },
          { unreadableCredentialsPolicy: 'all_rows', db: testDb.db },
        );
        expect(loopbackReplace.ok).toBe(true);
        if (loopbackReplace.ok) {
          expect(loopbackReplace.replaceUnreadableCredentials).toBe(true);
          expect(loopbackReplace.validatedBaseUrl).toBe(
            'http://127.0.0.1:11434/v1',
          );
        }
      } finally {
        if (prevSecret === undefined) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = prevSecret;
      }
    });

    it('target_without_incoming_credential returns 409 for unreadable target without incoming key, but allows probing with a new key or unrelated unreadable row', async () => {
      const prevSecret = process.env.APP_SECRET;
      try {
        process.env.APP_SECRET = 'a'.repeat(32);
        const stored = encrypt(
          JSON.stringify({ OPENAI_API_KEY: 'sk-old-key' }),
        );
        insertProviderRow({
          id: 'cfg-openai-unreadable',
          providerId: 'openai',
          modelId: 'gpt-4o-mini',
          encrypted: stored.encrypted,
          nonce: stored.nonce,
          enabled: 1,
        });

        process.env.APP_SECRET = 'b'.repeat(32);

        // 1. Target unreadable, no incoming credential -> HTTP 409
        const blocked = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            config: {},
          },
          {
            unreadableCredentialsPolicy: 'target_without_incoming_credential',
            requireResolvedBaseUrl: true,
            redactUrlError: true,
            db: testDb.db,
          },
        );
        expect(blocked).toEqual({
          ok: false,
          status: 409,
          error: UNREADABLE_AI_CREDENTIALS_ERROR,
        });

        // 2. Target unreadable, incoming canonical credential supplied -> allowed
        const allowedWithKey = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openai',
            modelId: 'gpt-4o-mini',
            config: { OPENAI_API_KEY: 'sk-new-probe-key' },
          },
          {
            unreadableCredentialsPolicy: 'target_without_incoming_credential',
            requireResolvedBaseUrl: true,
            redactUrlError: true,
            db: testDb.db,
          },
        );
        expect(allowedWithKey.ok).toBe(true);

        // 3. Different target provider (openrouter) while openai is unreadable -> allowed
        const allowedOtherProvider = await resolveValidatedAiConfigRequest(
          {
            providerId: 'openrouter',
            modelId: 'openai/gpt-4o-mini',
            config: { OPENROUTER_API_KEY: 'sk-or-probe-key' },
          },
          {
            unreadableCredentialsPolicy: 'target_without_incoming_credential',
            requireResolvedBaseUrl: true,
            redactUrlError: true,
            db: testDb.db,
          },
        );
        expect(allowedOtherProvider.ok).toBe(true);
      } finally {
        if (prevSecret === undefined) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = prevSecret;
      }
    });
  });

  describe('optional URL error redaction', () => {
    it('redacts incoming secret candidates from URL validation errors only when redactUrlError is true', async () => {
      vi.spyOn(dns, 'lookup').mockResolvedValue([
        { address: '192.168.1.25', family: 4 },
      ] as never);

      const payload = {
        providerId: 'custom',
        modelId: 'llama3',
        customBaseUrl: 'https://private.example/v1',
        config: { apiKey: 'public HTTPS host' },
      };

      const redacted = await resolveValidatedAiConfigRequest(payload, {
        unreadableCredentialsPolicy: 'target_without_incoming_credential',
        requireResolvedBaseUrl: true,
        redactUrlError: true,
        db: testDb.db,
      });
      expect(redacted.ok).toBe(false);
      if (redacted.ok) return;
      expect(redacted.status).toBe(400);
      expect(redacted.error).toContain('[REDACTED]');
      expect(redacted.error).not.toContain('public HTTPS host');

      const unredacted = await resolveValidatedAiConfigRequest(payload, {
        unreadableCredentialsPolicy: 'all_rows',
        requireResolvedBaseUrl: false,
        redactUrlError: false,
        db: testDb.db,
      });
      expect(unredacted).toEqual({
        ok: false,
        status: 400,
        error: 'Custom base URL must resolve to a public HTTPS host',
      });
    });
  });
});
