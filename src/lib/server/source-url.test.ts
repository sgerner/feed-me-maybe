import { describe, expect, it } from 'vitest';
import { extractFeedUrlCredentials } from '#lib/server/feed-auth.ts';
import { validatePublicUrl } from '#lib/server/network.ts';
import {
  canonicalizeArticleUrl,
  normalizeExplicitFeedUriOrHandle,
  normalizeFeedInputUrl,
  normalizeFeedSourceUrl,
  normalizeSourceUrl,
  resolveCanonicalStoryUrl,
} from './source-url';

describe('source URL normalization', () => {
  it('preserves repeated functional parameters when collapsing syndicated links', () => {
    const url =
      'https://NEWS.Example:443/B///?z=9&src=x&a=b+b&utm_campaign=x&a=c&%72ef=1#thread';
    expect(canonicalizeArticleUrl(url)).toBe(
      'https://news.example/B?a=b+b&a=c&z=9',
    );
    expect(normalizeSourceUrl(url, true, true)).toBe(
      'https://news.example/B?a=b+b&a=c&ref=1&src=x&z=9#thread',
    );
    expect(canonicalizeArticleUrl('https://example.test/Topic/?#')).toBe(
      'https://example.test/Topic',
    );
  });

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

  it('unwraps feed:// and feed:http(s):// URIs and resolves @user@domain Mastodon handles without Basic Auth misinterpretation', () => {
    expect(normalizeFeedInputUrl('feed://example.com/rss.xml')).toBe(
      'https://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('feed:https://example.com/rss.xml')).toBe(
      'https://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('feed:http://example.com/rss.xml')).toBe(
      'http://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('feed://http://example.com/rss.xml')).toBe(
      'http://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('web+feed://example.com/rss.xml')).toBe(
      'https://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('web+feed:https://example.com/rss.xml')).toBe(
      'https://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('web+feed:http://example.com/rss.xml')).toBe(
      'http://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('web+feed://http://example.com/rss.xml')).toBe(
      'http://example.com/rss.xml',
    );
    expect(normalizeFeedInputUrl('WEB+FEED://example.com/rss.xml')).toBe(
      'https://example.com/rss.xml',
    );

    const handleNormalized = normalizeExplicitFeedUriOrHandle(
      '@Gargron@mastodon.social',
    );
    expect(handleNormalized).toBe('https://mastodon.social/@Gargron.rss');
    expect(extractFeedUrlCredentials(handleNormalized)).toEqual({
      cleanUrl: 'https://mastodon.social/@Gargron.rss',
      username: '',
      password: '',
      hadEmbeddedCredentials: false,
    });

    const basicInput = ['user', 'pass'].join(':');
    const basicNormalized = normalizeExplicitFeedUriOrHandle(
      `feed://${basicInput}@host.example/feed.xml`,
    );
    expect(extractFeedUrlCredentials(basicNormalized)).toEqual({
      cleanUrl: 'https://host.example/feed.xml',
      username: 'user',
      password: ['pass'][0],
      hadEmbeddedCredentials: true,
    });

    for (const unsafe of [
      'feed://127.0.0.1/rss.xml',
      'feed:http://localhost:8080/rss',
      'feed:javascript:alert(1)',
      'web+feed://127.0.0.1/rss.xml',
      'web+feed:http://localhost:8080/rss',
      'web+feed:javascript:alert(1)',
      'web+feed://',
      '@user@127.0.0.1',
      '@user@localhost',
    ]) {
      expect(() => validatePublicUrl(normalizeFeedInputUrl(unsafe))).toThrow();
    }
  });

  it('normalizes .bsky.social handles and valid public AT Protocol DIDs to bsky.app profile RSS URLs', () => {
    const validCases: Array<[string, string]> = [
      ['@alice.bsky.social', 'https://bsky.app/profile/alice.bsky.social/rss'],
      ['alice.bsky.social', 'https://bsky.app/profile/alice.bsky.social/rss'],
      [
        '  @Alice.Bsky.Social  ',
        'https://bsky.app/profile/alice.bsky.social/rss',
      ],
      [
        'sub.alice-1.bsky.social',
        'https://bsky.app/profile/sub.alice-1.bsky.social/rss',
      ],
      [
        'did:plc:z72i7hdynmk6r22z27h6tvur',
        'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss',
      ],
      [
        'did:web:alice.example.com',
        'https://bsky.app/profile/did:web:alice.example.com/rss',
      ],
      [
        'did:web:Alice.Example.COM',
        'https://bsky.app/profile/did:web:alice.example.com/rss',
      ],
    ];

    for (const [input, expected] of validCases) {
      const normalized = normalizeFeedInputUrl(input);
      expect(normalized).toBe(expected);
      expect(validatePublicUrl(normalized).href).toBe(expected);
      expect(extractFeedUrlCredentials(normalized)).toEqual({
        cleanUrl: expected,
        username: '',
        password: '',
        hadEmbeddedCredentials: false,
      });
    }
  });

  it('rejects malformed DIDs, private did:web hosts, path traversal, and query injection for Bluesky inputs', () => {
    for (const rejectedDid of [
      'did:plc:short',
      'did:plc:0189z72i7hdynmk6r22z27h6',
      'did:plc:Z72I7HDYNMK6R22Z27H6TVUR',
      'did:plc:z72i7hdynmk6r22z27h6tvur/extra',
      'did:plc:z72i7hdynmk6r22z27h6tvur?x=1',
      'did:plc:z72i7hdynmk6r22z27h6tvur#frag',
      'did:plc:../alice',
      'did:web:localhost',
      'did:web:sub.localhost',
      'did:web:printer.local',
      'did:web:service.internal',
      'did:web:example.test',
      'did:web:127.0.0.1',
      'did:web:192.168.1.10',
      'did:web:example.com:user:alice',
      'did:web:example.com/path',
      'did:web:example.com?q=1',
      'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK',
    ]) {
      expect(normalizeExplicitFeedUriOrHandle(rejectedDid)).toBe(rejectedDid);
      expect(() =>
        validatePublicUrl(normalizeFeedInputUrl(rejectedDid)),
      ).toThrow();
    }

    expect(normalizeExplicitFeedUriOrHandle('bsky.social')).toBe('bsky.social');
    expect(
      normalizeExplicitFeedUriOrHandle('@alice.bsky.social/../other'),
    ).toBe('@alice.bsky.social/../other');
    expect(normalizeExplicitFeedUriOrHandle('alice.bsky.social?foo=bar')).toBe(
      'alice.bsky.social?foo=bar',
    );
    expect(normalizeExplicitFeedUriOrHandle('alice.bsky.social#section')).toBe(
      'alice.bsky.social#section',
    );
  });

  it('canonicalizes article URLs by lowercasing scheme/host and stripping tracking params while preserving path and query case', () => {
    expect(
      canonicalizeArticleUrl(
        'HTTPS://Example.COM:443/Watch/?v=AbCdEf&utm_source=hn&ref=lobsters#top',
      ),
    ).toBe('https://example.com/Watch?v=AbCdEf');

    // Distinct case-sensitive paths must NOT collapse
    expect(canonicalizeArticleUrl('https://short.example/AbC123/')).toBe(
      'https://short.example/AbC123',
    );
    expect(canonicalizeArticleUrl('https://short.example/abc123/')).toBe(
      'https://short.example/abc123',
    );
    expect(canonicalizeArticleUrl('https://short.example/AbC123')).not.toBe(
      canonicalizeArticleUrl('https://short.example/abc123'),
    );

    // Distinct case-sensitive query values and keys must NOT collapse
    expect(
      canonicalizeArticleUrl('https://video.example/watch?v=XyZ987&src=rss'),
    ).toBe('https://video.example/watch?v=XyZ987');
    expect(
      canonicalizeArticleUrl('https://video.example/watch?v=xyz987&source=hn'),
    ).toBe('https://video.example/watch?v=xyz987');
    expect(
      canonicalizeArticleUrl('https://video.example/watch?v=XyZ987'),
    ).not.toBe(canonicalizeArticleUrl('https://video.example/watch?v=xyz987'));
    expect(canonicalizeArticleUrl('https://api.example/item?Id=42')).not.toBe(
      canonicalizeArticleUrl('https://api.example/item?id=42'),
    );

    // Hostname and scheme casing still normalize to match
    expect(
      canonicalizeArticleUrl('HTTPS://Blog.Example.COM/Posts/MixedCase/'),
    ).toBe(
      canonicalizeArticleUrl(
        'https://blog.example.com/Posts/MixedCase?utm_medium=feed',
      ),
    );

    // resolveCanonicalStoryUrl prefers external_url while preserving path/query case
    expect(
      resolveCanonicalStoryUrl({
        url: 'https://news.ycombinator.com/item?id=1001',
        external_url: 'https://video.example/watch?v=XyZ987&ref=hn',
      }),
    ).toBe('https://video.example/watch?v=XyZ987');
  });
});
