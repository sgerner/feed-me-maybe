import { getDb } from '#lib/server/db/index.ts';
import { isLoopbackUrl } from '#lib/server/network.ts';
import {
  hasUsableProviderAuth,
  inspectProviderCredentials,
  resolveProviderApiKey,
} from './credentials.ts';
import { createAiClient } from './client.ts';
import { isCustomAiProviderId } from './config-validation.ts';
import { getProvider } from './models-dev.ts';
import { ProviderHttpError } from './provider-error.ts';
import type { AiProvider } from './types.ts';

export {
  AI_CONFIG_REVISION_SETTING,
  advanceAiConfigRevision,
  getAiConfigRevision,
} from './config-revision.ts';

export const AI_PROVIDER_CATALOG_SNAPSHOT_SETTING =
  'ai_provider_catalog_snapshot';

export type PersistedCatalogModelCapabilities = {
  id: string;
  temperature: boolean;
  structuredOutput?: boolean;
  reasoning?: boolean;
};

export type PersistedCatalogProviderSnapshot = {
  provider_id: string;
  baseUrl: string;
  requiredEnvVars: string[];
  model?: PersistedCatalogModelCapabilities;
};

function normalizeCatalogHttpsBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== 'https:' ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      isLoopbackUrl(url)
    ) {
      return null;
    }
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function buildPersistedCatalogProviderSnapshot(
  provider: AiProvider,
  modelId: string,
): PersistedCatalogProviderSnapshot | null {
  if (isCustomAiProviderId(provider.id)) return null;
  const providerId = provider.id.trim();
  if (!providerId) return null;
  const baseUrl = normalizeCatalogHttpsBaseUrl(provider.baseUrl);
  if (!baseUrl) return null;
  const requiredEnvVars = Array.isArray(provider.requiredEnvVars)
    ? provider.requiredEnvVars.filter(
        (name): name is string =>
          typeof name === 'string' && name.trim().length > 0,
      )
    : [];
  const trimmedModelId = modelId.trim();
  const matchedModel = trimmedModelId
    ? provider.models.find((model) => model.id === trimmedModelId)
    : undefined;
  return {
    provider_id: providerId,
    baseUrl,
    requiredEnvVars,
    ...(matchedModel
      ? {
          model: {
            id: matchedModel.id,
            temperature: matchedModel.temperature !== false,
            ...(typeof matchedModel.structuredOutput === 'boolean'
              ? { structuredOutput: matchedModel.structuredOutput }
              : {}),
            ...(typeof matchedModel.reasoning === 'boolean'
              ? { reasoning: matchedModel.reasoning }
              : {}),
          },
        }
      : {}),
  };
}

export function savePersistedCatalogProviderSnapshot(
  provider: AiProvider,
  modelId: string,
  now = Date.now(),
  db = getDb(),
): void {
  const snapshot = buildPersistedCatalogProviderSnapshot(provider, modelId);
  if (!snapshot) return;
  const serialized = JSON.stringify(snapshot);
  const existing = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING) as { value: string } | undefined;
  if (existing?.value === serialized) return;
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING, serialized, now);
}

export function readPersistedCatalogProviderSnapshot(
  providerId: string,
  db = getDb(),
): PersistedCatalogProviderSnapshot | null {
  const normalizedProviderId = providerId.trim();
  if (!normalizedProviderId || isCustomAiProviderId(normalizedProviderId)) {
    return null;
  }
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_PROVIDER_CATALOG_SNAPSHOT_SETTING) as { value: string } | undefined;
  if (!row?.value) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (
    typeof record.provider_id !== 'string' ||
    record.provider_id.trim() !== normalizedProviderId
  ) {
    return null;
  }

  const baseUrl = normalizeCatalogHttpsBaseUrl(record.baseUrl);
  if (!baseUrl) return null;

  const requiredEnvVars = Array.isArray(record.requiredEnvVars)
    ? record.requiredEnvVars.filter(
        (name): name is string =>
          typeof name === 'string' && name.trim().length > 0,
      )
    : [];

  let model: PersistedCatalogModelCapabilities | undefined;
  if (
    record.model &&
    typeof record.model === 'object' &&
    !Array.isArray(record.model)
  ) {
    const modelRecord = record.model as Record<string, unknown>;
    if (
      typeof modelRecord.id === 'string' &&
      modelRecord.id.trim().length > 0
    ) {
      model = {
        id: modelRecord.id.trim(),
        temperature:
          typeof modelRecord.temperature === 'boolean'
            ? modelRecord.temperature
            : true,
        ...(typeof modelRecord.structuredOutput === 'boolean'
          ? { structuredOutput: modelRecord.structuredOutput }
          : {}),
        ...(typeof modelRecord.reasoning === 'boolean'
          ? { reasoning: modelRecord.reasoning }
          : {}),
      };
    }
  }

  return {
    provider_id: normalizedProviderId,
    baseUrl,
    requiredEnvVars,
    ...(model ? { model } : {}),
  };
}

export function clearPersistedCatalogProviderSnapshot(db = getDb()): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(
    AI_PROVIDER_CATALOG_SNAPSHOT_SETTING,
  );
}

type ProviderConfigRow = {
  provider_id: string;
  model_id: string;
  api_key_encrypted: string | null;
  api_key_nonce: string | null;
  custom_base_url: string | null;
};

