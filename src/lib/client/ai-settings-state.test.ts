import { describe, expect, it } from 'vitest';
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

  it('restores per-provider customBaseUrl and credential state from savedProviders for inactive providers', () => {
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

    const switchedToInactiveDeepseek = resolveProviderSelectionTransition({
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

    expect(switchedToInactiveDeepseek).toEqual({
      selectedProviderId: 'deepseek',
      envConfig: { DEEPSEEK_API_KEY: '' },
      customBaseUrl: 'https://ds-proxy.example/v1',
      customBaseUrlEdited: false,
      hasSavedCredential: true,
    });

    // Saving the re-selected inactive provider keeps its own saved customBaseUrl without stripping it as foreign.
    const switchBackPayload = buildSaveAiConfigPayload({
      selectedProviderId: 'deepseek',
      effectiveModelId: 'deepseek-chat',
      envConfig: switchedToInactiveDeepseek.envConfig,
      customBaseUrl: switchedToInactiveDeepseek.customBaseUrl,
      customBaseUrlEdited: switchedToInactiveDeepseek.customBaseUrlEdited,
      savedProviderId: 'openrouter',
      savedProviders,
    });
    expect(switchBackPayload).toEqual({
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      config: {},
      customBaseUrl: 'https://ds-proxy.example/v1',
    });
  });

  it('detects strict HTTP/HTTPS loopback base URLs including IPv4-mapped IPv6 while rejecting subdomains, zone IDs, or RFC1918 IPs', () => {
    expect(isLoopbackBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://localhost:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://127.255.255.254:8000/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://[::1]:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::ffff:127.0.0.1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://[::ffff:7f00:1]:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[0:0:0:0:0:ffff:7f7f:1]:11434/v1')).toBe(
      true,
    );

    expect(isLoopbackBaseUrl('')).toBe(false);
    expect(isLoopbackBaseUrl('http://sub.localhost:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://user:pw@localhost:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://0.0.0.0:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://192.168.1.10:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://[::ffff:192.168.1.10]:11434/v1')).toBe(
      false,
    );
    expect(isLoopbackBaseUrl('http://[::ffff:7e00:1]:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://[::1%25lo0]:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://127.256.0.1:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('ftp://localhost:11434/v1')).toBe(false);
  });
});
