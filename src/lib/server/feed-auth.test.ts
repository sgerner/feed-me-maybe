import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildBasicAuthorizationHeader,
  buildFeedAuthCacheFingerprint,
  buildStoredFeedCrawlAuthFingerprint,
  extractFeedUrlCredentials,
  getHttpOrigin,
  isSameHttpOrigin,
  MAX_FEED_AUTH_PASSWORD_LENGTH,
  MAX_FEED_AUTH_USERNAME_LENGTH,
  MAX_FEED_COOKIE_HEADER_LENGTH,
  MAX_FEED_CUSTOM_HEADERS_BYTES,
  MAX_FEED_CUSTOM_HEADERS_COUNT,
  MAX_FEED_USER_AGENT_LENGTH,
  parseAndValidateFeedCustomHeaders,
  protectFeedCustomHeaders,
  protectFeedSecret,
  redactFeedSecrets,
  redactUrlCredentials,
  resolveDraftOrStoredFeedPublisherAuth,
  resolvePlainFeedOutboundHeaders,
  resolveStoredFeedOutboundHeaders,
  revealFeedCustomHeaders,
  revealFeedSecret,
  validateFeedAuthPassword,
  validateFeedAuthUsername,
  validateFeedCookieHeader,
  validateFeedUserAgent,
  validateNoConflictingAuthorization,
} from './feed-auth';
import { isSamePublisherOrigin } from './archive';

