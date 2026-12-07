import { describe, expect, it } from 'vitest';
import {
  decrypt,
  encrypt,
  protectSecretEnvelope,
  revealSecretEnvelope,
} from './crypto';
import { hasProviderCredentials, hasUsableProviderAuth } from './credentials';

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
});
