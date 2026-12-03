import { describe, expect, it } from 'vitest';
import { redactSecrets } from './redact.js';

describe('redactSecrets', () => {
  it('redacts embedded URL userinfo and Basic or Bearer auth headers', () => {
    const authToken = Buffer.from('alice:s3cr3t').toString('base64');
    const credentialedUrl = [
      'https://',
      'alice',
      ':',
      's3cr3t',
      '@feeds.example.com/private.xml',
    ].join('');
    const message = `Failed fetching ${credentialedUrl} with Authorization: Basic ${authToken} and Bearer tok_live_12345`;
    const redacted = redactSecrets(message);
    expect(redacted).toBe(
      'Failed fetching https://[REDACTED]@feeds.example.com/private.xml with Authorization: Basic [REDACTED] and Bearer [REDACTED]',
    );
    expect(redacted).not.toContain('alice');
    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).not.toContain(authToken);
    expect(redacted).not.toContain('tok_live_12345');
  });
});
