import {
  assertPublicNetworkUrl,
  isLoopbackUrl,
  SafeFetchError,
} from '#lib/server/network.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  hasProviderCredentials,
  inspectProviderCredentials,
  isNamedCredentialKey,
  isProviderCredentialsUnreadable,
  type ProviderCredentialInspection,
  resolveCanonicalCredential,
  UNREADABLE_AI_CREDENTIALS_ERROR,
} from '#lib/server/ai/credentials.ts';
import {
  readPersistedCatalogProviderSnapshot,
  type PersistedCatalogProviderSnapshot,
} from '#lib/server/ai/catalog-snapshot.ts';
import { getProvider } from '#lib/server/ai/models-dev.ts';
import { redactSecrets } from '#lib/server/ai/redact.ts';
import type { AiProvider } from '#lib/server/ai/types.ts';

export const CUSTOM_AI_PROVIDER_ID = 'custom';

export function isCustomAiProviderId(
  value: string | null | undefined,
): boolean {
  return value?.trim() === CUSTOM_AI_PROVIDER_ID;
}

export function isValidCustomModelId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    ![...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x20 || code === 0x7f;
    })
  );
}

export function normalizeComparableBaseUrl(
  value: string | null | undefined,
): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

export async function validateCustomBaseUrl(
  rawUrl: string,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  let parsedCustomUrl: URL;
  try {
    parsedCustomUrl = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      error: 'Custom base URL must be a valid HTTPS or loopback URL',
    };
  }

  const isLoopback = isLoopbackUrl(parsedCustomUrl);
  if (
    parsedCustomUrl.username ||
    parsedCustomUrl.password ||
    parsedCustomUrl.search ||
    parsedCustomUrl.hash ||
    (parsedCustomUrl.protocol !== 'https:' && !isLoopback)
  ) {
    return {
      ok: false,
      error:
        'Custom base URL must use HTTPS or a loopback URL (localhost, 127.0.0.1, or ::1) without credentials, query strings, or fragments',
    };
  }

  if (isLoopback) {
    return { ok: true, url: parsedCustomUrl.href.replace(/\/+$/, '') };
  }

  try {
    const resolved = await assertPublicNetworkUrl(parsedCustomUrl.href);
    return { ok: true, url: resolved.href.replace(/\/+$/, '') };
  } catch (err) {
    if (err instanceof SafeFetchError) {
      return {
        ok: false,
        error: 'Custom base URL must resolve to a public HTTPS host',
      };
    }
    throw err;
  }
}

export type StoredProviderConfigRow = {
  id: string;
  provider_id: string;
  model_id: string;
  custom_base_url: string | null;
  enabled: number;
  api_key_encrypted: string | null;
  api_key_nonce: string | null;
};

export type AiConfigRequestPayload = {
  providerId: unknown;
  modelId: unknown;
  config?: unknown;
  customBaseUrl?: unknown;
  confirmCustomBaseUrl?: unknown;
  replaceUnreadableCredentials?: unknown;
};

export type UnreadableCredentialsPolicy =
  'all_rows' | 'target_without_incoming_credential';

export type ValidateAiConfigRequestOptions = {
  unreadableCredentialsPolicy: UnreadableCredentialsPolicy;
  requireResolvedBaseUrl?: boolean;
  allowCatalogUnavailableWithExisting?: boolean;
  redactUrlError?: boolean;
  db?: ReturnType<typeof getDb>;
};

export type ValidatedAiConfigRequest = {
  ok: true;
  db: ReturnType<typeof getDb>;
  providerId: string;
  modelId: string;
  safeConfig: Record<string, string>;
  allConfigRows: StoredProviderConfigRow[];
  previousActive: StoredProviderConfigRow | undefined;
  existing: StoredProviderConfigRow | undefined;
  inspectedExisting: ProviderCredentialInspection;
  existingCredentials: Record<string, string>;
  incomingSecretCandidates: string[];
  isCustomProvider: boolean;
  provider: AiProvider | undefined;
  persistedSnapshot: PersistedCatalogProviderSnapshot | null;
  requiredEnvVars: string[];
  catalogUnavailable: boolean;
  validatedBaseUrl: string | null;
  resolvedBaseUrl: string;
  replaceUnreadableCredentials: boolean;
};

export type InvalidAiConfigRequest = {
  ok: false;
  status: 400 | 409;
  error: string;
};

export type ResolveValidatedAiConfigRequestResult =
  ValidatedAiConfigRequest | InvalidAiConfigRequest;

