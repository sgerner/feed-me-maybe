import type { AiProvider } from '#lib/server/ai/types.ts';

function isIpv4LoopbackHost(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return false;
  }
  const octets = parts.map(Number);
  return (
    octets[0] === 127 &&
    octets.every(
      (octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255,
    )
  );
}

function isIpv4MappedLoopbackHost(hostname: string): boolean {
  const prefixMatch = /^(?:::ffff:|0:0:0:0:0:ffff:)/i.exec(hostname);
  if (!prefixMatch) return false;
  const suffix = hostname.slice(prefixMatch[0].length);
  if (isIpv4LoopbackHost(suffix)) return true;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (!hexMatch) return false;
  const high = Number.parseInt(hexMatch[1], 16);
  return (high & 0xff00) === 0x7f00;
}

function normalizeComparableBaseUrl(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).href.replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function isLoopbackBaseUrl(value: string | null | undefined): boolean {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  if (!hostname || hostname.includes('%')) return false;
  if (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '0:0:0:0:0:0:0:1'
  ) {
    return true;
  }
  return isIpv4LoopbackHost(hostname) || isIpv4MappedLoopbackHost(hostname);
}

export type SavedProviderSummary = {
  customBaseUrl: string;
  hasCredential: boolean;
  modelId?: string;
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
  savedProviders?: Record<string, SavedProviderSummary>;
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

  const savedEntry = input.savedProviders
    ? input.savedProviders[input.nextProvider.id]
    : input.nextProvider.id === input.savedProviderId
      ? {
          customBaseUrl: input.savedCustomBaseUrl,
          hasCredential: input.savedHasCredential,
        }
      : undefined;
  return {
    selectedProviderId: input.nextProvider.id,
    envConfig: nextEnvConfig,
    customBaseUrl: savedEntry ? savedEntry.customBaseUrl : '',
    customBaseUrlEdited: false,
    hasSavedCredential: Boolean(savedEntry?.hasCredential),
  };
}

export function buildSaveAiConfigPayload(input: {
  selectedProviderId: string;
  effectiveModelId: string;
  envConfig: Record<string, string>;
  customBaseUrl: string;
  customBaseUrlEdited: boolean;
  savedProviderId: string;
  savedProviders?: Record<string, SavedProviderSummary>;
}): {
  providerId: string;
  modelId: string;
  config: Record<string, string>;
  customBaseUrl: string;
  confirmCustomBaseUrl?: true;
} {
  const isDifferingFromSaved =
    input.selectedProviderId !== input.savedProviderId;
  const isCrossProviderFromSaved =
    Boolean(input.savedProviderId) && isDifferingFromSaved;
  const targetSavedEntry = input.savedProviders?.[input.selectedProviderId];
  const matchesTargetSavedUrl =
    targetSavedEntry !== undefined &&
    normalizeComparableBaseUrl(targetSavedEntry.customBaseUrl) ===
      normalizeComparableBaseUrl(input.customBaseUrl);
  const effectiveCustomBaseUrl =
    isDifferingFromSaved && !input.customBaseUrlEdited && !matchesTargetSavedUrl
      ? ''
      : input.customBaseUrl;

  return {
    providerId: input.selectedProviderId,
    modelId: input.effectiveModelId,
    config: Object.fromEntries(
      Object.entries(input.envConfig).filter(
        ([, value]) => value.trim().length > 0,
      ),
    ),
    customBaseUrl: effectiveCustomBaseUrl,
    ...(isCrossProviderFromSaved &&
    input.customBaseUrlEdited &&
    effectiveCustomBaseUrl.trim().length > 0
      ? { confirmCustomBaseUrl: true }
      : {}),
  };
}
