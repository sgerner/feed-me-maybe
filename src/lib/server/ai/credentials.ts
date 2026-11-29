import { isLoopbackUrl } from '#lib/server/network.ts';
import { decrypt } from './crypto';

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

export function hasUsableProviderAuth(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
  customBaseUrl?: string | null,
): boolean {
  return (
    isLoopbackUrl(customBaseUrl) || hasProviderCredentials(encrypted, nonce)
  );
}
