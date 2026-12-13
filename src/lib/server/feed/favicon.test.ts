import { DOMParser } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearFaviconRetryMetadata,
  discoverWebsiteIconUrl,
  extractFaviconRetryAtFromMetadata,
  extractHtmlIconUrl,
  writeFaviconRetryMetadata,
} from './favicon.ts';
import { fetchFeed, parseJsonFeed } from './fetcher.ts';

vi.mock('node:dns/promises', () => ({
  default: {
    lookup: vi
      .fn()
      .mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
  },
}));

describe('JSON Feed favicon fallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns feed.icon when present and takes precedence over feed.favicon', () => {
    const parsed = parseJsonFeed(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Both Icons',
        icon: 'https://example.com/icon-512.png',
        favicon: 'https://example.com/favicon-64.png',
        items: [],
      }),
    );
    expect(parsed.image.url).toBe('https://example.com/icon-512.png');
  });

  it('falls back to feed.favicon when feed.icon is omitted or empty', () => {
    const omitted = parseJsonFeed(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Favicon Only',
        favicon: 'https://example.com/favicon-64.png',
        items: [],
      }),
    );
    expect(omitted.image.url).toBe('https://example.com/favicon-64.png');

    const whitespaceIcon = parseJsonFeed(
      JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: 'Whitespace Icon',
        icon: '   ',
        favicon: 'https://example.com/favicon-64.png',
        items: [],
      }),
    );
    expect(whitespaceIcon.image.url).toBe('https://example.com/favicon-64.png');
  });

  it('returns resolved favicon in FetchResult.imageUrl when fetching a JSON Feed without icon', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'JSON Blog',
            home_page_url: 'https://example.com/',
            favicon: '/assets/favicon.png',
            items: [],
          }),
          { headers: { 'content-type': 'application/feed+json' } },
        ),
      ),
    );

    const result = await fetchFeed('https://example.com/feed.json');
    expect(result.success).toBe(true);
    expect(result.imageUrl).toBe('https://example.com/assets/favicon.png');
  });
});