export type AiModelScope = {
  providerId: string;
  modelId: string;
  customBaseUrl: string;
};

function isBackgroundAiEnabled(db = getDb()): boolean {
  const setting = db
    .prepare("SELECT value FROM app_settings WHERE key = 'ai_enabled'")
    .get() as { value: string } | undefined;
  return setting?.value !== 'false';
}

function getActiveProviderConfig(db = getDb()): ProviderConfigRow | undefined {
  return db
    .prepare(
      'SELECT * FROM provider_configs WHERE enabled = 1 ORDER BY updated_at DESC, id DESC LIMIT 1',
    )
    .get() as ProviderConfigRow | undefined;
}

function getProviderConfig(
  db = getDb(),
  options: { allowWhenBackgroundDisabled?: boolean } = {},
): ProviderConfigRow | undefined {
  if (!options.allowWhenBackgroundDisabled && !isBackgroundAiEnabled(db)) {
    return undefined;
  }
  return getActiveProviderConfig(db);
}

export function isAiProcessingConfigured(db = getDb()): boolean {
  const config = getProviderConfig(db);
  return Boolean(
    config &&
    hasUsableProviderAuth(
      config.api_key_encrypted,
      config.api_key_nonce,
      config.custom_base_url,
    ),
  );
}

export function isManualAiConfigured(db = getDb()): boolean {
  const config = getActiveProviderConfig(db);
  return Boolean(
    config &&
    hasUsableProviderAuth(
      config.api_key_encrypted,
      config.api_key_nonce,
      config.custom_base_url,
    ),
  );
}

export function isManualAiCredentialsUnreadable(db = getDb()): boolean {
  const config = getActiveProviderConfig(db);
  if (!config) return false;
  return inspectProviderCredentials(
    config.api_key_encrypted,
    config.api_key_nonce,
  ).isUnreadable;
}

export function getConfiguredAiModelScope(
  db = getDb(),
  options: { allowWhenBackgroundDisabled?: boolean } = {},
): AiModelScope {
  const config = getProviderConfig(db, options);
  return {
    providerId: config?.provider_id?.trim() || '',
    modelId: config?.model_id?.trim() || '',
    customBaseUrl: (config?.custom_base_url ?? '').trim().replace(/\/+$/, ''),
  };
}

export function getManualAiModelScope(db = getDb()): AiModelScope {
  return getConfiguredAiModelScope(db, { allowWhenBackgroundDisabled: true });
}

export async function getConfiguredAiClient(
  options: { allowWhenBackgroundDisabled?: boolean } = {},
) {
  const db = getDb();
  const config = getProviderConfig(db, options);

  if (!config) return null;

  const customBaseUrl = config.custom_base_url?.trim() || '';
  const allowLoopback = Boolean(customBaseUrl) && isLoopbackUrl(customBaseUrl);
  const inspectedCredentials = inspectProviderCredentials(
    config.api_key_encrypted,
    config.api_key_nonce,
  );
  if (inspectedCredentials.isUnreadable) {
    return null;
  }
  const decryptedConfig = inspectedCredentials.credentials;
  if (Object.keys(decryptedConfig).length === 0 && !allowLoopback) {
    return null;
  }

  let providerInfo: AiProvider | undefined;
  let catalogUnavailable = false;
  if (!isCustomAiProviderId(config.provider_id)) {
    try {
      providerInfo = await getProvider(config.provider_id);
    } catch {
      catalogUnavailable = true;
    }
  }

  if (providerInfo) {
    try {
      savePersistedCatalogProviderSnapshot(
        providerInfo,
        config.model_id,
        Date.now(),
        db,
      );
    } catch {
      // Best-effort snapshot persistence; do not fail client creation on readonly handles.
    }
  }

  const persistedFallback =
    !providerInfo && catalogUnavailable
      ? readPersistedCatalogProviderSnapshot(config.provider_id, db)
      : null;

  if (
    !customBaseUrl &&
    !providerInfo &&
    catalogUnavailable &&
    !persistedFallback
  ) {
    throw new ProviderHttpError(
      'AI provider catalog (models.dev) is temporarily unreachable.',
      503,
      undefined,
      { activateCooldown: true },
    );
  }

  const baseUrl =
    customBaseUrl || providerInfo?.baseUrl || persistedFallback?.baseUrl || '';
  if (!baseUrl) return null;

  const modelInfo = providerInfo
    ? providerInfo.models.find((model) => model.id === config.model_id)
    : persistedFallback?.model?.id === config.model_id
      ? persistedFallback.model
      : undefined;
  const requiredEnvVars =
    providerInfo?.requiredEnvVars ?? persistedFallback?.requiredEnvVars ?? [];
  const apiKey = resolveProviderApiKey(decryptedConfig, requiredEnvVars);

  if (!apiKey && !allowLoopback) return null;

  return createAiClient({
    baseUrl,
    apiKey,
    model: config.model_id,
    providerId: config.provider_id,
    supportsTemperature: modelInfo?.temperature !== false,
    supportsStructuredOutput: modelInfo?.structuredOutput,
    isReasoning: modelInfo?.reasoning,
    allowLoopback,
  });
}

export async function getManualAiClient() {
  return getConfiguredAiClient({ allowWhenBackgroundDisabled: true });
}
