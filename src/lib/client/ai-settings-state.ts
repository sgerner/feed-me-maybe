import type { AiProvider } from '#lib/server/ai/types.ts';

export const CUSTOM_AI_PROVIDER_ID = 'custom';

export const CUSTOM_AI_PROVIDER: AiProvider = {
  id: CUSTOM_AI_PROVIDER_ID,
  name: 'Custom OpenAI-Compatible',
  description:
    'Connect a local Ollama, vLLM, llama.cpp, or custom OpenAI-compatible endpoint.',
  baseUrl: '',
  requiredEnvVars: [],
  models: [],
};

export function isCustomAiProviderId(
  providerId: string | null | undefined,
): boolean {
  return providerId?.trim() === CUSTOM_AI_PROVIDER_ID;
}

export type SavedProviderSummary = {
  provider_id: string;
  model_id?: string;
  custom_base_url: string | null;
  has_api_key: boolean;
  credentials_unreadable?: boolean;
};

export type ProviderSelectionTransitionInput = {
  currentProviderId: string;
  nextProvider: AiProvider;
  currentEnvConfig: Record<string, string>;
  currentCustomBaseUrl: string;
  currentCustomBaseUrlEdited: boolean;
  currentHasSavedCredential: boolean;
  savedProviderId: string;
  savedCustomBaseUrl: string;
  savedHasCredential: boolean;
  savedProviders?: SavedProviderSummary[];
};

export type ProviderSelectionTransitionResult = {
  selectedProviderId: string;
  envConfig: Record<string, string>;
  customBaseUrl: string;
  customBaseUrlEdited: boolean;
  hasSavedCredential: boolean;
};

export function resolveProviderSelectionTransition(
  input: ProviderSelectionTransitionInput,
): ProviderSelectionTransitionResult {
  const isCrossProvider = input.currentProviderId !== input.nextProvider.id;
  const nextEnvConfig: Record<string, string> = isCrossProvider
    ? {}
    : { ...input.currentEnvConfig };
  for (const envVar of input.nextProvider.requiredEnvVars) {
    if (!nextEnvConfig[envVar]) {
      nextEnvConfig[envVar] = '';
    }
  }

  if (!isCrossProvider) {
    return {
      selectedProviderId: input.nextProvider.id,
      envConfig: nextEnvConfig,
      customBaseUrl: input.currentCustomBaseUrl,
      customBaseUrlEdited: input.currentCustomBaseUrlEdited,
      hasSavedCredential: input.currentHasSavedCredential,
    };
  }

  const matchedSaved = input.savedProviders?.find(
    (item) => item.provider_id === input.nextProvider.id,
  );
  if (matchedSaved) {
    return {
      selectedProviderId: input.nextProvider.id,
      envConfig: nextEnvConfig,
      customBaseUrl: matchedSaved.custom_base_url ?? '',
      customBaseUrlEdited: false,
      hasSavedCredential: Boolean(matchedSaved.has_api_key),
    };
  }

  const isSavedProvider = input.nextProvider.id === input.savedProviderId;
  return {
    selectedProviderId: input.nextProvider.id,
    envConfig: nextEnvConfig,
    customBaseUrl: isSavedProvider ? input.savedCustomBaseUrl : '',
    customBaseUrlEdited: false,
    hasSavedCredential: isSavedProvider && input.savedHasCredential,
  };
}

export function buildSaveAiConfigPayload(input: {
  selectedProviderId: string;
  effectiveModelId: string;
  envConfig: Record<string, string>;
  customBaseUrl: string;
  customBaseUrlEdited: boolean;
  savedProviderId: string;
  savedProviders?: SavedProviderSummary[];
  replaceUnreadableCredentials?: boolean;
}): {
  providerId: string;
  modelId: string;
  config: Record<string, string>;
  customBaseUrl: string;
  confirmCustomBaseUrl?: true;
  replaceUnreadableCredentials?: true;
} {
  const isCustomProvider = isCustomAiProviderId(input.selectedProviderId);
  const isDifferingFromSaved =
    input.selectedProviderId !== input.savedProviderId;
  const isCrossProviderFromSaved =
    Boolean(input.savedProviderId) && isDifferingFromSaved;
  const matchedSaved = input.savedProviders?.find(
    (item) => item.provider_id === input.selectedProviderId,
  );
  const effectiveCustomBaseUrl =
    isDifferingFromSaved && !input.customBaseUrlEdited
      ? (matchedSaved?.custom_base_url ??
        (isCustomProvider ? input.customBaseUrl : ''))
      : input.customBaseUrl;
  const shouldConfirmCustomBaseUrl =
    effectiveCustomBaseUrl.trim().length > 0 &&
    ((isCrossProviderFromSaved && input.customBaseUrlEdited) ||
      (isCustomProvider &&
        (input.customBaseUrlEdited || isCrossProviderFromSaved)));

  return {
    providerId: input.selectedProviderId,
    modelId: input.effectiveModelId,
    config: Object.fromEntries(
      Object.entries(input.envConfig).filter(
        ([, value]) => value.trim().length > 0,
      ),
    ),
    customBaseUrl: effectiveCustomBaseUrl,
    ...(shouldConfirmCustomBaseUrl ? { confirmCustomBaseUrl: true } : {}),
    ...(input.replaceUnreadableCredentials
      ? { replaceUnreadableCredentials: true }
      : {}),
  };
}

function isIpv4LoopbackHost(host: string): boolean {
  const octets = host.split('.');
  if (octets.length !== 4) return false;
  const parsed = octets.map((octet) =>
    /^(0|[1-9]\d*)$/.test(octet) ? Number(octet) : Number.NaN,
  );
  return (
    parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
    parsed[0] === 127
  );
}

function isIpv4MappedLoopbackHost(host: string): boolean {
  if (!host.startsWith('::ffff:')) return false;
  const rest = host.slice('::ffff:'.length);
  if (isIpv4LoopbackHost(rest)) return true;

  const match = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!match) return false;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  return (
    Number.isInteger(high) &&
    Number.isInteger(low) &&
    low >= 0 &&
    low <= 0xffff &&
    (high & 0xff00) === 0x7f00
  );
}

export function isLoopbackBaseUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host || host.includes('%')) return false;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  return isIpv4LoopbackHost(host) || isIpv4MappedLoopbackHost(host);
}
