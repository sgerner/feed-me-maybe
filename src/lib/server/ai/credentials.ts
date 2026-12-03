import crypto from 'node:crypto';
import type { getDb } from '../db/index.ts';
import { decrypt } from './crypto';

export const AI_CONFIG_REVISION_SETTING = 'ai_config_revision';

type SettingsStatementDb = Pick<ReturnType<typeof getDb>, 'prepare'>;

export function parseAiConfigRevision(
  value: string | null | undefined,
): number {
  const revision = Number(value || 0);
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

export function getAiConfigRevision(db: SettingsStatementDb): number {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AI_CONFIG_REVISION_SETTING) as { value: string | null } | undefined;
  return parseAiConfigRevision(row?.value);
}

export function advanceAiConfigRevision(
  db: SettingsStatementDb,
  now = Date.now(),
): number {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, '1', ?)
     ON CONFLICT(key) DO UPDATE SET
       value = CAST(COALESCE(value, '0') AS INTEGER) + 1,
       updated_at = excluded.updated_at`,
  ).run(AI_CONFIG_REVISION_SETTING, now);
  return getAiConfigRevision(db);
}

export function buildAiConfigRevisionToken(input: {
  revision: number;
  configId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  customBaseUrl?: string | null;
  updatedAt?: number | null;
  apiKeyNonce?: string | null;
  apiKeyEncrypted?: string | null;
}): string {
  const normalizedRevision =
    Number.isSafeInteger(input.revision) && input.revision >= 0
      ? input.revision
      : 0;
  const envelopeDigest = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        id: input.configId ?? '',
        providerId: input.providerId ?? '',
        modelId: input.modelId ?? '',
        customBaseUrl: (input.customBaseUrl ?? '').trim().replace(/\/+$/, ''),
        updatedAt: Number(input.updatedAt) || 0,
        nonce: input.apiKeyNonce ?? '',
        ciphertextLength: (input.apiKeyEncrypted ?? '').length,
        ciphertextTag: (input.apiKeyEncrypted ?? '').slice(-32),
      }),
    )
    .digest('hex')
    .slice(0, 16);
  return `rev-${normalizedRevision}-${envelopeDigest}`;
}

export const CREDENTIAL_KEY_PATTERN =
  /(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|(?:^|[_-])(?:TOKEN|PAT|KEY|SECRET))$/i;

export function isNamedCredentialKey(name: string): boolean {
  return name !== 'apiKey' && CREDENTIAL_KEY_PATTERN.test(name);
}

export function decryptProviderCredentials(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
): Record<string, string> {
  if (!encrypted || !nonce) return {};
  const plaintext = decrypt(encrypted, nonce);
  if (!plaintext) return {};

  try {
    const parsed: unknown = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      ),
    ) as Record<string, string>;
  } catch {
    // Older versions stored a single API key as plain encrypted text.
    const trimmed = plaintext.trim();
    return trimmed ? { apiKey: trimmed } : {};
  }
}

export function mergeProviderCredentials(
  existing: Record<string, string>,
  incoming: Record<string, unknown>,
): Record<string, string> {
  const sanitizedIncoming = Object.fromEntries(
    Object.entries(incoming)
      .filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      )
      .map(([key, value]) => [key, String(value).trim()]),
  );

  const hasIncomingNamedCredential = Object.keys(sanitizedIncoming).some(
    (key) => isNamedCredentialKey(key),
  );
  const merged: Record<string, string> = { ...existing, ...sanitizedIncoming };

  if (hasIncomingNamedCredential) {
    delete merged.apiKey;
  } else if (sanitizedIncoming.apiKey) {
    for (const key of Object.keys(merged)) {
      if (isNamedCredentialKey(key)) {
        delete merged[key];
      }
    }
  }

  return merged;
}

export function resolveProviderApiKey(
  decryptedConfig: Record<string, string>,
  requiredEnvVars: string[] = [],
): string {
  const keyVariable = [
    ...requiredEnvVars.filter((name) => isNamedCredentialKey(name)),
    ...Object.keys(decryptedConfig).filter((name) =>
      isNamedCredentialKey(name),
    ),
  ].find((name) => decryptedConfig[name]?.trim());

  return (
    (keyVariable ? decryptedConfig[keyVariable]?.trim() : '') ||
    decryptedConfig.apiKey?.trim() ||
    ''
  );
}

export function hasProviderCredentials(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
): boolean {
  return Object.keys(decryptProviderCredentials(encrypted, nonce)).length > 0;
}
