import { describe, expect, it } from 'vitest';
import { validatePublicUrl } from '#lib/server/network.ts';
import {
  normalizeFeedInputUrl,
  normalizeFeedSourceUrl,
  normalizeSourceUrl,
} from './source-url';

describe('source URL normalization', () => {
  it('prepends https:// to bare domains and host:port inputs', () => {
    expect(normalizeFeedInputUrl('example.com')).toBe('https://example.com');
    expect(normalizeFeedInputUrl('  blog.example.com/feed.xml  ')).toBe(
      'https://blog.example.com/feed.xml',
    );
    expect(normalizeFeedInputUrl('example.com:8080/rss.xml')).toBe(
      'https://example.com:8080/rss.xml',
    );
    expect(normalizeFeedInputUrl('reddit.com/r/sveltejs')).toBe(
      'https://reddit.com/r/sveltejs',
    );
  });

  it('expands r/ and u/ shorthands to https://www.reddit.com/', () => {
    expect(normalizeFeedInputUrl('r/sveltejs')).toBe(
      'https://www.reddit.com/r/sveltejs',
    );
    expect(normalizeFeedInputUrl('/r/rust/top?t=week')).toBe(
      'https://www.reddit.com/r/rust/top?t=week',
    );
    expect(normalizeFeedInputUrl('u/sgerner')).toBe(
      'https://www.reddit.com/u/sgerner',
    );
    expect(normalizeFeedInputUrl('/u/sgerner/submitted')).toBe(
      'https://www.reddit.com/u/sgerner/submitted',
    );
  });

  it('preserves explicit http/https schemes and does not rewrite non-http schemes or relative paths', () => {
    expect(normalizeFeedInputUrl('http://example.com/rss')).toBe(
      'http://example.com/rss',
    );
    expect(normalizeFeedInputUrl('HTTPS://EXAMPLE.COM/feed.xml')).toBe(
      'HTTPS://EXAMPLE.COM/feed.xml',
    );
    expect(normalizeFeedInputUrl('ftp://example.com/feed.xml')).toBe(
      'ftp://example.com/feed.xml',
    );
    expect(normalizeFeedInputUrl('javascript:alert(1)')).toBe(
      'javascript:alert(1)',
    );
    expect(normalizeFeedInputUrl('data:text/xml,<rss/>')).toBe(
      'data:text/xml,<rss/>',
    );
    expect(normalizeFeedInputUrl('mailto:news@example.com')).toBe(
      'mailto:news@example.com',
    );
    expect(normalizeFeedInputUrl('/feed.xml')).toBe('/feed.xml');
    expect(normalizeFeedInputUrl('//example.com/feed.xml')).toBe(
      '//example.com/feed.xml',
    );
    expect(normalizeFeedInputUrl('   ')).toBe('');
  });

  it('keeps validatePublicUrl rejecting unsupported schemes, localhost, and private IPs after input normalization', () => {
    expect(
      normalizeFeedSourceUrl(
        validatePublicUrl(normalizeFeedInputUrl('EXAMPLE.COM:443/rss#frag'))
          .href,
      ),
    ).toBe('https://example.com/rss');

    for (const rejected of [
      'ftp://example.com/feed.xml',
      'javascript:alert(1)',
      'mailto:user@example.com',
      'localhost',
      'localhost:3000/feed.xml',
      '127.0.0.1/feed.xml',
      '192.168.1.10:8080/rss',
      '[::1]/rss',
      '/relative/path.xml',
    ]) {
      expect(() =>
        validatePublicUrl(normalizeFeedInputUrl(rejected)),
      ).toThrow();
    }
  });

  it('strips tracking parameters and sorts query params in normalizeSourceUrl', () => {
    expect(
      normalizeSourceUrl(
        'https://Example.com:443/posts/hello/?utm_source=rss&b=2&a=1#section',
        true,
      ),
    ).toBe('https://example.com/posts/hello?a=1&b=2');
  });
});
