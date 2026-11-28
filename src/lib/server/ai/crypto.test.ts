import { describe, expect, it } from 'vitest';
import { decrypt, encrypt } from './crypto';
import { hasProviderCredentials, hasUsableProviderAuth } from './credentials';

describe('AI credential encryption', () => {
  it('round-trips with an explicit application secret', () => {
    const encrypted = encrypt('do-not-send-to-browser');
    expect(decrypt(encrypted.encrypted, encrypted.nonce)).toBe(
      'do-not-send-to-browser',
    );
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
        'https://public.example/v1',
      ),
    ).toBe(false);
    expect(
      hasUsableProviderAuth(
        empty.encrypted,
        empty.nonce,
        'http://localhost:11434/v1',
      ),
    ).toBe(true);
    expect(
      hasUsableProviderAuth(
        empty.encrypted,
        empty.nonce,
        'https://[::1]:11434/v1',
      ),
    ).toBe(true);
    expect(hasUsableProviderAuth(configured.encrypted, configured.nonce)).toBe(
      true,
    );
  });
});
