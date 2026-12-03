import { describe, expect, it } from 'vitest';
import type { AiProvider } from '#lib/server/ai/types.ts';
import {
  buildSaveAiConfigPayload,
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

  it('restores stored credentials and customBaseUrl for inactive saved providers via savedProviders', () => {
    const savedProviders = [
      {
        provider_id: 'openrouter',
        custom_base_url: 'https://openrouter-proxy.example/v1',
        has_api_key: true,
      },
      {
        provider_id: 'deepseek',
        custom_base_url: 'https://deepseek-proxy.example/v1',
        has_api_key: true,
      },
    ];

    const switchedToSavedDeepseek = resolveProviderSelectionTransition({
      currentProviderId: 'openrouter',
      nextProvider: deepseekProvider,
      currentEnvConfig: { OPENROUTER_API_KEY: '' },
      currentCustomBaseUrl: 'https://openrouter-proxy.example/v1',
      currentCustomBaseUrlEdited: false,
      currentHasSavedCredential: true,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://openrouter-proxy.example/v1',
      savedHasCredential: true,
      savedProviders,
    });

    expect(switchedToSavedDeepseek).toEqual({
      selectedProviderId: 'deepseek',
      envConfig: { DEEPSEEK_API_KEY: '' },
      customBaseUrl: 'https://deepseek-proxy.example/v1',
      customBaseUrlEdited: false,
      hasSavedCredential: true,
    });

    const payload = buildSaveAiConfigPayload({
      selectedProviderId: 'deepseek',
      effectiveModelId: 'deepseek-chat',
      envConfig: switchedToSavedDeepseek.envConfig,
      customBaseUrl: switchedToSavedDeepseek.customBaseUrl,
      customBaseUrlEdited: switchedToSavedDeepseek.customBaseUrlEdited,
      savedProviderId: 'openrouter',
      savedProviders,
    });

    expect(payload).toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: {},
      customBaseUrl: 'https://deepseek-proxy.example/v1',
    });
  });
});
