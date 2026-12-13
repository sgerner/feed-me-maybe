import dns from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inferStreamLabelFromFeedUrl,
  tryDiscoverPlatformSource,
} from './platforms';

const SAMPLE_BSKY_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>@bsky.app - Bluesky</title>
    <link>https://bsky.app/profile/bsky.app</link>
    <description>Official Bluesky account</description>
    <item>
      <title>Bluesky 1.60</title>
      <link>https://bsky.app/profile/bsky.app/post/3kh5rjl6bgu2i</link>
      <guid>at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.post/3kh5rjl6bgu2i</guid>
      <pubDate>Tue, 12 Dec 2023 18:00:00 GMT</pubDate>
      <description>Native RSS feeds for public profiles.</description>
    </item>
  </channel>
</rss>`;

describe('Bluesky platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers Profile stream label for bsky.app profile RSS URLs and ignores non-RSS or Mastodon-style bsky.app URLs', () => {
    expect(
      inferStreamLabelFromFeedUrl('https://bsky.app/profile/bsky.app/rss'),
    ).toBe('Profile');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://www.bsky.app/profile/alice.bsky.social/rss',
      ),
    ).toBe('Profile');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss',
      ),
    ).toBe('Profile');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://bsky.app/profile/did:web:alice.example.com/rss',
      ),
    ).toBe('Profile');

    expect(
      inferStreamLabelFromFeedUrl('https://bsky.app/profile/bsky.app'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl(
        'https://bsky.app/profile/bsky.app/post/3kh5rjl6bgu2i',
      ),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://bsky.app/@alice.rss'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://bsky.app/profile/localhost/rss'),
    ).toBeUndefined();
  });

  it('synthesizes and probes profile RSS feeds from bsky.app profile and post URLs without HTML scraping', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        requestedUrls.push(target);
        if (
          target === 'https://bsky.app/profile/bsky.app/rss' ||
          target ===
            'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss'
        ) {
          return Promise.resolve(
            new Response(SAMPLE_BSKY_RSS, {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }),
    );

    const profileResult = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/bsky.app',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(profileResult.handled).toBe(true);
    if (profileResult.handled) {
      expect(profileResult.ok).toBe(true);
      if (profileResult.ok) {
        expect(profileResult.discoveredFeeds).toHaveLength(1);
        expect(profileResult.discoveredFeeds[0]?.url).toBe(
          'https://bsky.app/profile/bsky.app/rss',
        );
        expect(profileResult.discoveredFeeds[0]?.streamLabel).toBe('Profile');
      }
    }

    const postResult = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/bsky.app/post/3kh5rjl6bgu2i',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(postResult.handled).toBe(true);
    if (postResult.handled && postResult.ok) {
      expect(postResult.discoveredFeeds[0]?.url).toBe(
        'https://bsky.app/profile/bsky.app/rss',
      );
      expect(postResult.discoveredFeeds[0]?.streamLabel).toBe('Profile');
    }

    const didSubpageResult = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/follows',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(didSubpageResult.handled).toBe(true);
    if (didSubpageResult.handled && didSubpageResult.ok) {
      expect(didSubpageResult.discoveredFeeds[0]?.url).toBe(
        'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss',
      );
      expect(didSubpageResult.discoveredFeeds[0]?.streamLabel).toBe('Profile');
    }

    // Never fetched the HTML profile or post pages directly
    expect(requestedUrls).toEqual([
      'https://bsky.app/profile/bsky.app/rss',
      'https://bsky.app/profile/bsky.app/rss',
      'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss',
    ]);
  });

  it('skips synthesis for direct /profile/<actor>/rss URLs and falls back cleanly when probing fails', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    // Direct /rss URL skips synthesis with zero probe requests
    const directRss = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/alice.bsky.social/rss',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(directRss).toEqual({ handled: false });
    expect(fetchMock).not.toHaveBeenCalled();

    // Non-Mastodon guard prevents bsky.app/@alice from probing /@alice.rss
    const atPath = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/@alice',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(atPath).toEqual({ handled: false });
    expect(fetchMock).not.toHaveBeenCalled();

    // Invalid/private actors are skipped without probing
    const invalidActor = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/did:web:localhost',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(invalidActor).toEqual({ handled: false });
    expect(fetchMock).not.toHaveBeenCalled();

    // Failed probe falls back cleanly to standard discovery
    const failedProbe = await tryDiscoverPlatformSource({
      url: 'https://bsky.app/profile/missing.bsky.social',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(failedProbe).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
