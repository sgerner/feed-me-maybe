import { describe, expect, it } from 'vitest';
import type { AiProvider } from '#lib/server/ai/types.ts';
import {
  buildSaveAiConfigPayload,
  CUSTOM_AI_PROVIDER,
  CUSTOM_AI_PROVIDER_ID,
  isCustomAiProviderId,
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

    const unsavedProvider: AiProvider = {
      id: 'anthropic',
      name: 'Anthropic',
      description: '',
      baseUrl: 'https://api.anthropic.com/v1',
      requiredEnvVars: ['ANTHROPIC_API_KEY'],
      models: [],
    };
    const switchedToUnsaved = resolveProviderSelectionTransition({
      currentProviderId: 'deepseek',
      nextProvider: unsavedProvider,
      currentEnvConfig: switchedToSavedDeepseek.envConfig,
      currentCustomBaseUrl: switchedToSavedDeepseek.customBaseUrl,
      currentCustomBaseUrlEdited: false,
      currentHasSavedCredential: true,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://openrouter-proxy.example/v1',
      savedHasCredential: true,
      savedProviders,
    });
    expect(switchedToUnsaved).toEqual({
      selectedProviderId: 'anthropic',
      envConfig: { ANTHROPIC_API_KEY: '' },
      customBaseUrl: '',
      customBaseUrlEdited: false,
      hasSavedCredential: false,
    });
  });

  it('matches server loopback rules across localhost, IPv4 127.0.0.0/8, IPv6 ::1, and IPv4-mapped IPv6 loopback URLs', () => {
    expect(isLoopbackBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://localhost:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://localhost.:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://127.255.255.254:8080/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://[::1]:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[0:0:0:0:0:0:0:1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::ffff:127.0.0.1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://[::ffff:127.255.255.254]:8443/v1')).toBe(
      true,
    );
    expect(isLoopbackBaseUrl('http://[::ffff:7f00:1]:11434/v1')).toBe(true);

    expect(isLoopbackBaseUrl('')).toBe(false);
    expect(isLoopbackBaseUrl(null)).toBe(false);
    expect(isLoopbackBaseUrl(undefined)).toBe(false);
    expect(isLoopbackBaseUrl('http://[::ffff:8.8.8.8]:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://[::ffff:93.184.216.34]:11434/v1')).toBe(
      false,
    );
    expect(isLoopbackBaseUrl('http://[::ffff:10.0.0.1]:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://127.256.0.1:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://[::1%25lo0]:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://sub.localhost:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://0.0.0.0:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://10.0.0.5:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://192.168.1.10:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://user:pass@127.0.0.1:11434/v1')).toBe(
      false,
    );
    expect(isLoopbackBaseUrl('ftp://localhost:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('ws://127.0.0.1:11434/v1')).toBe(false);
  });

  it('preserves custom provider selection and base URL state and builds custom save payloads cleanly', () => {
    expect(isCustomAiProviderId('custom')).toBe(true);
    expect(isCustomAiProviderId(' custom ')).toBe(true);
    expect(isCustomAiProviderId('openai')).toBe(false);
    expect(CUSTOM_AI_PROVIDER.docsUrl).toBeUndefined();

    const initialCustom = resolveProviderSelectionTransition({
      currentProviderId: '',
      nextProvider: CUSTOM_AI_PROVIDER,
      currentEnvConfig: {},
      currentCustomBaseUrl: '',
      currentCustomBaseUrlEdited: false,
      currentHasSavedCredential: false,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://openrouter-proxy.example/v1',
      savedHasCredential: true,
    });
    expect(initialCustom).toEqual({
      selectedProviderId: CUSTOM_AI_PROVIDER_ID,
      envConfig: {},
      customBaseUrl: '',
      customBaseUrlEdited: false,
      hasSavedCredential: false,
    });

    // Re-selecting custom while editing preserves typed URL and credentials
    const reselectedCustom = resolveProviderSelectionTransition({
      currentProviderId: CUSTOM_AI_PROVIDER_ID,
      nextProvider: CUSTOM_AI_PROVIDER,
      currentEnvConfig: { apiKey: 'sk-local' },
      currentCustomBaseUrl: 'http://localhost:11434/v1',
      currentCustomBaseUrlEdited: true,
      currentHasSavedCredential: false,
      savedProviderId: 'openrouter',
      savedCustomBaseUrl: 'https://openrouter-proxy.example/v1',
      savedHasCredential: true,
    });
    expect(reselectedCustom).toEqual({
      selectedProviderId: CUSTOM_AI_PROVIDER_ID,
      envConfig: { apiKey: 'sk-local' },
      customBaseUrl: 'http://localhost:11434/v1',
      customBaseUrlEdited: true,
      hasSavedCredential: false,
    });

    const savePayload = buildSaveAiConfigPayload({
      selectedProviderId: CUSTOM_AI_PROVIDER_ID,
      effectiveModelId: 'llama3.2:latest',
      envConfig: {},
      customBaseUrl: 'http://localhost:11434/v1',
      customBaseUrlEdited: true,
      savedProviderId: '',
    });
    expect(savePayload).toEqual({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://localhost:11434/v1',
      confirmCustomBaseUrl: true,
    });

    const replacePayload = buildSaveAiConfigPayload({
      selectedProviderId: 'openrouter',
      effectiveModelId: 'openrouter/auto',
      envConfig: { OPENROUTER_API_KEY: 'sk-or-new' },
      customBaseUrl: '',
      customBaseUrlEdited: false,
      savedProviderId: 'openrouter',
      replaceUnreadableCredentials: true,
    });
    expect(replacePayload).toEqual({
      providerId: 'openrouter',
      modelId: 'openrouter/auto',
      config: { OPENROUTER_API_KEY: 'sk-or-new' },
      customBaseUrl: '',
      replaceUnreadableCredentials: true,
    });
  });
});
