import { getDb } from '#lib/server/db/index.ts';
import { isLoopbackUrl } from '#lib/server/network.ts';
import type { AiProvider } from './types.ts';

const CUSTOM_PROVIDER_ID = 'custom';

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

function isCustomProviderId(value: string): boolean {
  return value.trim() === CUSTOM_PROVIDER_ID;
}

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
  if (isCustomProviderId(provider.id)) return null;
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
  if (!normalizedProviderId || isCustomProviderId(normalizedProviderId)) {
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