describe('feed-auth encryption, URL extraction, validation, and redaction', () => {
  it('keys preview and crawl credential fingerprints with APP_SECRET', () => {
    const previousSecret = process.env.APP_SECRET;
    const secretA = 'a'.repeat(32);
    const secretB = 'b'.repeat(32);
    try {
      process.env.APP_SECRET = secretA;
      const authorization = 'Bearer private-feed-token';
      const cookie = 'sid=private-session';
      const userAgent = 'FeedBot/1.0';
      const previewFingerprint = buildFeedAuthCacheFingerprint({
        authorization,
        cookie,
        userAgent,
      });
      expect(previewFingerprint).toBe(
        crypto
          .createHmac('sha256', secretA)
          .update(`${authorization}\u0000${cookie}\u0000${userAgent}`, 'utf8')
          .digest('hex'),
      );
      expect(previewFingerprint).not.toBe(
        crypto
          .createHash('sha256')
          .update(`${authorization}\u0000${cookie}\u0000${userAgent}`, 'utf8')
          .digest('hex'),
      );

      const crawlFingerprint = buildStoredFeedCrawlAuthFingerprint({
        url: 'https://member.example.com/rss.xml',
        auth_username: 'reader',
        auth_password: protectFeedSecret('private-password'),
        cookie_header: protectFeedSecret(cookie),
      });
      const crawlAuthorization = buildBasicAuthorizationHeader(
        'reader',
        'private-password',
      )!;
      expect(crawlFingerprint).toBe(
        crypto
          .createHmac('sha256', secretA)
          .update(`${crawlAuthorization}\u0000${cookie}`, 'utf8')
          .digest('hex'),
      );

      process.env.APP_SECRET = secretB;
      expect(
        buildFeedAuthCacheFingerprint({ authorization, cookie, userAgent }),
      ).not.toBe(previewFingerprint);
      expect(
        buildStoredFeedCrawlAuthFingerprint({
          url: 'https://member.example.com/rss.xml',
          auth_username: 'reader',
          auth_password: protectFeedSecret('private-password'),
          cookie_header: protectFeedSecret(cookie),
        }),
      ).not.toBe(crawlFingerprint);
    } finally {
      if (previousSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousSecret;
    }
  });

  it('encrypts non-empty secrets with v1 prefix and decrypts round-trip', () => {
    expect(protectFeedSecret('')).toBe('');
    expect(protectFeedSecret(null)).toBe('');
    expect(revealFeedSecret('')).toBe('');
    expect(revealFeedSecret(null)).toBe('');

    const stored = protectFeedSecret('s3cr3t:pa$$word');
    expect(stored.startsWith('v1:')).toBe(true);
    expect(stored).not.toContain('s3cr3t');
    expect(revealFeedSecret(stored)).toBe('s3cr3t:pa$$word');

    // Malformed v1 payload returns empty in lenient mode and throws in strictSecretRead mode
    expect(revealFeedSecret('v1:bad:ciphertext')).toBe('');
    expect(() =>
      resolveStoredFeedOutboundHeaders(
        { auth_username: 'alice', auth_password: 'v1:bad:ciphertext' },
        { strictSecretRead: true },
      ),
    ).toThrow(/unreadable/i);
  });

  it('extracts percent-encoded Basic Auth credentials and strips them from HTTP(S) URLs', () => {
    const encodedUserInfo = ['alice%40example.com', 'p%3Ass%2Fword%231'].join(
      ':',
    );
    const extracted = extractFeedUrlCredentials(
      `https://${encodedUserInfo}@feeds.example.com:8443/private/rss.xml?full=1`,
    );
    expect(extracted).toEqual({
      cleanUrl: 'https://feeds.example.com:8443/private/rss.xml?full=1',
      username: 'alice@example.com',
      password: 'p:ss/word#1',
      hadEmbeddedCredentials: true,
    });

    expect(
      extractFeedUrlCredentials('https://feeds.example.com/rss.xml'),
    ).toEqual({
      cleanUrl: 'https://feeds.example.com/rss.xml',
      username: '',
      password: '',
      hadEmbeddedCredentials: false,
    });

    const loopbackUserInfo = ['admin', 'placeholder-pw'].join(':');
    expect(
      redactUrlCredentials(`http://${loopbackUserInfo}@127.0.0.1/private.xml`),
    ).toBe('http://127.0.0.1/private.xml');
  });

  it('rejects CR/LF/null characters, colons in usernames, and values over length caps', () => {
    expect(validateFeedAuthUsername('reader_1')).toEqual({
      valid: true,
      value: 'reader_1',
    });
    expect(validateFeedAuthUsername('bad:user').valid).toBe(false);
    expect(validateFeedAuthUsername('bad\r\nuser').valid).toBe(false);
    expect(validateFeedAuthUsername('bad\0user').valid).toBe(false);
    expect(
      validateFeedAuthUsername('u'.repeat(MAX_FEED_AUTH_USERNAME_LENGTH)).valid,
    ).toBe(true);
    expect(
      validateFeedAuthUsername('u'.repeat(MAX_FEED_AUTH_USERNAME_LENGTH + 1))
        .valid,
    ).toBe(false);

    // Colons are valid inside Basic Auth passwords per RFC 7617
    expect(validateFeedAuthPassword('pa:ss:word')).toEqual({
      valid: true,
      value: 'pa:ss:word',
    });
    expect(validateFeedAuthPassword('bad\npass').valid).toBe(false);
    expect(
      validateFeedAuthPassword('p'.repeat(MAX_FEED_AUTH_PASSWORD_LENGTH)).valid,
    ).toBe(true);
    expect(
      validateFeedAuthPassword('p'.repeat(MAX_FEED_AUTH_PASSWORD_LENGTH + 1))
        .valid,
    ).toBe(false);

    expect(validateFeedCookieHeader('sid=abc; tier=pro')).toEqual({
      valid: true,
      value: 'sid=abc; tier=pro',
    });
    expect(validateFeedCookieHeader('sid=abc\r\nEvil: 1').valid).toBe(false);
    expect(
      validateFeedCookieHeader('c'.repeat(MAX_FEED_COOKIE_HEADER_LENGTH)).valid,
    ).toBe(true);
    expect(
      validateFeedCookieHeader('c'.repeat(MAX_FEED_COOKIE_HEADER_LENGTH + 1))
        .valid,
    ).toBe(false);

    expect(validateFeedUserAgent('FeedBot/2.0 (+https://example.com)')).toEqual(
      {
        valid: true,
        value: 'FeedBot/2.0 (+https://example.com)',
      },
    );
    expect(validateFeedUserAgent('Bot\r\nX-Injected: 1').valid).toBe(false);
    expect(
      validateFeedUserAgent('a'.repeat(MAX_FEED_USER_AGENT_LENGTH)).valid,
    ).toBe(true);
    expect(
      validateFeedUserAgent('a'.repeat(MAX_FEED_USER_AGENT_LENGTH + 1)).valid,
    ).toBe(false);
  });

  it('builds Basic Authorization headers and scopes publisher article credentials to matching feed origin', () => {
    const authHeader = buildBasicAuthorizationHeader('alice', 's3cr3t');
    expect(authHeader).toBe(
      `Basic ${Buffer.from('alice:s3cr3t', 'utf8').toString('base64')}`,
    );

    const feedRow = {
      url: 'https://members.example.com/feed.xml',
      auth_username: 'alice',
      auth_password: protectFeedSecret('s3cr3t'),
      cookie_header: protectFeedSecret('session=xyz'),
      user_agent: 'CustomReader/1.0',
    };

    const resolved = resolveStoredFeedOutboundHeaders(feedRow, {
      strictSecretRead: true,
    });
    expect(resolved).toEqual({
      authorization: authHeader,
      cookie: 'session=xyz',
      userAgent: 'CustomReader/1.0',
      hasSensitiveAuthHeaders: true,
    });

    // Same-origin article receives Authorization, Cookie, User-Agent, and feedOrigin
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        feedRow,
        'https://members.example.com/articles/42',
      ),
    ).toEqual({
      options: {
        authorization: authHeader,
        cookie: 'session=xyz',
        userAgent: 'CustomReader/1.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'session=xyz'],
    });

    // Cross-origin article never receives Authorization or Cookie, only User-Agent
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        feedRow,
        'https://external.attacker.example/articles/42',
      ),
    ).toEqual({
      options: {
        userAgent: 'CustomReader/1.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: false,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'session=xyz'],
    });

    // Cross-origin article on a feed with no custom User-Agent returns no request options
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        { ...feedRow, user_agent: '' },
        'https://external.attacker.example/articles/42',
      ),
    ).toEqual({
      hasSensitiveHeaders: false,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'session=xyz'],
    });
  });

  it('redacts secret columns into boolean status flags without leaking plaintext or ciphertext', () => {
    const encryptedPass = protectFeedSecret('top-secret-pass');
    const encryptedCookie = protectFeedSecret('session=top-secret-cookie');
    const redacted = redactFeedSecrets({
      id: 'feed-1',
      url: 'https://example.com/rss',
      auth_username: 'alice',
      auth_password: encryptedPass,
      cookie_header: encryptedCookie,
      user_agent: 'CustomUA/1.0',
    });

    expect(redacted).toEqual({
      id: 'feed-1',
      url: 'https://example.com/rss',
      auth_username: 'alice',
      has_auth_password: true,
      auth_password_unreadable: false,
      has_cookie_header: true,
      cookie_header_unreadable: false,
      has_custom_headers: false,
      custom_headers_unreadable: false,
      custom_header_names: [],
      user_agent: 'CustomUA/1.0',
    });
    expect('auth_password' in redacted).toBe(false);
    expect('cookie_header' in redacted).toBe(false);
    expect(JSON.stringify(redacted)).not.toContain('top-secret');
    expect(JSON.stringify(redacted)).not.toContain('v1:');
  });

  it('reports unreadable secret flags and blocks publisher options when APP_SECRET mismatches stored ciphertext', () => {
    const encryptedPass = protectFeedSecret('secret-basic-pass');
    const encryptedCookie = protectFeedSecret('session=secret-cookie');
    const previousSecret = process.env.APP_SECRET;
    try {
      process.env.APP_SECRET = 'mismatched-secret-key-at-least-32-chars!!';
      const redacted = redactFeedSecrets({
        id: 'feed-unreadable',
        url: 'https://member.example.com/rss.xml',
        auth_username: 'alice',
        auth_password: encryptedPass,
        cookie_header: encryptedCookie,
        user_agent: 'CustomUA/1.0',
      });
      expect(redacted).toEqual({
        id: 'feed-unreadable',
        url: 'https://member.example.com/rss.xml',
        auth_username: 'alice',
        has_auth_password: false,
        auth_password_unreadable: true,
        has_cookie_header: false,
        cookie_header_unreadable: true,
        has_custom_headers: false,
        custom_headers_unreadable: false,
        custom_header_names: [],
        user_agent: 'CustomUA/1.0',
      });
      expect(JSON.stringify(redacted)).not.toContain('secret-basic-pass');
      expect(JSON.stringify(redacted)).not.toContain('secret-cookie');
      expect(JSON.stringify(redacted)).not.toContain('v1:');

      const publisherAuth = resolveDraftOrStoredFeedPublisherAuth(
        {
          url: 'https://member.example.com/rss.xml',
          auth_username: 'alice',
          auth_password: encryptedPass,
          cookie_header: encryptedCookie,
          user_agent: 'CustomUA/1.0',
        },
        'https://member.example.com/posts/1',
      );
      expect(publisherAuth.options).toBeUndefined();
      expect(publisherAuth.hasSensitiveHeaders).toBe(true);
      expect(publisherAuth.hasStoredCredentials).toBe(true);
      expect(publisherAuth.unreadableError).toMatch(/unreadable/i);
      expect(publisherAuth.secrets).toEqual([]);
    } finally {
      if (previousSecret === undefined) {
        delete process.env.APP_SECRET;
      } else {
        process.env.APP_SECRET = previousSecret;
      }
    }
  });

  it('preserves exact validator field tags, error messages, and password whitespace handling', () => {
    expect(validateFeedAuthUsername(null)).toEqual({ valid: true, value: '' });
    expect(validateFeedAuthUsername('   ')).toEqual({ valid: true, value: '' });
    expect(validateFeedAuthUsername('  reader_1  ')).toEqual({
      valid: true,
      value: 'reader_1',
    });
    expect(validateFeedAuthUsername(42)).toEqual({
      valid: false,
      error: 'auth_username must be a string',
      field: 'auth_username',
    });
    expect(validateFeedAuthUsername('bad\nuser')).toEqual({
      valid: false,
      error: 'Username must not contain CR, LF, or null characters',
      field: 'auth_username',
    });
    expect(validateFeedAuthUsername('bad:user')).toEqual({
      valid: false,
      error: 'Basic Auth username must not contain a colon (:)',
      field: 'auth_username',
    });
    expect(
      validateFeedAuthUsername('u'.repeat(MAX_FEED_AUTH_USERNAME_LENGTH + 1)),
    ).toEqual({
      valid: false,
      error: `Username must be ${MAX_FEED_AUTH_USERNAME_LENGTH} characters or fewer`,
      field: 'auth_username',
    });

    // Passwords preserve surrounding whitespace rather than trimming
    expect(validateFeedAuthPassword('  spaced pass  ')).toEqual({
      valid: true,
      value: '  spaced pass  ',
    });
    expect(validateFeedAuthPassword(123)).toEqual({
      valid: false,
      error: 'auth_password must be a string',
      field: 'auth_password',
    });
    expect(validateFeedAuthPassword('bad\0pass')).toEqual({
      valid: false,
      error: 'Password must not contain CR, LF, or null characters',
      field: 'auth_password',
    });
    expect(
      validateFeedAuthPassword('p'.repeat(MAX_FEED_AUTH_PASSWORD_LENGTH + 1)),
    ).toEqual({
      valid: false,
      error: `Password must be ${MAX_FEED_AUTH_PASSWORD_LENGTH} characters or fewer`,
      field: 'auth_password',
    });

    expect(validateFeedCookieHeader('  sid=abc  ')).toEqual({
      valid: true,
      value: 'sid=abc',
    });
    expect(validateFeedCookieHeader({})).toEqual({
      valid: false,
      error: 'cookie_header must be a string',
      field: 'cookie_header',
    });
    expect(validateFeedCookieHeader('sid=1\r\n')).toEqual({
      valid: false,
      error: 'Cookie header must not contain CR, LF, or null characters',
      field: 'cookie_header',
    });
    expect(
      validateFeedCookieHeader('c'.repeat(MAX_FEED_COOKIE_HEADER_LENGTH + 1)),
    ).toEqual({
      valid: false,
      error: `Cookie header must be ${MAX_FEED_COOKIE_HEADER_LENGTH} characters or fewer`,
      field: 'cookie_header',
    });

    expect(validateFeedUserAgent('  FeedBot/1.0  ')).toEqual({
      valid: true,
      value: 'FeedBot/1.0',
    });
    expect(validateFeedUserAgent(false)).toEqual({
      valid: false,
      error: 'user_agent must be a string',
      field: 'user_agent',
    });
    expect(validateFeedUserAgent('Bot\nEvil')).toEqual({
      valid: false,
      error: 'User-Agent must not contain CR, LF, or null characters',
      field: 'user_agent',
    });
    expect(
      validateFeedUserAgent('a'.repeat(MAX_FEED_USER_AGENT_LENGTH + 1)),
    ).toEqual({
      valid: false,
      error: `User-Agent must be ${MAX_FEED_USER_AGENT_LENGTH} characters or fewer`,
      field: 'user_agent',
    });
  });

  it('normalizes HTTP(S) origins and shares isSameHttpOrigin with archive isSamePublisherOrigin', () => {
    expect(isSamePublisherOrigin).toBe(isSameHttpOrigin);

    expect(getHttpOrigin('  https://Members.Example.com:8443/rss.xml  ')).toBe(
      'https://members.example.com:8443',
    );
    expect(getHttpOrigin('http://example.com/feed')).toBe('http://example.com');
    expect(getHttpOrigin('ftp://example.com/feed')).toBeNull();
    expect(getHttpOrigin('javascript:alert(1)')).toBeNull();
    expect(getHttpOrigin('not-a-url')).toBeNull();
    expect(getHttpOrigin('')).toBeNull();
    expect(getHttpOrigin(null)).toBeNull();

    expect(
      isSamePublisherOrigin(
        'https://members.example.com/posts/1',
        '  https://members.example.com/rss.xml  ',
      ),
    ).toBe(true);
    expect(
      isSamePublisherOrigin(
        'https://members.example.com:8443/posts/1',
        'https://members.example.com/rss.xml',
      ),
    ).toBe(false);
    expect(
      isSamePublisherOrigin(
        'ftp://members.example.com/a',
        'ftp://members.example.com/b',
      ),
    ).toBe(false);
  });

  it('trims stored credentials and gates auth_redirect rows in resolveDraftOrStoredFeedPublisherAuth unless draft credentials authorize the origin', () => {
    const row = {
      url: '  https://members.example.com/feed.xml  ',
      auth_username: '  alice  ',
      auth_password: protectFeedSecret('s3cr3t'),
      cookie_header: protectFeedSecret('  sid=xyz  '),
      user_agent: '  CustomReader/2.0  ',
      poll_suspended_reason: 'auth_redirect',
    };

    // Active rows trim username, cookie, and user-agent for same-origin publisher requests
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        { ...row, poll_suspended_reason: null },
        'https://members.example.com/posts/1',
      ),
    ).toEqual({
      options: {
        authorization: buildBasicAuthorizationHeader('alice', 's3cr3t'),
        cookie: 'sid=xyz',
        userAgent: 'CustomReader/2.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'sid=xyz'],
    });

    // auth_redirect rows withhold stored Authorization and Cookie headers when no draft credentials are provided
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        row,
        'https://members.example.com/posts/1',
      ),
    ).toEqual({
      options: {
        userAgent: 'CustomReader/2.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'sid=xyz'],
    });

    // Explicit draft credentials authorize the origin even when the stored row was suspended for auth_redirect
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        row,
        'https://members.example.com/posts/1',
        { authPassword: 'fresh-password' },
      ),
    ).toEqual({
      options: {
        authorization: buildBasicAuthorizationHeader('alice', 'fresh-password'),
        cookie: 'sid=xyz',
        userAgent: 'CustomReader/2.0',
        feedOrigin: 'https://members.example.com',
      },
      hasSensitiveHeaders: true,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'sid=xyz', 'fresh-password'],
    });

    // Cross-origin draft feed URLs never reuse stored credentials from the previous origin
    expect(
      resolveDraftOrStoredFeedPublisherAuth(
        row,
        'https://other.example.com/posts/1',
        { feedUrl: 'https://other.example.com/feed.xml' },
      ),
    ).toEqual({
      options: {
        userAgent: 'CustomReader/2.0',
        feedOrigin: 'https://other.example.com',
      },
      hasSensitiveHeaders: false,
      hasStoredCredentials: true,
      secrets: ['s3cr3t', 'sid=xyz'],
    });
  });

  it('parses, validates, encrypts, redacts, and scopes custom HTTP headers', () => {
    const parsed = parseAndValidateFeedCustomHeaders(
      [
        '',
        '  X-API-Key : my-api-value  ',
        'Authorization: Bearer custom-token:with:colons',
        '   ',
        'X-Tenant-Id: tenant-42',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      valid: true,
      value: {
        'X-API-Key': 'my-api-value',
        Authorization: 'Bearer custom-token:with:colons',
        'X-Tenant-Id': 'tenant-42',
      },
    });

    // Rejects invalid lines, invalid RFC token names, control chars, duplicates, forbidden headers, and limits
    expect(parseAndValidateFeedCustomHeaders('MissingColon').valid).toBe(false);
    expect(parseAndValidateFeedCustomHeaders('Bad Name: value').valid).toBe(
      false,
    );
    expect(parseAndValidateFeedCustomHeaders('X-Empty:   ').valid).toBe(false);
    expect(parseAndValidateFeedCustomHeaders('X-Null: bad\0value').valid).toBe(
      false,
    );
    expect(
      parseAndValidateFeedCustomHeaders('X-Ctrl: bad\x07value').valid,
    ).toBe(false);
    expect(
      parseAndValidateFeedCustomHeaders('X-Key: a\nx-key: b'),
    ).toMatchObject({
      valid: false,
      field: 'custom_headers',
    });

    for (const forbidden of [
      'Host',
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
      'Keep-Alive',
      'Upgrade',
      'TE',
      'Trailer',
      'Proxy-Authorization',
      'Cookie',
      'User-Agent',
    ]) {
      const res = parseAndValidateFeedCustomHeaders(`${forbidden}: test-val`);
      expect(res.valid, `expected ${forbidden} to be rejected`).toBe(false);
      if (!res.valid) {
        expect(res.field).toBe('custom_headers');
      }
    }

    const tooManyLines = Array.from(
      { length: MAX_FEED_CUSTOM_HEADERS_COUNT + 1 },
      (_, idx) => `X-Header-${idx}: val-${idx}`,
    ).join('\n');
    expect(parseAndValidateFeedCustomHeaders(tooManyLines).valid).toBe(false);

    const tooLarge = `X-Big: ${'x'.repeat(MAX_FEED_CUSTOM_HEADERS_BYTES)}`;
    expect(parseAndValidateFeedCustomHeaders(tooLarge).valid).toBe(false);

    // Rejects Basic Auth + custom Authorization header combination
    expect(
      validateNoConflictingAuthorization({
        authUsername: 'alice',
        authPassword: 'secret',
        customHeaders: { authorization: 'Bearer test-val' },
      }),
    ).toMatchObject({
      valid: false,
      field: 'custom_headers',
    });
    expect(
      validateNoConflictingAuthorization({
        authUsername: 'alice',
        authPassword: 'secret',
        customHeaders: { 'X-API-Key': 'val' },
      }),
    ).toEqual({ valid: true, value: true });

    // Encrypts at rest in v1: envelope and reveals cleanly
    const encrypted = protectFeedCustomHeaders({
      'X-API-Key': 'secret-header-val',
      'X-Region': 'us-west',
    });
    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(encrypted).not.toContain('secret-header-val');
    expect(revealFeedCustomHeaders(encrypted)).toEqual({
      'X-API-Key': 'secret-header-val',
      'X-Region': 'us-west',
    });

    // Redaction exposes has_custom_headers + custom_header_names, never values or ciphertext
    const redacted = redactFeedSecrets({
      id: 'feed-custom',
      url: 'https://api.example.com/feed.xml',
      custom_headers: encrypted,
    });
    expect(redacted).toEqual({
      id: 'feed-custom',
      url: 'https://api.example.com/feed.xml',
      has_auth_password: false,
      auth_password_unreadable: false,
      has_cookie_header: false,
      cookie_header_unreadable: false,
      has_custom_headers: true,
      custom_headers_unreadable: false,
      custom_header_names: ['X-API-Key', 'X-Region'],
    });
    expect('custom_headers' in redacted).toBe(false);
    expect(JSON.stringify(redacted)).not.toContain('secret-header-val');
    expect(JSON.stringify(redacted)).not.toContain('v1:');

    // Outbound resolution marks hasSensitiveAuthHeaders = true and changes cache fingerprints
    const outbound = resolvePlainFeedOutboundHeaders({
      customHeaders: { 'X-API-Key': 'secret-header-val' },
    });
    expect(outbound.hasSensitiveAuthHeaders).toBe(true);
    expect(outbound.customHeaders).toEqual({
      'X-API-Key': 'secret-header-val',
    });
    const fpWithHeader = buildFeedAuthCacheFingerprint(outbound);
    const fpWithoutHeader = buildFeedAuthCacheFingerprint({});
    expect(fpWithHeader).not.toBe(fpWithoutHeader);

    const crawlFpWith = buildStoredFeedCrawlAuthFingerprint({
      custom_headers: encrypted,
    });
    const crawlFpWithout = buildStoredFeedCrawlAuthFingerprint({
      custom_headers: '',
    });
    expect(crawlFpWith).not.toBe(crawlFpWithout);

    // Same-origin publisher article receives customHeaders, cross-origin does not
    const sameOriginAuth = resolveDraftOrStoredFeedPublisherAuth(
      {
        url: 'https://api.example.com/feed.xml',
        custom_headers: encrypted,
      },
      'https://api.example.com/posts/1',
    );
    expect(sameOriginAuth.hasSensitiveHeaders).toBe(true);
    expect(sameOriginAuth.options?.customHeaders).toEqual({
      'X-API-Key': 'secret-header-val',
      'X-Region': 'us-west',
    });
    expect(sameOriginAuth.secrets).toContain('secret-header-val');

    const crossOriginAuth = resolveDraftOrStoredFeedPublisherAuth(
      {
        url: 'https://api.example.com/feed.xml',
        custom_headers: encrypted,
      },
      'https://other.example.com/posts/1',
    );
    expect(crossOriginAuth.hasSensitiveHeaders).toBe(false);
    expect(crossOriginAuth.options).toBeUndefined();
    expect(crossOriginAuth.hasStoredCredentials).toBe(true);
  });
});
