import crypto from 'node:crypto';
import { readPrivateEnv } from '#lib/server/env.ts';

function getAppSecret(): string {
  const secret = readPrivateEnv('APP_SECRET');
  if (!secret || secret.length < 32) {
    throw new Error(
      'APP_SECRET must be set to a random value of at least 32 characters before storing encrypted credentials.',
    );
  }
  return secret;
}

const ENCRYPTED_SECRET_PREFIX = 'v1:';
const AI_SECRET_KEY_FINGERPRINT_DOMAIN =
  'feed-me-maybe:ai-secret-key-fingerprint:v1';

export const AI_SECRET_KEY_FINGERPRINT_SETTING = 'ai_secret_key_fingerprint';

export function getAiSecretKeyFingerprint(): string {
  try {
    return crypto
      .createHmac('sha256', getAppSecret())
      .update(AI_SECRET_KEY_FINGERPRINT_DOMAIN, 'utf8')
      .digest('hex');
  } catch {
    return '';
  }
}

export function encrypt(text: string): { encrypted: string; nonce: string } {
  const key = crypto.createHash('sha256').update(getAppSecret()).digest();
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return { encrypted: encrypted + authTag, nonce: nonce.toString('hex') };
}

export function decryptStrict(
  encrypted: string,
  nonceHex: string,
): string | null {
  if (
    !/^[0-9a-f]{24}$/i.test(nonceHex) ||
    encrypted.length < 32 ||
    encrypted.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(encrypted)
  ) {
    return null;
  }
  try {
    const key = crypto.createHash('sha256').update(getAppSecret()).digest();
    const nonce = Buffer.from(nonceHex, 'hex');
    const authTag = Buffer.from(encrypted.slice(-32), 'hex');
    const ciphertext = encrypted.slice(0, -32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(authTag);
    let dec = decipher.update(ciphertext, 'hex', 'utf8');
    dec += decipher.final('utf8');
    return dec;
  } catch {
    return null;
  }
}

export function decrypt(encrypted: string, nonceHex: string): string {
  return decryptStrict(encrypted, nonceHex) ?? '';
}

export function protectSecretEnvelope(
  secret: string | undefined | null,
  emptyFallback?: '',
): string;
export function protectSecretEnvelope<TEmpty>(
  secret: string | undefined | null,
  emptyFallback: TEmpty,
): string | TEmpty;
export function protectSecretEnvelope<TEmpty = ''>(
  secret: string | undefined | null,
  emptyFallback: TEmpty = '' as TEmpty,
): string | TEmpty {
  if (!secret) return emptyFallback;
  const { encrypted, nonce } = encrypt(secret);
  return `${ENCRYPTED_SECRET_PREFIX}${nonce}:${encrypted}`;
}

export function revealSecretEnvelope(
  stored: string | undefined | null,
  emptyFallback?: '',
): string;
export function revealSecretEnvelope<TEmpty>(
  stored: string | undefined | null,
  emptyFallback: TEmpty,
): string | TEmpty;
export function revealSecretEnvelope<TEmpty = ''>(
  stored: string | undefined | null,
  emptyFallback: TEmpty = '' as TEmpty,
): string | TEmpty {
  if (!stored) return emptyFallback;
  if (!stored.startsWith(ENCRYPTED_SECRET_PREFIX)) return stored;
  const separator = stored.indexOf(':', ENCRYPTED_SECRET_PREFIX.length);
  if (
    separator <= ENCRYPTED_SECRET_PREFIX.length ||
    separator >= stored.length - 1
  ) {
    return '';
  }
  return decrypt(
    stored.slice(separator + 1),
    stored.slice(ENCRYPTED_SECRET_PREFIX.length, separator),
  );
}
