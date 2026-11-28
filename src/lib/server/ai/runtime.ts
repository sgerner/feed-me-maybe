import { getDb } from '#lib/server/db/index.ts';
import { isLoopbackUrl } from '#lib/server/network.ts';
import {
  decryptProviderCredentials,
  hasUsableProviderAuth,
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

export function isAiProcessingConfigured(): boolean {
  const config = getProviderConfig();
  return Boolean(
    config &&
    hasUsableProviderAuth(
      config.api_key_encrypted,
      config.api_key_nonce,
      config.custom_base_url,
    ),
  );
}

function getProviderConfig() {
  const db = getDb();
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

const CREDENTIAL_KEY_PATTERN =
  /(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|(?:^|[_-])(?:TOKEN|PAT|KEY|SECRET))$/i;

export async function getConfiguredAiClient() {
  const config = getProviderConfig();

  if (!config) return null;

  const customBaseUrl = config.custom_base_url?.trim() || '';
  const hasLoopbackBaseUrl = isLoopbackUrl(customBaseUrl);
  const decryptedConfig = decryptProviderCredentials(
    config.api_key_encrypted,
    config.api_key_nonce,
  );
  if (Object.keys(decryptedConfig).length === 0 && !hasLoopbackBaseUrl) {
    return null;
  }

  const providerInfo = await getProvider(config.provider_id);
  if (!providerInfo && !customBaseUrl) return null;
  const modelInfo = providerInfo?.models.find(
    (model) => model.id === config.model_id,
  );
  const baseUrl = customBaseUrl || providerInfo?.baseUrl || '';

  const keyVariable = [
    ...(providerInfo?.requiredEnvVars ?? []).filter((name) =>
      CREDENTIAL_KEY_PATTERN.test(name),
    ),
    ...Object.keys(decryptedConfig).filter((name) =>
      CREDENTIAL_KEY_PATTERN.test(name),
    ),
  ].find((name) => decryptedConfig[name]?.trim());
  const apiKey =
    decryptedConfig.apiKey?.trim() ||
    (keyVariable ? decryptedConfig[keyVariable].trim() : '');

  const allowLoopback = isLoopbackUrl(baseUrl);
  if ((!apiKey && !allowLoopback) || !baseUrl) return null;

  return createAiClient({
    baseUrl,
    apiKey,
    model: config.model_id,
    providerId: config.provider_id,
    supportsTemperature: modelInfo?.temperature !== false,
    allowLoopback,
  });
}
