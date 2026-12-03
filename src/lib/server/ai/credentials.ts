import { isLoopbackUrl } from '#lib/server/network.ts';
import { decrypt } from './crypto';

export const CREDENTIAL_KEY_PATTERN =
  /(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|(?:^|[_-])(?:TOKEN|PAT|KEY|SECRET))$/i;

export function isCredentialKey(name: string): boolean {
  return name === 'apiKey' || CREDENTIAL_KEY_PATTERN.test(name);
}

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

export function resolveCanonicalCredential(
  credentials: Record<string, string>,
  requiredEnvVars: readonly string[] = [],
): { key: string; value: string } | null {
  for (const name of requiredEnvVars) {
    if (isNamedCredentialKey(name)) {
      const value = credentials[name]?.trim();
      if (value) return { key: name, value };
    }
  }

  for (const name of Object.keys(credentials)) {
    if (isNamedCredentialKey(name)) {
      const value = credentials[name]?.trim();
      if (value) return { key: name, value };
    }
  }

  const generic = credentials.apiKey?.trim();
  if (generic) {
    return { key: 'apiKey', value: generic };
  }

  return null;
}

export function resolveProviderApiKey(
  credentials: Record<string, string>,
  requiredEnvVars: readonly string[] = [],
): string {
  return resolveCanonicalCredential(credentials, requiredEnvVars)?.value ?? '';
}

export function mergeProviderCredentials(
  existingCredentials: Record<string, string>,
  incomingConfig: Record<string, unknown>,
  requiredEnvVars: readonly string[] = [],
): Record<string, string> {
  const sanitizedIncoming = Object.fromEntries(
    Object.entries(incomingConfig)
      .filter(
        ([, value]) => typeof value === 'string' && value.trim().length > 0,
      )
      .map(([key, value]) => [key, String(value).trim()]),
  );

  const nonSecretEntries = Object.fromEntries(
    Object.entries({ ...existingCredentials, ...sanitizedIncoming })
      .filter(
        ([key, value]) => !isCredentialKey(key) && value.trim().length > 0,
      )
      .map(([key, value]) => [key, value.trim()]),
  );

  const preferredEnvKey = requiredEnvVars.find((name) =>
    isNamedCredentialKey(name),
  );
  const incomingCredential = resolveCanonicalCredential(
    sanitizedIncoming,
    requiredEnvVars,
  );
  if (incomingCredential) {
    const canonicalKey =
      incomingCredential.key !== 'apiKey' &&
      (requiredEnvVars.length === 0 ||
        requiredEnvVars.includes(incomingCredential.key))
        ? incomingCredential.key
        : (preferredEnvKey ?? 'apiKey');
    return {
      ...nonSecretEntries,
      [canonicalKey]: incomingCredential.value,
    };
  }

  const existingCredential = resolveCanonicalCredential(
    existingCredentials,
    requiredEnvVars,
  );
  if (!existingCredential) {
    return {};
  }

  const canonicalKey =
    existingCredential.key !== 'apiKey' &&
    (requiredEnvVars.length === 0 ||
      requiredEnvVars.includes(existingCredential.key))
      ? existingCredential.key
      : (preferredEnvKey ?? 'apiKey');
  return {
    ...nonSecretEntries,
    [canonicalKey]: existingCredential.value,
  };
}

export function hasProviderCredentials(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
): boolean {
  return Boolean(
    resolveCanonicalCredential(decryptProviderCredentials(encrypted, nonce)),
  );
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
