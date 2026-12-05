import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildBasicAuthorizationHeader,
  buildFeedAuthCacheFingerprint,
  buildPublisherArticleRequestOptions,
  buildStoredFeedCrawlAuthFingerprint,
  extractFeedUrlCredentials,
  MAX_FEED_AUTH_PASSWORD_LENGTH,
  MAX_FEED_AUTH_USERNAME_LENGTH,
  MAX_FEED_COOKIE_HEADER_LENGTH,
  MAX_FEED_USER_AGENT_LENGTH,
  protectFeedSecret,
  redactFeedSecrets,
  redactUrlCredentials,
  resolveStoredFeedOutboundHeaders,
  revealFeedSecret,
  validateFeedAuthPassword,
  validateFeedAuthUsername,
  validateFeedCookieHeader,
  validateFeedUserAgent,
} from './feed-auth';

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
      buildPublisherArticleRequestOptions(
        feedRow,
        'https://members.example.com/articles/42',
      ),
    ).toEqual({
      authorization: authHeader,
      cookie: 'session=xyz',
      userAgent: 'CustomReader/1.0',
      feedOrigin: 'https://members.example.com',
    });

    // Cross-origin article never receives Authorization or Cookie, only User-Agent
    expect(
      buildPublisherArticleRequestOptions(
        feedRow,
        'https://external.attacker.example/articles/42',
      ),
    ).toEqual({
      userAgent: 'CustomReader/1.0',
      feedOrigin: 'https://members.example.com',
    });

    // Cross-origin article on a feed with no custom User-Agent returns undefined
    expect(
      buildPublisherArticleRequestOptions(
        { ...feedRow, user_agent: '' },
        'https://external.attacker.example/articles/42',
      ),
    ).toBeUndefined();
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
        user_agent: 'CustomUA/1.0',
      });
      expect(JSON.stringify(redacted)).not.toContain('secret-basic-pass');
      expect(JSON.stringify(redacted)).not.toContain('secret-cookie');
      expect(JSON.stringify(redacted)).not.toContain('v1:');

      expect(() =>
        buildPublisherArticleRequestOptions(
          {
            url: 'https://member.example.com/rss.xml',
            auth_username: 'alice',
            auth_password: encryptedPass,
            cookie_header: encryptedCookie,
            user_agent: 'CustomUA/1.0',
          },
          'https://member.example.com/posts/1',
        ),
      ).toThrow(/unreadable/i);
    } finally {
      if (previousSecret === undefined) {
        delete process.env.APP_SECRET;
      } else {
        process.env.APP_SECRET = previousSecret;
      }
    }
  });
});
