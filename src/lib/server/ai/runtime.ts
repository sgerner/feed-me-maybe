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

export {
  AI_CONFIG_REVISION_SETTING,
  advanceAiConfigRevision,
  getAiConfigRevision,
} from './config-revision.ts';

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
  const config = getProviderConfig(getDb(), options);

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

  const providerInfo = isCustomAiProviderId(config.provider_id)
    ? undefined
    : await getProvider(config.provider_id).catch(() => undefined);
  const baseUrl = customBaseUrl || providerInfo?.baseUrl || '';
  if (!baseUrl) return null;

  const modelInfo = providerInfo?.models.find(
    (model) => model.id === config.model_id,
  );
  const apiKey = resolveProviderApiKey(
    decryptedConfig,
    providerInfo?.requiredEnvVars ?? [],
  );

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
