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

  it('detects strict HTTP/HTTPS loopback base URLs in browser state without accepting subdomains or RFC1918 IPs', () => {
    expect(isLoopbackBaseUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://localhost:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://127.255.255.254:8000/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::1]:11434/v1')).toBe(true);
    expect(isLoopbackBaseUrl('https://[::1]:8443/v1')).toBe(true);
    expect(isLoopbackBaseUrl('http://[::ffff:127.0.0.1]:11434/v1')).toBe(true);

    expect(isLoopbackBaseUrl('')).toBe(false);
    expect(isLoopbackBaseUrl('http://sub.localhost:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://user:pw@localhost:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://0.0.0.0:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://192.168.1.10:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://[::ffff:93.184.216.34]:11434/v1')).toBe(
      false,
    );
    expect(isLoopbackBaseUrl('http://[::ffff:10.0.0.1]:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('http://127.256.0.1:11434/v1')).toBe(false);
    expect(isLoopbackBaseUrl('ftp://localhost:11434/v1')).toBe(false);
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
