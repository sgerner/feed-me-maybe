import { isLoopbackUrl } from '#lib/server/network.ts';
import {
  AI_SECRET_KEY_FINGERPRINT_SETTING,
  decryptStrict,
  getAiSecretKeyFingerprint,
} from './crypto.ts';

export { AI_SECRET_KEY_FINGERPRINT_SETTING, getAiSecretKeyFingerprint };

export const UNREADABLE_AI_CREDENTIALS_ERROR =
  'Saved AI provider credentials are unreadable. Restore APP_SECRET or clear saved AI settings before saving.';

export type ProviderCredentialInspection = {
  credentials: Record<string, string>;
  hasStoredCiphertext: boolean;
  isUnreadable: boolean;
  hasCredentials: boolean;
};

export const CREDENTIAL_KEY_PATTERN =
  /(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|(?:^|[_-])(?:TOKEN|PAT|KEY|SECRET))$/i;

export function isCredentialKey(name: string): boolean {
  return name === 'apiKey' || CREDENTIAL_KEY_PATTERN.test(name);
}

export function isNamedCredentialKey(name: string): boolean {
  return name !== 'apiKey' && CREDENTIAL_KEY_PATTERN.test(name);
}

function parseDecryptedCredentials(plaintext: string): Record<string, string> {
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

export function inspectProviderCredentials(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
): ProviderCredentialInspection {
  const normalizedEncrypted = encrypted?.trim() ?? '';
  const normalizedNonce = nonce?.trim() ?? '';
  if (!normalizedEncrypted && !normalizedNonce) {
    return {
      credentials: {},
      hasStoredCiphertext: false,
      isUnreadable: false,
      hasCredentials: false,
    };
  }
  if (!normalizedEncrypted || !normalizedNonce) {
    return {
      credentials: {},
      hasStoredCiphertext: true,
      isUnreadable: true,
      hasCredentials: false,
    };
  }

  const plaintext = decryptStrict(normalizedEncrypted, normalizedNonce);
  if (plaintext === null) {
    return {
      credentials: {},
      hasStoredCiphertext: true,
      isUnreadable: true,
      hasCredentials: false,
    };
  }

  const credentials = parseDecryptedCredentials(plaintext);
  return {
    credentials,
    hasStoredCiphertext: true,
    isUnreadable: false,
    hasCredentials: Boolean(resolveCanonicalCredential(credentials)),
  };
}

export function isProviderCredentialsUnreadable(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
): boolean {
  return inspectProviderCredentials(encrypted, nonce).isUnreadable;
}

export function decryptProviderCredentials(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
): Record<string, string> {
  return inspectProviderCredentials(encrypted, nonce).credentials;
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
  return inspectProviderCredentials(encrypted, nonce).hasCredentials;
}

export function hasUsableProviderAuth(
  encrypted: string | null | undefined,
  nonce: string | null | undefined,
  customBaseUrl?: string | null,
): boolean {
  const inspected = inspectProviderCredentials(encrypted, nonce);
  if (inspected.isUnreadable) return false;
  return isLoopbackUrl(customBaseUrl) || inspected.hasCredentials;
}