export async function resolveValidatedAiConfigRequest(
  payload: AiConfigRequestPayload,
  options: ValidateAiConfigRequestOptions,
): Promise<ResolveValidatedAiConfigRequestResult> {
  const {
    providerId,
    modelId,
    config,
    customBaseUrl,
    confirmCustomBaseUrl,
    replaceUnreadableCredentials,
  } = payload;
  const {
    unreadableCredentialsPolicy,
    requireResolvedBaseUrl = false,
    allowCatalogUnavailableWithExisting = false,
    redactUrlError = false,
  } = options;

  if (typeof providerId !== 'string' || typeof modelId !== 'string') {
    return {
      ok: false,
      status: 400,
      error: 'providerId and modelId required',
    };
  }

  const providerIdValue = providerId.trim();
  const modelIdValue = modelId.trim();
  if (!providerIdValue || !modelIdValue) {
    return {
      ok: false,
      status: 400,
      error: 'providerId and modelId required',
    };
  }

  if (
    (config !== undefined &&
      (typeof config !== 'object' ||
        config === null ||
        Array.isArray(config))) ||
    (customBaseUrl !== undefined && typeof customBaseUrl !== 'string') ||
    (confirmCustomBaseUrl !== undefined &&
      typeof confirmCustomBaseUrl !== 'boolean') ||
    (replaceUnreadableCredentials !== undefined &&
      typeof replaceUnreadableCredentials !== 'boolean')
  ) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid AI configuration',
    };
  }

  const safeConfig = Object.fromEntries(
    Object.entries((config || {}) as Record<string, unknown>)
      .filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      )
      .map(([key, value]) => [key, String(value).trim()]),
  );

  const db = options.db ?? getDb();
  const allConfigRows = db
    .prepare(
      `SELECT id, provider_id, model_id, custom_base_url, enabled,
              api_key_encrypted, api_key_nonce
       FROM provider_configs
       ORDER BY enabled DESC, updated_at DESC, id DESC`,
    )
    .all() as StoredProviderConfigRow[];

  const hasUnreadableRows = allConfigRows.some((row) =>
    isProviderCredentialsUnreadable(row.api_key_encrypted, row.api_key_nonce),
  );
  const shouldReplaceUnreadable = replaceUnreadableCredentials === true;

  if (
    unreadableCredentialsPolicy === 'all_rows' &&
    hasUnreadableRows &&
    !shouldReplaceUnreadable
  ) {
    return {
      ok: false,
      status: 409,
      error: UNREADABLE_AI_CREDENTIALS_ERROR,
    };
  }

  const previousActive = allConfigRows.find((row) => row.enabled === 1);
  const existingRows = allConfigRows.filter(
    (row) => row.provider_id === providerIdValue,
  );
  const existing =
    existingRows.find((row) =>
      hasProviderCredentials(row.api_key_encrypted, row.api_key_nonce),
    ) ?? existingRows[0];

  const inspectedExisting = inspectProviderCredentials(
    existing?.api_key_encrypted,
    existing?.api_key_nonce,
  );
  const existingCredentials = inspectedExisting.credentials;
  const incomingSecretCandidates = [
    ...Object.values(safeConfig),
    ...Object.values(existingCredentials),
  ];

  const isCustomProvider = isCustomAiProviderId(providerIdValue);
  let provider: AiProvider | undefined;
  let catalogUnavailable = false;
  if (!isCustomProvider) {
    try {
      provider = await getProvider(providerIdValue);
    } catch {
      provider = undefined;
      catalogUnavailable = true;
    }
  }
  const persistedSnapshot =
    !isCustomProvider && !provider && catalogUnavailable
      ? readPersistedCatalogProviderSnapshot(providerIdValue, db)
      : null;

  const rawCustomBaseUrl =
    typeof customBaseUrl === 'string' ? customBaseUrl.trim() : '';
  const isCrossProviderSwitch = Boolean(
    previousActive && previousActive.provider_id !== providerIdValue,
  );
  const matchesOtherProviderUrl =
    rawCustomBaseUrl.length > 0 &&
    allConfigRows.some(
      (row) =>
        row.provider_id !== providerIdValue &&
        normalizeComparableBaseUrl(row.custom_base_url) ===
          normalizeComparableBaseUrl(rawCustomBaseUrl),
    );
  const matchesExistingTargetProviderUrl =
    rawCustomBaseUrl.length > 0 &&
    Boolean(existing?.custom_base_url) &&
    normalizeComparableBaseUrl(existing?.custom_base_url) ===
      normalizeComparableBaseUrl(rawCustomBaseUrl);
  const isCatalogModel = Boolean(
    provider?.models.some((model) => model.id === modelIdValue),
  );
  const stripUnconfirmedCrossProviderUrl = isCustomProvider
    ? confirmCustomBaseUrl === false
    : rawCustomBaseUrl.length > 0 &&
      confirmCustomBaseUrl !== true &&
      !matchesExistingTargetProviderUrl &&
      (confirmCustomBaseUrl === false ||
        matchesOtherProviderUrl ||
        (isCrossProviderSwitch && isCatalogModel));
  const effectiveCustomBaseUrl = stripUnconfirmedCrossProviderUrl
    ? ''
    : rawCustomBaseUrl;

  let validatedBaseUrl: string | null =
    customBaseUrl === undefined || stripUnconfirmedCrossProviderUrl
      ? (existing?.custom_base_url ?? null)
      : null;
  if (effectiveCustomBaseUrl) {
    const urlCheck = await validateCustomBaseUrl(effectiveCustomBaseUrl);
    if (!urlCheck.ok) {
      return {
        ok: false,
        status: 400,
        error: redactUrlError
          ? redactSecrets(urlCheck.error, incomingSecretCandidates)
          : urlCheck.error,
      };
    }
    validatedBaseUrl = urlCheck.url;
  }

  if (isCustomProvider && !validatedBaseUrl) {
    return {
      ok: false,
      status: 400,
      error: 'Enter a custom base URL for the custom provider.',
    };
  }

  const resolvedBaseUrl =
    validatedBaseUrl || provider?.baseUrl || persistedSnapshot?.baseUrl || '';
  if (requireResolvedBaseUrl) {
    if (!resolvedBaseUrl) {
      return {
        ok: false,
        status: 400,
        error: catalogUnavailable
          ? 'Model registry is unreachable. Enter a custom base URL to test this connection.'
          : 'Select a supported text chat model and provider, or enter a custom base URL.',
      };
    }
  } else {
    const isCustomModel = Boolean(validatedBaseUrl);
    const canUseProvider = Boolean(
      isCustomProvider ||
      provider ||
      isCustomModel ||
      (allowCatalogUnavailableWithExisting && catalogUnavailable && existing),
    );
    if (!canUseProvider) {
      return {
        ok: false,
        status: 400,
        error: 'Select a supported text chat model and provider.',
      };
    }
  }

  const isModelValid = Boolean(
    provider?.models.some((model) => model.id === modelIdValue) ||
    isValidCustomModelId(modelIdValue),
  );
  if (!isModelValid) {
    return {
      ok: false,
      status: 400,
      error: 'Enter a valid model ID for the selected provider.',
    };
  }

  const requiredEnvVars =
    provider?.requiredEnvVars ?? persistedSnapshot?.requiredEnvVars ?? [];

  if (
    unreadableCredentialsPolicy === 'all_rows' &&
    hasUnreadableRows &&
    shouldReplaceUnreadable &&
    !isLoopbackUrl(validatedBaseUrl)
  ) {
    const namedCredentialVars = requiredEnvVars.filter((envVar) =>
      isNamedCredentialKey(envVar),
    );
    const hasCanonicalCredential = Boolean(
      resolveCanonicalCredential(safeConfig, requiredEnvVars),
    );
    const missingRequiredEnvVars = requiredEnvVars.filter((envVar) => {
      if (safeConfig[envVar]) return false;
      if (
        isNamedCredentialKey(envVar) &&
        namedCredentialVars.length === 1 &&
        Boolean(safeConfig.apiKey)
      ) {
        return false;
      }
      return true;
    });
    if (!hasCanonicalCredential || missingRequiredEnvVars.length > 0) {
      return {
        ok: false,
        status: 400,
        error:
          missingRequiredEnvVars.length > 0
            ? `Enter all required credentials (${missingRequiredEnvVars.join(', ')}) before replacing unreadable AI settings.`
            : 'Enter a provider credential before replacing unreadable AI settings.',
      };
    }
  }

  if (
    unreadableCredentialsPolicy === 'target_without_incoming_credential' &&
    inspectedExisting.isUnreadable &&
    !resolveCanonicalCredential(safeConfig, requiredEnvVars)
  ) {
    return {
      ok: false,
      status: 409,
      error: UNREADABLE_AI_CREDENTIALS_ERROR,
    };
  }

  return {
    ok: true,
    db,
    providerId: providerIdValue,
    modelId: modelIdValue,
    safeConfig,
    allConfigRows,
    previousActive,
    existing,
    inspectedExisting,
    existingCredentials,
    incomingSecretCandidates,
    isCustomProvider,
    provider,
    persistedSnapshot,
    requiredEnvVars,
    catalogUnavailable,
    validatedBaseUrl,
    resolvedBaseUrl,
    replaceUnreadableCredentials: shouldReplaceUnreadable,
  };
}
