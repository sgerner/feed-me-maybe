import { getDb } from '#lib/server/db/index.ts';
import {
  decryptProviderCredentials,
  hasProviderCredentials,
  resolveProviderApiKey,
} from './credentials';
import { createAiClient } from './client';
import { getProvider } from './models-dev';

type ProviderConfigRow = {
  provider_id: string;
  model_id: string;
  api_key_encrypted: string | null;
  api_key_nonce: string | null;
  custom_base_url: string | null;
};

export function isAiProcessingConfigured(db = getDb()): boolean {
  const config = getProviderConfig(db);
  return Boolean(
    config &&
    hasProviderCredentials(config.api_key_encrypted, config.api_key_nonce),
  );
}

function getProviderConfig(db = getDb()) {
  const setting = db
    .prepare("SELECT value FROM app_settings WHERE key = 'ai_enabled'")
    .get() as { value: string } | undefined;
  if (setting?.value === 'false') return undefined;
  return db
    .prepare(
      'SELECT * FROM provider_configs WHERE enabled = 1 ORDER BY updated_at DESC, id DESC LIMIT 1',
    )
    .get() as ProviderConfigRow | undefined;
}

export async function getConfiguredAiClient() {
  const config = getProviderConfig();

  if (!config) return null;

  const decryptedConfig = decryptProviderCredentials(
    config.api_key_encrypted,
    config.api_key_nonce,
  );
  if (Object.keys(decryptedConfig).length === 0) return null;

  let providerInfo;
  try {
    providerInfo = await getProvider(config.provider_id);
  } catch {
    providerInfo = undefined;
  }

  const customBaseUrl = config.custom_base_url?.trim() || '';
  const baseUrl = customBaseUrl || providerInfo?.baseUrl || '';
  if (!baseUrl) return null;

  const modelInfo = providerInfo?.models.find(
    (model) => model.id === config.model_id,
  );
  const apiKey = resolveProviderApiKey(
    decryptedConfig,
    providerInfo?.requiredEnvVars,
  );

  if (!apiKey) return null;

  return createAiClient({
    baseUrl,
    apiKey,
    model: config.model_id,
    providerId: config.provider_id,
    supportsTemperature: modelInfo?.temperature !== false,
  });
}

export type AiModelScope = {
  providerId: string;
  modelId: string;
  customBaseUrl: string;
};

export function getConfiguredAiModelScope(db = getDb()): AiModelScope {
  const config = getProviderConfig(db);
  if (!config) {
    return { providerId: '', modelId: '', customBaseUrl: '' };
  }
  return {
    providerId: config.provider_id.trim(),
    modelId: config.model_id.trim(),
    customBaseUrl: (config.custom_base_url ?? '').trim().replace(/\/+$/, ''),
  };
}
