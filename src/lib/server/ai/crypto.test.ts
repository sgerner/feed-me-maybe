import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decrypt,
  decryptStrict,
  encrypt,
  getAiSecretKeyFingerprint,
  protectSecretEnvelope,
  revealSecretEnvelope,
} from './crypto';
import {
  hasProviderCredentials,
  hasUsableProviderAuth,
  inspectProviderCredentials,
  isProviderCredentialsUnreadable,
} from './credentials';

describe('AI credential encryption', () => {
  it('round-trips with an explicit application secret', () => {
    const encrypted = encrypt('do-not-send-to-browser');
    expect(decrypt(encrypted.encrypted, encrypted.nonce)).toBe(
      'do-not-send-to-browser',
    );
  });

  it('protects and reveals v1 secret envelopes with configurable empty fallbacks, legacy plaintext passthrough, and malformed envelope safety', () => {
    expect(protectSecretEnvelope('')).toBe('');
    expect(protectSecretEnvelope(undefined)).toBe('');
    expect(protectSecretEnvelope(null, '')).toBe('');
    expect(protectSecretEnvelope('', null)).toBeNull();
    expect(protectSecretEnvelope(null, null)).toBeNull();
    expect(protectSecretEnvelope(undefined, null)).toBeNull();

    expect(revealSecretEnvelope('')).toBe('');
    expect(revealSecretEnvelope(undefined)).toBe('');
    expect(revealSecretEnvelope(null, '')).toBe('');
    expect(revealSecretEnvelope('', null)).toBeNull();
    expect(revealSecretEnvelope(null, null)).toBeNull();

    const envelope = protectSecretEnvelope('s3cr3t:with:colons', null);
    expect(envelope).not.toBeNull();
    expect(envelope!.startsWith('v1:')).toBe(true);
    expect(envelope).not.toContain('s3cr3t');
    expect(revealSecretEnvelope(envelope)).toBe('s3cr3t:with:colons');

    // Legacy plaintext values without v1: pass through unchanged
    expect(revealSecretEnvelope('legacy-plaintext-value')).toBe(
      'legacy-plaintext-value',
    );

    // Malformed or undecryptable v1: envelopes return empty string
    expect(revealSecretEnvelope('v1:')).toBe('');
    expect(revealSecretEnvelope('v1:no-second-colon')).toBe('');
    expect(revealSecretEnvelope('v1::missing-nonce')).toBe('');
    expect(revealSecretEnvelope('v1:00112233445566778899aabb:')).toBe('');
    expect(revealSecretEnvelope('v1:bad:ciphertext')).toBe('');

    const previousSecret = process.env.APP_SECRET;
    try {
      process.env.APP_SECRET = 'd'.repeat(32);
      expect(revealSecretEnvelope(envelope)).toBe('');
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });

  it('does not treat an encrypted empty configuration as usable credentials unless paired with a loopback endpoint', () => {
    const empty = encrypt(JSON.stringify({}));
    const configured = encrypt(JSON.stringify({ apiKey: 'provider-key' }));

    expect(hasProviderCredentials(empty.encrypted, empty.nonce)).toBe(false);
    expect(hasProviderCredentials(configured.encrypted, configured.nonce)).toBe(
      true,
    );

    expect(hasUsableProviderAuth(empty.encrypted, empty.nonce, null)).toBe(
      false,
    );
    expect(
      hasUsableProviderAuth(
        empty.encrypted,
        empty.nonce,
        'https://api.openai.com/v1',
      ),
    ).toBe(false);
    expect(
      hasUsableProviderAuth(
        empty.encrypted,
        empty.nonce,
        'http://127.0.0.1:11434/v1',
      ),
    ).toBe(true);
    expect(
      hasUsableProviderAuth(
        empty.encrypted,
        empty.nonce,
        'https://localhost:8443/v1',
      ),
    ).toBe(true);
    expect(
      hasUsableProviderAuth(configured.encrypted, configured.nonce, null),
    ).toBe(true);
  });

  it('distinguishes unreadable ciphertexts from empty configurations and computes an HMAC-SHA256 secret fingerprint without exposing APP_SECRET', () => {
    const previousSecret = process.env.APP_SECRET;
    const secretA = 'x'.repeat(32);
    const secretB = 'y'.repeat(32);

    try {
      process.env.APP_SECRET = secretA;
      const fpA = getAiSecretKeyFingerprint();
      expect(fpA).toMatch(/^[0-9a-f]{64}$/);
      expect(fpA).not.toContain(secretA);
      expect(fpA).toBe(
        crypto
          .createHmac('sha256', secretA)
          .update('feed-me-maybe:ai-secret-key-fingerprint:v1', 'utf8')
          .digest('hex'),
      );

      // Empty ciphertext and nonce represent a keyless config, not an unreadable error
      expect(inspectProviderCredentials('', '')).toEqual({
        credentials: {},
        hasStoredCiphertext: false,
        isUnreadable: false,
        hasCredentials: false,
      });
      expect(inspectProviderCredentials(null, undefined)).toEqual({
        credentials: {},
        hasStoredCiphertext: false,
        isUnreadable: false,
        hasCredentials: false,
      });
      expect(hasUsableProviderAuth('', '', 'http://127.0.0.1:11434/v1')).toBe(
        true,
      );

      // Half-populated or malformed ciphertext/nonce fails closed even for loopback URLs
      const encryptedUnderA = encrypt(
        JSON.stringify({ CLOUDFLARE_ACCOUNT_ID: 'cf-acc', apiKey: 'cf-tok' }),
      );
      expect(
        isProviderCredentialsUnreadable(encryptedUnderA.encrypted, ''),
      ).toBe(true);
      expect(isProviderCredentialsUnreadable('', encryptedUnderA.nonce)).toBe(
        true,
      );
      expect(decryptStrict('not-hex', encryptedUnderA.nonce)).toBeNull();
      expect(
        hasUsableProviderAuth(
          encryptedUnderA.encrypted,
          '',
          'http://127.0.0.1:11434/v1',
        ),
      ).toBe(false);

      // Mismatched APP_SECRET marks stored ciphertexts unreadable and blocks loopback auth
      process.env.APP_SECRET = secretB;
      const fpB = getAiSecretKeyFingerprint();
      expect(fpB).toMatch(/^[0-9a-f]{64}$/);
      expect(fpB).not.toBe(fpA);
      expect(fpB).not.toContain(secretB);

      expect(
        decryptStrict(encryptedUnderA.encrypted, encryptedUnderA.nonce),
      ).toBeNull();
      expect(
        inspectProviderCredentials(
          encryptedUnderA.encrypted,
          encryptedUnderA.nonce,
        ),
      ).toEqual({
        credentials: {},
        hasStoredCiphertext: true,
        isUnreadable: true,
        hasCredentials: false,
      });
      for (const loopbackUrl of [
        'http://127.0.0.1:11434/v1',
        'https://localhost:8443/v1',
        'http://[::1]:11434/v1',
      ]) {
        expect(
          hasUsableProviderAuth(
            encryptedUnderA.encrypted,
            encryptedUnderA.nonce,
            loopbackUrl,
          ),
        ).toBe(false);
      }

      // Short/invalid APP_SECRET returns empty fingerprint without throwing
      process.env.APP_SECRET = 'short-secret';
      expect(getAiSecretKeyFingerprint()).toBe('');
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });
});
