import { describe, expect, it } from 'vitest';
import { isLoopbackUrl } from '#lib/server/network.ts';
import type { AiProvider } from '#lib/server/ai/types.ts';
import {
  buildSaveAiConfigPayload,
  isLoopbackBaseUrl,
  resolveProviderSelectionTransition,
} from './ai-settings-state';

const openrouterProvider: AiProvider = {
  id: 'openrouter',
  name: 'OpenRouter',
  description: '',
  baseUrl: 'https://openrouter.ai/api/v1',
  requiredEnvVars: ['OPENROUTER_API_KEY'],
  models: [],
};

const deepseekProvider: AiProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  description: '',
  baseUrl: 'https://api.deepseek.com/v1',
  requiredEnvVars: ['DEEPSEEK_API_KEY'],
  models: [],
};

describe('AI settings provider transitions', () => {
  it('clears hydrated customBaseUrl on cross-provider switch and restores it only when re-selecting savedProviderId', () => {
    const switchedToDeepseek = resolveProviderSelectionTransition({
      currentProviderId: 'openrouter',
      nextProvider: deepseekProvider,
      currentEnvConfig: { OPENROUTER_API_KEY: 'typed-temp' },
      currentCustomBaseUrl: 'https://proxy.example/v1',
      currentCustomBaseUrlEdited: false,
      currentHasSavedCredential: true,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://proxy.example/v1',
      savedHasCredential: true,
    });

    expect(switchedToDeepseek).toEqual({
      selectedProviderId: 'deepseek',
      envConfig: { DEEPSEEK_API_KEY: '' },
      customBaseUrl: '',
      customBaseUrlEdited: false,
      hasSavedCredential: false,
    });

    // Switching back to savedProviderId restores savedCustomBaseUrl and savedHasCredential
    const restoredOpenrouter = resolveProviderSelectionTransition({
      currentProviderId: switchedToDeepseek.selectedProviderId,
      nextProvider: openrouterProvider,
      currentEnvConfig: switchedToDeepseek.envConfig,
      currentCustomBaseUrl: switchedToDeepseek.customBaseUrl,
      currentCustomBaseUrlEdited: switchedToDeepseek.customBaseUrlEdited,
      currentHasSavedCredential: switchedToDeepseek.hasSavedCredential,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://proxy.example/v1',
      savedHasCredential: true,
    });

    expect(restoredOpenrouter).toEqual({
      selectedProviderId: 'openrouter',
      envConfig: { OPENROUTER_API_KEY: '' },
      customBaseUrl: 'https://proxy.example/v1',
      customBaseUrlEdited: false,
      hasSavedCredential: true,
    });
  });

  it('retains customBaseUrl when switching models within the same provider', () => {
    const sameProvider = resolveProviderSelectionTransition({
      currentProviderId: 'deepseek',
      nextProvider: deepseekProvider,
      currentEnvConfig: { DEEPSEEK_API_KEY: 'sk-ds' },
      currentCustomBaseUrl: 'https://custom-ds.example/v1',
      currentCustomBaseUrlEdited: true,
      currentHasSavedCredential: false,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://proxy.example/v1',
      savedHasCredential: true,
    });

    expect(sameProvider.customBaseUrl).toBe('https://custom-ds.example/v1');
    expect(sameProvider.customBaseUrlEdited).toBe(true);
    expect(sameProvider.envConfig).toEqual({ DEEPSEEK_API_KEY: 'sk-ds' });
  });

  it('strips unconfirmed cross-provider customBaseUrl from save payload unless edited by user', () => {
    const unconfirmed = buildSaveAiConfigPayload({
      selectedProviderId: 'deepseek',
      effectiveModelId: 'deepseek-chat',
      envConfig: { DEEPSEEK_API_KEY: 'sk-ds-new', EXTRA: '   ' },
      customBaseUrl: 'https://proxy.example/v1',
      customBaseUrlEdited: false,
      savedProviderId: 'openrouter',
    });
    expect(unconfirmed).toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: { DEEPSEEK_API_KEY: 'sk-ds-new' },
      customBaseUrl: '',
    });

    const confirmed = buildSaveAiConfigPayload({
      selectedProviderId: 'deepseek',
      effectiveModelId: 'deepseek-chat',
      envConfig: { DEEPSEEK_API_KEY: 'sk-ds-new' },
      customBaseUrl: 'https://deepseek-gateway.example/v1',
      customBaseUrlEdited: true,
      savedProviderId: 'openrouter',
    });
    expect(confirmed).toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: { DEEPSEEK_API_KEY: 'sk-ds-new' },
      customBaseUrl: 'https://deepseek-gateway.example/v1',
      confirmCustomBaseUrl: true,
    });
  });

  it('maintains exact browser/server loopback parity across IPv4, IPv6, and IPv4-mapped IPv6 URLs', () => {
    const validLoopbackUrls = [
      'http://localhost:11434/v1',
      'https://localhost:8443/v1',
      'http://localhost.:11434/v1',
      'http://127.0.0.1:11434/v1',
      'https://127.255.255.254:8000/v1',
      'http://[::1]:11434/v1',
      'https://[::1]:8443/v1',
      'http://[0:0:0:0:0:0:0:1]:11434/v1',
      'http://[::ffff:127.0.0.1]:11434/v1',
      'https://[::ffff:127.255.255.254]:8443/v1',
      'http://[::ffff:7f00:1]:11434/v1',
      'http://[0:0:0:0:0:ffff:127.0.0.1]:11434/v1',
    ];
    for (const candidate of validLoopbackUrls) {
      expect(isLoopbackBaseUrl(candidate)).toBe(true);
      expect(isLoopbackBaseUrl(candidate)).toBe(isLoopbackUrl(candidate));
    }

    const rejectedUrls = [
      '',
      '   ',
      'http://sub.localhost:11434/v1',
      'http://user:pw@localhost:11434/v1',
      'http://user:pw@[::ffff:127.0.0.1]:11434/v1',
      'http://0.0.0.0:11434/v1',
      'http://192.168.1.10:11434/v1',
      'http://[::ffff:0.0.0.0]:11434/v1',
      'http://[::ffff:10.0.0.1]:11434/v1',
      'http://[::ffff:192.168.1.1]:11434/v1',
      'http://[::ffff:169.254.169.254]:11434/v1',
      'http://[::ffff:93.184.216.34]:11434/v1',
      'http://[::ffff:126.255.255.255]:11434/v1',
      'http://[::ffff:128.0.0.1]:11434/v1',
      'http://[::127.0.0.1]:11434/v1',
      'http://[::7f00:1]:11434/v1',
      'http://127.256.0.1:11434/v1',
      'ftp://localhost:11434/v1',
    ];
    for (const candidate of rejectedUrls) {
      expect(isLoopbackBaseUrl(candidate)).toBe(false);
      expect(isLoopbackBaseUrl(candidate)).toBe(isLoopbackUrl(candidate));
    }

    // Canonicalized IPv4-mapped IPv6 saved URL matches dotted-quad input without stripping or confirmCustomBaseUrl.
    expect(
      buildSaveAiConfigPayload({
        selectedProviderId: 'deepseek',
        effectiveModelId: 'qwen2.5-coder:7b',
        envConfig: {},
        customBaseUrl: 'http://[::ffff:127.0.0.1]:11434/v1/',
        customBaseUrlEdited: false,
        savedProviderId: 'openrouter',
        savedProviders: {
          deepseek: {
            customBaseUrl: 'http://[::ffff:7f00:1]:11434/v1',
            hasCredential: false,
          },
        },
      }),
    ).toEqual({
      providerId: 'deepseek',
      modelId: 'qwen2.5-coder:7b',
      config: {},
      customBaseUrl: 'http://[::ffff:127.0.0.1]:11434/v1/',
    });
  });

  it('restores per-provider credentials and customBaseUrl across multiple savedProviders while clearing unsaved providers', () => {
    const unsavedProvider: AiProvider = {
      id: 'anthropic',
      name: 'Anthropic',
      description: '',
      baseUrl: 'https://api.anthropic.com/v1',
      requiredEnvVars: ['ANTHROPIC_API_KEY'],
      models: [],
    };
    const savedProviders = {
      openrouter: {
        customBaseUrl: 'https://or-proxy.example/v1',
        hasCredential: true,
      },
      deepseek: {
        customBaseUrl: 'https://ds-proxy.example/v1',
        hasCredential: true,
      },
    };

    // Switch from active openrouter to saved inactive deepseek
    const toDeepseek = resolveProviderSelectionTransition({
      currentProviderId: 'openrouter',
      nextProvider: deepseekProvider,
      currentEnvConfig: { OPENROUTER_API_KEY: '' },
      currentCustomBaseUrl: 'https://or-proxy.example/v1',
      currentCustomBaseUrlEdited: false,
      currentHasSavedCredential: true,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://or-proxy.example/v1',
      savedHasCredential: true,
      savedProviders,
    });
    expect(toDeepseek).toEqual({
      selectedProviderId: 'deepseek',
      envConfig: { DEEPSEEK_API_KEY: '' },
      customBaseUrl: 'https://ds-proxy.example/v1',
      customBaseUrlEdited: false,
      hasSavedCredential: true,
    });

    // Save payload for deepseek keeps its own saved customBaseUrl without confirmCustomBaseUrl
    expect(
      buildSaveAiConfigPayload({
        selectedProviderId: 'deepseek',
        effectiveModelId: 'deepseek-chat',
        envConfig: toDeepseek.envConfig,
        customBaseUrl: toDeepseek.customBaseUrl,
        customBaseUrlEdited: toDeepseek.customBaseUrlEdited,
        savedProviderId: 'openrouter',
        savedProviders,
      }),
    ).toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: {},
      customBaseUrl: 'https://ds-proxy.example/v1',
    });

    // Switch to unsaved anthropic clears both customBaseUrl and hasSavedCredential
    const toUnsaved = resolveProviderSelectionTransition({
      currentProviderId: 'deepseek',
      nextProvider: unsavedProvider,
      currentEnvConfig: toDeepseek.envConfig,
      currentCustomBaseUrl: toDeepseek.customBaseUrl,
      currentCustomBaseUrlEdited: false,
      currentHasSavedCredential: true,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://or-proxy.example/v1',
      savedHasCredential: true,
      savedProviders,
    });
    expect(toUnsaved).toEqual({
      selectedProviderId: 'anthropic',
      envConfig: { ANTHROPIC_API_KEY: '' },
      customBaseUrl: '',
      customBaseUrlEdited: false,
      hasSavedCredential: false,
    });
  });
});
