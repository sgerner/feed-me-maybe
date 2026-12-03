import type { AiProvider } from '#lib/server/ai/types.ts';

export type SavedProviderSummary = {
  provider_id: string;
  custom_base_url: string | null;
  has_api_key: boolean;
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
  const matchedSaved = input.savedProviders?.find(
    (item) => item.provider_id === input.selectedProviderId,
  );
  const effectiveCustomBaseUrl =
    isDifferingFromSaved && !input.customBaseUrlEdited
      ? (matchedSaved?.custom_base_url ?? '')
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