describe('HTML icon link extraction and feed discovery integration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts rel="icon", rel="shortcut icon", and rel="apple-touch-icon" and resolves against <base href>', () => {
    const parseDoc = (html: string) =>
      new DOMParser().parseFromString(html, 'text/html') as unknown as Document;

    const baseDoc = parseDoc(`
      <html>
        <head>
          <base href="https://cdn.example.com/blog/">
          <link rel="icon" type="image/png" href="img/site-icon.png">
        </head>
      </html>
    `);
    expect(extractHtmlIconUrl(baseDoc, 'https://example.com/posts/')).toBe(
      'https://cdn.example.com/blog/img/site-icon.png',
    );

    const shortcutDoc = parseDoc(`
      <html><head><link rel="shortcut icon" href="/favicon.ico"></head></html>
    `);
    expect(extractHtmlIconUrl(shortcutDoc, 'https://example.com/')).toBe(
      'https://example.com/favicon.ico',
    );

    const appleDoc = parseDoc(`
      <html><head><link rel="apple-touch-icon" href="/apple-touch-icon.png"></head></html>
    `);
    expect(extractHtmlIconUrl(appleDoc, 'https://example.com/')).toBe(
      'https://example.com/apple-touch-icon.png',
    );
  });

  it('rejects private, localhost, credentialed, and non-HTTP icon URLs', () => {
    const doc = new DOMParser().parseFromString(
      `
      <html>
        <head>
          <link rel="icon" href="http://127.0.0.1/local.ico">
          <link rel="icon" href="http://localhost:8080/local.png">
          <link rel="icon" href="http://192.168.1.5/lan.png">
          <link rel="icon" href="data:image/png;base64,AAAA">
          <link rel="icon" href="javascript:alert(1)">
          <link rel="icon" href="https://user:pass@example.com/secret.png">
          <link rel="apple-touch-icon" href="https://example.com/public-touch.png">
        </head>
      </html>
      `,
      'text/html',
    ) as unknown as Document;

    expect(extractHtmlIconUrl(doc, 'https://example.com/')).toBe(
      'https://example.com/public-touch.png',
    );
  });

  it('attaches HTML-discovered icon URL to candidates lacking an embedded icon with zero extra requests', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          `<!doctype html>
          <html>
            <head>
              <base href="https://static.example.com/site/">
              <link rel="icon" type="image/png" href="icons/site.png">
              <link rel="alternate" type="application/rss+xml" href="https://example.com/no-icon.xml" title="No Icon Feed">
              <link rel="alternate" type="application/rss+xml" href="https://example.com/has-icon.xml" title="Embedded Icon Feed">
            </head>
          </html>`,
          { headers: { 'content-type': 'text/html' } },
        ),
      )
      .mockImplementation(async (input: unknown) => {
        const reqUrl = String(input);
        if (reqUrl === 'https://example.com/no-icon.xml') {
          return new Response(
            '<rss version="2.0"><channel><title>No Icon</title></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        if (reqUrl === 'https://example.com/has-icon.xml') {
          return new Response(
            '<rss version="2.0"><channel><title>Has Icon</title><image><url>https://example.com/embedded.png</url></image></channel></rss>',
            { headers: { 'content-type': 'application/rss+xml' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      });
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchFeed('https://example.com/', { discover: true });
    expect(result.success).toBe(true);
    expect(result.imageUrl).toBe(
      'https://static.example.com/site/icons/site.png',
    );
    expect(result.discoveredFeeds).toHaveLength(2);
    expect(result.discoveredFeeds?.[0]?.fetchResult.imageUrl).toBe(
      'https://static.example.com/site/icons/site.png',
    );
    // Embedded feed icon always takes precedence over website HTML favicon
    expect(result.discoveredFeeds?.[1]?.fetchResult.imageUrl).toBe(
      'https://example.com/embedded.png',
    );
    // 1 HTML fetch + 2 feed fetches = 3 total (0 extra icon requests)
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('discoverWebsiteIconUrl bounded homepage fallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts icon from homepage HTML without probing /favicon.ico', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          '<!doctype html><html><head><link rel="apple-touch-icon" href="/touch.png"></head></html>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const iconUrl = await discoverWebsiteIconUrl({
      siteUrl: 'https://example.com/blog',
      feedUrl: 'https://feeds.example.org/rss.xml',
    });

    expect(iconUrl).toBe('https://example.com/touch.png');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://example.com/blog',
    );
  });

  it('probes <origin>/favicon.ico when homepage HTML declares no icon link', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          '<!doctype html><html><head></head><body>Hi</body></html>',
          {
            headers: { 'content-type': 'text/html' },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0, 0, 1, 0]), {
          status: 200,
          headers: {
            'content-type': 'image/x-icon',
            'content-length': '4',
          },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const iconUrl = await discoverWebsiteIconUrl({
      feedUrl: 'https://example.com/feeds/main.xml',
    });

    expect(iconUrl).toBe('https://example.com/favicon.ico');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.com/');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://example.com/favicon.ico',
    );
  });

  it('rejects non-image and empty /favicon.ico responses', async () => {
    const soft404Mock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('<html><head></head></html>', {
          headers: { 'content-type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<html>Not Found</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      );
    vi.stubGlobal('fetch', soft404Mock);

    expect(
      await discoverWebsiteIconUrl({ siteUrl: 'https://example.com/' }),
    ).toBeUndefined();

    const emptyBodyMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('<html><head></head></html>', {
          headers: { 'content-type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('', {
          status: 200,
          headers: { 'content-type': 'image/x-icon', 'content-length': '0' },
        }),
      );
    vi.stubGlobal('fetch', emptyBodyMock);

    expect(
      await discoverWebsiteIconUrl({ siteUrl: 'https://example.com/' }),
    ).toBeUndefined();
  });

  it('fails open on network errors, timeouts, and SSRF targets', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    );

    expect(
      await discoverWebsiteIconUrl({ siteUrl: 'https://example.com/' }),
    ).toBeUndefined();

    // Private / loopback URLs are rejected before any fetch
    const privateFetchMock = vi.fn();
    vi.stubGlobal('fetch', privateFetchMock);
    expect(
      await discoverWebsiteIconUrl({
        siteUrl: 'http://127.0.0.1:8080/',
        feedUrl: 'http://10.0.0.1/feed.xml',
      }),
    ).toBeUndefined();
    expect(privateFetchMock).not.toHaveBeenCalled();
  });
});

describe('source_metadata favicon retry cooldown helpers', () => {
  it('writes, reads, and clears faviconRetryAt while preserving existing metadata keys', () => {
    const initial = JSON.stringify({
      originalUrl: 'https://reddit.com/r/rust',
      pendingRedirectUrl: 'https://new.example.com/feed.xml',
    });

    expect(extractFaviconRetryAtFromMetadata(initial)).toBeNull();

    const withCooldown = writeFaviconRetryMetadata(initial, 1_700_000_000_000);
    expect(extractFaviconRetryAtFromMetadata(withCooldown)).toBe(
      1_700_000_000_000,
    );
    expect(JSON.parse(withCooldown)).toEqual({
      originalUrl: 'https://reddit.com/r/rust',
      pendingRedirectUrl: 'https://new.example.com/feed.xml',
      faviconRetryAt: 1_700_000_000_000,
    });

    const cleared = clearFaviconRetryMetadata(withCooldown);
    expect(extractFaviconRetryAtFromMetadata(cleared)).toBeNull();
    expect(JSON.parse(cleared)).toEqual({
      originalUrl: 'https://reddit.com/r/rust',
      pendingRedirectUrl: 'https://new.example.com/feed.xml',
    });
  });
});
