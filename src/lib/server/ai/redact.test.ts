import { describe, expect, it } from 'vitest';
import { buildCaughtFetchErrorResult } from '#lib/server/feed/fetcher.ts';
import { sanitizeErrorDetails } from '#lib/server/logging.ts';
import {
  MAX_DIAGNOSTIC_ERROR_LENGTH,
  redactBoundedSecrets,
  redactSecrets,
} from './redact.js';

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

  it('redacts userinfo containing @ symbols and non-http feed:// URLs', () => {
    const complexCreds = ['member@site.test', 'p@ss:w0rd'].join(':');
    const feedSchemeCreds = ['reader-user', 'reader-secret'].join(':');
    const message = `Import error on https://${complexCreds}@vault.example.com/rss.xml and feed://${feedSchemeCreds}@vault.example.com/atom.xml`;
    const redacted = redactSecrets(message);
    expect(redacted).toBe(
      'Import error on https://[REDACTED]@vault.example.com/rss.xml and feed://[REDACTED]@vault.example.com/atom.xml',
    );
    expect(redacted).not.toContain('member@site.test');
    expect(redacted).not.toContain('p@ss:w0rd');
    expect(redacted).not.toContain('reader-user');
    expect(redacted).not.toContain('reader-secret');
  });

  it('redacts Cookie, Set-Cookie, Authorization, X-API-Key headers, query credentials, and stored feed secrets', () => {
    const raw =
      'HTTP 403 at https://feeds.example.com/private?access_token=tok_abc987&password=pw_xyz123 ' +
      '(Cookie: sid=super_secret_cookie; theme=dark) ' +
      '(Set-Cookie: session=rotate_999; HttpOnly; Secure) ' +
      'Authorization: CustomVault raw_vault_secret_777 ' +
      'X-API-Key: key_live_secret_888 ' +
      'Upstream leaked storedPassValue!';
    const redacted = redactSecrets(raw, ['storedPassValue!']);

    expect(redacted).not.toContain('tok_abc987');
    expect(redacted).not.toContain('pw_xyz123');
    expect(redacted).not.toContain('super_secret_cookie');
    expect(redacted).not.toContain('rotate_999');
    expect(redacted).not.toContain('raw_vault_secret_777');
    expect(redacted).not.toContain('key_live_secret_888');
    expect(redacted).not.toContain('storedPassValue!');
    expect(redacted).toContain('Cookie: [REDACTED]');
    expect(redacted).toContain('Set-Cookie: [REDACTED]');
    expect(redacted).toContain('Authorization: [REDACTED]');
    expect(redacted).toContain('X-API-Key: [REDACTED]');
  });

  it('redacts multiple credentialed URLs per string while leaving uncredentialed URLs untouched', () => {
    const firstUrl = [
      'https://',
      'userOne',
      ':',
      'passOne',
      '@one.example.com/rss.xml',
    ].join('');
    const publicUrlWithAt =
      'https://public.example.com/@author/feed?contact=editor@public.example.com#reply@42';
    const usernameOnlyUrl = [
      'git+https://',
      'deployUser',
      '@two.example.com:8443/repo.git',
    ].join('');
    const upperSchemeUrl = [
      'HTTPS://',
      'upperUser',
      ':',
      'upperPass',
      '@three.example.com?format=atom',
    ].join('');
    const emptyUserinfoUrl = 'custom.v2-feed://@four.example.com/feed';
    const dashedPrefixUrl = [
      '--https://',
      'dashUser',
      ':',
      'dashPass',
      '@five.example.com',
    ].join('');
    const nonBoundaryToken = [
      '_https://',
      'notScheme',
      '@six.example.com',
    ].join('');

    const input = [
      `1=${firstUrl}`,
      `2=${publicUrlWithAt}`,
      `3=${usernameOnlyUrl}`,
      `4=${upperSchemeUrl}`,
      `5=${emptyUserinfoUrl}`,
      `6=${dashedPrefixUrl}`,
      `7=${nonBoundaryToken}`,
    ].join(' | ');

    const redacted = redactSecrets(input);
    expect(redacted).toBe(
      [
        '1=https://[REDACTED]@one.example.com/rss.xml',
        `2=${publicUrlWithAt}`,
        '3=git+https://[REDACTED]@two.example.com:8443/repo.git',
        '4=HTTPS://[REDACTED]@three.example.com?format=atom',
        `5=${emptyUserinfoUrl}`,
        '6=--https://[REDACTED]@five.example.com',
        `7=${nonBoundaryToken}`,
      ].join(' | '),
    );
  });

  it('redacts usernames and passwords containing @ or : across query, fragment, and nested URL boundaries', () => {
    const multiColonAtCreds = ['ops@sub.example', 'p@ss:w0rd:extra@part'].join(
      ':',
    );
    const nestedCreds = ['nestedUser', 'nested:pw@2'].join(':');
    const fragmentCreds = ['frag@user', 'frag:pw'].join(':');

    const input =
      `Redirected from https://${multiColonAtCreds}@edge.example.com:9443/feed/@team` +
      `?target=https://${nestedCreds}@dest.example.com/atom` +
      ` to custom.scheme+v1://${fragmentCreds}@archive.example.com#sec@9`;

    const redacted = redactSecrets(input);
    expect(redacted).toBe(
      'Redirected from https://[REDACTED]@edge.example.com:9443/feed/@team' +
        '?target=https://[REDACTED]@dest.example.com/atom' +
        ' to custom.scheme+v1://[REDACTED]@archive.example.com#sec@9',
    );
    expect(redacted).not.toContain('ops@sub.example');
    expect(redacted).not.toContain('p@ss:w0rd:extra');
    expect(redacted).not.toContain('nestedUser');
    expect(redacted).not.toContain('nested:pw');
    expect(redacted).not.toContain('frag@user');
    expect(redacted).not.toContain('frag:pw');
  });

  it('completes in linear time on long inputs with repeated scheme characters', () => {
    redactSecrets('https://warmup.example.com/feed.xml');

    const repeatedLetters = 'a'.repeat(120_000);
    const repeatedSchemeAlphabet = 'a0+.-'.repeat(30_000);
    const longPrefixWithUncredentialedUrl = `${'a'.repeat(80_000)}://feeds.example.com/rss.xml`;
    const trailingCredUrl = [
      'https://',
      'tailUser',
      ':',
      'tailSecret',
      '@feeds.example.com/rss.xml',
    ].join('');
    const repeatedUncredentialedUrls = `${'https://feeds.example.com/item '.repeat(4_000)}${trailingCredUrl}`;

    const startedNs = process.hrtime.bigint();
    const out1 = redactSecrets(repeatedLetters);
    const out2 = redactSecrets(repeatedSchemeAlphabet);
    const out3 = redactSecrets(longPrefixWithUncredentialedUrl);
    const out4 = redactSecrets(repeatedUncredentialedUrls);
    const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;

    expect(out1).toBe(repeatedLetters);
    expect(out2).toBe(repeatedSchemeAlphabet);
    expect(out3).toBe(longPrefixWithUncredentialedUrl);
    expect(out4.endsWith('https://[REDACTED]@feeds.example.com/rss.xml')).toBe(
      true,
    );
    expect(out4).not.toContain('tailUser');
    expect(out4).not.toContain('tailSecret');
    expect(elapsedMs).toBeLessThan(500);
  });

  it('bounds oversized inputs before redaction without leaking partial secrets near truncation boundaries', () => {
    const boundaryCredUrl = [
      'https://',
      'boundaryUser',
      ':',
      'boundaryPass99',
      '@vault.example.com/private.xml',
    ].join('');
    const boundaryApiKey = ['sk', 'live_boundary_key_987654321'].join('-');
    const storedSecret = 'storedCookie=super_secret_val; mode=private';

    const straddlingUrlInput = `${'x'.repeat(988)} ${boundaryCredUrl} ${'z'.repeat(20_000)}`;
    const redactedUrlSlice = redactBoundedSecrets(straddlingUrlInput, 1000);
    expect(redactedUrlSlice.length).toBeLessThanOrEqual(1000);
    expect(redactedUrlSlice).not.toContain('boundaryUser');
    expect(redactedUrlSlice).not.toContain('boundaryPass');

    const straddlingKeyInput = `${'x'.repeat(995)} ${boundaryApiKey} ${'z'.repeat(20_000)}`;
    const redactedKeySlice = redactBoundedSecrets(straddlingKeyInput, 1000);
    expect(redactedKeySlice.length).toBeLessThanOrEqual(1000);
    expect(redactedKeySlice).not.toContain('sk-');
    expect(redactedKeySlice).not.toContain('live_boundary');

    const straddlingExtraSecretInput = `${'x'.repeat(985)} ${storedSecret} ${'z'.repeat(20_000)}`;
    const redactedExtraSlice = redactBoundedSecrets(
      straddlingExtraSecretInput,
      1000,
      [storedSecret],
    );
    expect(redactedExtraSlice.length).toBeLessThanOrEqual(1000);
    expect(redactedExtraSlice).not.toContain('storedCookie');
    expect(redactedExtraSlice).not.toContain('super_secret_val');

    const hugePasswordUrl = [
      'https://',
      'hugeUser@org.test',
      ':',
      'p'.repeat(15_000),
      '@vault.example.com/rss',
    ].join('');
    const hugeAuthorityInput = `${'x'.repeat(980)} ${hugePasswordUrl}`;
    const redactedHugeAuthority = redactBoundedSecrets(
      hugeAuthorityInput,
      1000,
    );
    expect(redactedHugeAuthority.length).toBeLessThanOrEqual(1000);
    expect(redactedHugeAuthority).not.toContain('hugeUser');
    expect(redactedHugeAuthority).not.toContain('org.test');
    expect(redactedHugeAuthority).not.toContain('pppp');

    const shrinkingPrefix = `${['Bearer', 't'.repeat(120)].join(' ')} `.repeat(
      30,
    );
    const shrinkingInput = `${shrinkingPrefix}${boundaryCredUrl} ${'z'.repeat(5_000)}`;
    const redactedShrinking = redactBoundedSecrets(shrinkingInput, 1000);
    expect(redactedShrinking.length).toBeLessThanOrEqual(1000);
    expect(redactedShrinking).not.toContain('boundaryUser');
    expect(redactedShrinking).not.toContain('boundaryPass');

    const caughtResult = buildCaughtFetchErrorResult(
      new Error(
        `${'a'.repeat(MAX_DIAGNOSTIC_ERROR_LENGTH - 12)} ${boundaryCredUrl} ${'a'.repeat(50_000)}`,
      ),
    );
    expect(caughtResult.error?.length).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_ERROR_LENGTH,
    );
    expect(caughtResult.error).not.toContain('boundaryUser');
    expect(caughtResult.error).not.toContain('boundaryPass');

    const sanitizedDetails = sanitizeErrorDetails({
      upstreamError: `${'a'.repeat(MAX_DIAGNOSTIC_ERROR_LENGTH - 10)} ${boundaryCredUrl} ${'b'.repeat(50_000)}`,
    });
    expect(typeof sanitizedDetails.upstreamError).toBe('string');
    expect(
      (sanitizedDetails.upstreamError as string).length,
    ).toBeLessThanOrEqual(MAX_DIAGNOSTIC_ERROR_LENGTH);
    expect(sanitizedDetails.upstreamError).not.toContain('boundaryUser');
    expect(sanitizedDetails.upstreamError).not.toContain('boundaryPass');
  });
});
