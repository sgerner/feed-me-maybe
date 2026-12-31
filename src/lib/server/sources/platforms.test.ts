import dns from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  inferStreamLabelFromFeedUrl,
  searchApplePodcasts,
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

function makeRssFeed(title: string, link: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${title}</title>
    <link>${link}</link>
    <description>${title} feed</description>
    <item>
      <title>Latest update</title>
      <link>${link}/item-1</link>
      <guid>${link}/item-1</guid>
      <pubDate>Tue, 12 Dec 2023 18:00:00 GMT</pubDate>
      <description>Sample item</description>
    </item>
  </channel>
</rss>`;
}

function makeAtomFeed(title: string, link: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${title}</title>
  <id>${link}</id>
  <updated>2025-01-01T00:00:00Z</updated>
  <link href="${link}" rel="alternate"/>
  <entry>
    <title>Release 1.0.0</title>
    <id>${link}/1</id>
    <updated>2025-01-01T00:00:00Z</updated>
    <link href="${link}/1"/>
    <summary>Initial release</summary>
  </entry>
</feed>`;
}

function getRequestTarget(input: string | URL | Request): string {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

describe('Medium platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers stream labels for direct Medium feed URLs and ignores non-feed URLs', () => {
    expect(inferStreamLabelFromFeedUrl('https://medium.com/feed/@alice')).toBe(
      'Profile',
    );
    expect(
      inferStreamLabelFromFeedUrl('https://www.medium.com/feed/@alice/'),
    ).toBe('Profile');
    expect(inferStreamLabelFromFeedUrl('https://alice.medium.com/feed')).toBe(
      'Profile',
    );
    expect(
      inferStreamLabelFromFeedUrl('https://medium.com/feed/tag/rust'),
    ).toBe('Tag');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://medium.com/feed/towards-data-science',
      ),
    ).toBe('Publication');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://medium.com/feed/towards-data-science/tagged/python',
      ),
    ).toBe('Publication tag');

    expect(
      inferStreamLabelFromFeedUrl('https://medium.com/@alice'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://alice.medium.com/my-story-123'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://medium.com/feed'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://medium.com/feed/explore'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://medium.com/@alice.rss'),
    ).toBeUndefined();
  });

  it('synthesizes and probes Medium profile, subdomain, publication, tagged publication, and topic URLs without fetching HTML', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    const expectedFeeds = new Set([
      'https://medium.com/feed/@alice',
      'https://alice.medium.com/feed',
      'https://medium.com/feed/tag/rust',
      'https://medium.com/feed/tag/typescript',
      'https://medium.com/feed/towards-data-science',
      'https://medium.com/feed/towards-data-science/tagged/python',
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        if (expectedFeeds.has(target)) {
          return Promise.resolve(
            new Response(makeRssFeed('Medium Feed', target), {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }),
    );

    const cases = [
      {
        inputUrl: 'https://medium.com/@alice',
        expectedUrl: 'https://medium.com/feed/@alice',
        expectedLabel: 'Profile',
      },
      {
        inputUrl: 'https://www.medium.com/@alice/some-article-1234',
        expectedUrl: 'https://medium.com/feed/@alice',
        expectedLabel: 'Profile',
      },
      {
        inputUrl: 'https://alice.medium.com',
        expectedUrl: 'https://alice.medium.com/feed',
        expectedLabel: 'Profile',
      },
      {
        inputUrl: 'https://alice.medium.com/deep-dive-article-5678',
        expectedUrl: 'https://alice.medium.com/feed',
        expectedLabel: 'Profile',
      },
      {
        inputUrl: 'https://medium.com/tag/rust',
        expectedUrl: 'https://medium.com/feed/tag/rust',
        expectedLabel: 'Tag',
      },
      {
        inputUrl: 'https://medium.com/topic/typescript',
        expectedUrl: 'https://medium.com/feed/tag/typescript',
        expectedLabel: 'Tag',
      },
      {
        inputUrl: 'https://medium.com/towards-data-science',
        expectedUrl: 'https://medium.com/feed/towards-data-science',
        expectedLabel: 'Publication',
      },
      {
        inputUrl: 'https://medium.com/towards-data-science/tagged/python',
        expectedUrl:
          'https://medium.com/feed/towards-data-science/tagged/python',
        expectedLabel: 'Publication tag',
      },
    ];

    for (const testCase of cases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(result.handled).toBe(true);
      if (result.handled && result.ok) {
        expect(result.discoveredFeeds).toHaveLength(1);
        expect(result.discoveredFeeds[0]?.url).toBe(testCase.expectedUrl);
        expect(result.discoveredFeeds[0]?.streamLabel).toBe(
          testCase.expectedLabel,
        );
      }
    }

    expect(requestedUrls).toEqual([
      'https://medium.com/feed/@alice',
      'https://medium.com/feed/@alice',
      'https://alice.medium.com/feed',
      'https://alice.medium.com/feed',
      'https://medium.com/feed/tag/rust',
      'https://medium.com/feed/tag/typescript',
      'https://medium.com/feed/towards-data-science',
      'https://medium.com/feed/towards-data-science/tagged/python',
    ]);
  });

  it('skips direct Medium feed URLs and reserved routes, falls back on failed probes, and propagates proxy state', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target = getRequestTarget(input);
      if (target.startsWith('https://proxy.example.com/')) {
        return Promise.resolve(
          new Response(
            makeRssFeed('Proxied Medium', 'https://medium.com/feed/@proxied'),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          ),
        );
      }
      return Promise.resolve(new Response('Forbidden', { status: 403 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const skippedUrls = [
      'https://medium.com/feed/@alice',
      'https://alice.medium.com/feed',
      'https://medium.com/custom.rss',
      'https://medium.com/explore',
      'https://medium.com/login',
      'https://medium.com/new-story',
      'https://medium.com/m/signin',
      'https://medium.com/p/abc123',
      'https://medium.com/',
    ];

    for (const skippedUrl of skippedUrls) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const failedProbe = await tryDiscoverPlatformSource({
      url: 'https://medium.com/@missing',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(failedProbe).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const proxiedResult = await tryDiscoverPlatformSource({
      url: 'https://medium.com/@proxied',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: true,
      effectiveProxyBaseUrl: 'https://proxy.example.com/proxy',
    });
    expect(proxiedResult.handled).toBe(true);
    if (proxiedResult.handled && proxiedResult.ok) {
      expect(proxiedResult.useProxy).toBe(true);
      expect(proxiedResult.autoEnabledProxy).toBe(true);
      expect(proxiedResult.discoveredFeeds[0]?.url).toBe(
        'https://medium.com/feed/@proxied',
      );
    }
  });
});

describe('GitLab platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers stream labels for direct GitLab feed URLs and ignores non-feed URLs', () => {
    expect(inferStreamLabelFromFeedUrl('https://gitlab.com/alice.atom')).toBe(
      'User activity',
    );
    expect(
      inferStreamLabelFromFeedUrl('https://www.gitlab.com/alice.atom'),
    ).toBe('User activity');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://gitlab.com/org/team/app/-/releases.atom',
      ),
    ).toBe('Releases');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://gitlab.com/org/team/app/-/commits/main?format=atom',
      ),
    ).toBe('Commits');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://gitlab.com/org/team/app/-/commits/feature/foo?format=atom',
      ),
    ).toBe('Commits');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://gitlab.com/org/team/app/-/tags?format=atom',
      ),
    ).toBe('Tags');

    expect(
      inferStreamLabelFromFeedUrl('https://gitlab.com/org/app/-/tags.atom'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://gitlab.com/org/app/-/tags'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://gitlab.com/org/app/-/commits/main'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://gitlab.com/explore.atom'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://gitlab.com/@alice.rss'),
    ).toBeUndefined();
  });

  it('synthesizes nested-group GitLab project streams ordered by subroute and user activity feeds without using /-/tags.atom', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        return Promise.resolve(
          new Response(makeAtomFeed('GitLab Feed', target), {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        );
      }),
    );

    const defaultProject = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/team/app.git',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(defaultProject.handled).toBe(true);
    if (defaultProject.handled && defaultProject.ok) {
      expect(
        defaultProject.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
      ).toEqual([
        ['Releases', 'https://gitlab.com/org/team/app/-/releases.atom'],
        [
          'Commits',
          'https://gitlab.com/org/team/app/-/commits/HEAD?format=atom',
        ],
        ['Tags', 'https://gitlab.com/org/team/app/-/tags?format=atom'],
      ]);
    }

    const commitsSubroute = await tryDiscoverPlatformSource({
      url: 'https://www.gitlab.com/org/team/app/-/commits/main',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(commitsSubroute.handled).toBe(true);
    if (commitsSubroute.handled && commitsSubroute.ok) {
      expect(
        commitsSubroute.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
      ).toEqual([
        [
          'Commits',
          'https://gitlab.com/org/team/app/-/commits/main?format=atom',
        ],
        ['Releases', 'https://gitlab.com/org/team/app/-/releases.atom'],
        ['Tags', 'https://gitlab.com/org/team/app/-/tags?format=atom'],
      ]);
    }

    const tagsSubroute = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/team/app/-/tags',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(tagsSubroute.handled).toBe(true);
    if (tagsSubroute.handled && tagsSubroute.ok) {
      expect(
        tagsSubroute.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
      ).toEqual([
        ['Tags', 'https://gitlab.com/org/team/app/-/tags?format=atom'],
        ['Releases', 'https://gitlab.com/org/team/app/-/releases.atom'],
        [
          'Commits',
          'https://gitlab.com/org/team/app/-/commits/HEAD?format=atom',
        ],
      ]);
    }

    const userProfile = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/alice',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(userProfile.handled).toBe(true);
    if (userProfile.handled && userProfile.ok) {
      expect(userProfile.discoveredFeeds).toHaveLength(1);
      expect(userProfile.discoveredFeeds[0]?.url).toBe(
        'https://gitlab.com/alice.atom',
      );
      expect(userProfile.discoveredFeeds[0]?.streamLabel).toBe('User activity');
    }

    expect(requestedUrls.some((url) => url.includes('/-/tags.atom'))).toBe(
      false,
    );
  });

  it('skips direct GitLab feed URLs, reserved routes, and non-feed subroutes, and falls back when probes fail', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const skippedUrls = [
      'https://gitlab.com/alice.atom',
      'https://gitlab.com/org/app/-/releases.atom',
      'https://gitlab.com/org/app/-/tags?format=atom',
      'https://gitlab.com/org/app/-/commits/main?format=atom',
      'https://gitlab.com/explore',
      'https://gitlab.com/help',
      'https://gitlab.com/users/sign_in',
      'https://gitlab.com/dashboard',
      'https://gitlab.com/admin',
      'https://gitlab.com/projects',
      'https://gitlab.com/groups',
      'https://gitlab.com/search',
      'https://gitlab.com/snippets',
      'https://gitlab.com/api/v4/projects',
      'https://gitlab.com/oauth/authorize',
      'https://gitlab.com/org/app/-/issues',
      'https://gitlab.com/@alice',
    ];

    for (const skippedUrl of skippedUrls) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const failedProbe = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/missing-project',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(failedProbe).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('decodes GitLab branch segments once for Unicode /-/commits/, Unicode /-/tree/, and slash-separated branches, and handles malformed escapes without throwing', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target = getRequestTarget(input);
      requestedUrls.push(target);
      return Promise.resolve(
        new Response(makeAtomFeed('GitLab Feed', target), {
          status: 200,
          headers: { 'content-type': 'application/atom+xml' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const unicodeCommits = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/app/-/commits/café',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(unicodeCommits.handled).toBe(true);
    if (unicodeCommits.handled && unicodeCommits.ok) {
      expect(
        unicodeCommits.discoveredFeeds.map((f) => [
          f.streamLabel,
          f.url,
          f.linkTitle,
        ]),
      ).toEqual([
        [
          'Commits',
          'https://gitlab.com/org/app/-/commits/caf%C3%A9?format=atom',
          'org/app (café) — Commits',
        ],
        [
          'Releases',
          'https://gitlab.com/org/app/-/releases.atom',
          'org/app — Releases',
        ],
        [
          'Tags',
          'https://gitlab.com/org/app/-/tags?format=atom',
          'org/app — Tags',
        ],
      ]);
    }
    expect(requestedUrls).toContain(
      'https://gitlab.com/org/app/-/commits/caf%C3%A9?format=atom',
    );
    expect(requestedUrls.some((url) => url.includes('caf%25C3%25A9'))).toBe(
      false,
    );

    requestedUrls.length = 0;

    const unicodeTree = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/app/-/tree/café',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(unicodeTree.handled).toBe(true);
    if (unicodeTree.handled && unicodeTree.ok) {
      expect(
        unicodeTree.discoveredFeeds.map((f) => [
          f.streamLabel,
          f.url,
          f.linkTitle,
        ]),
      ).toEqual([
        [
          'Releases',
          'https://gitlab.com/org/app/-/releases.atom',
          'org/app — Releases',
        ],
        [
          'Commits',
          'https://gitlab.com/org/app/-/commits/caf%C3%A9?format=atom',
          'org/app (café) — Commits',
        ],
        [
          'Tags',
          'https://gitlab.com/org/app/-/tags?format=atom',
          'org/app — Tags',
        ],
      ]);
    }
    expect(requestedUrls).toContain(
      'https://gitlab.com/org/app/-/commits/caf%C3%A9?format=atom',
    );
    expect(requestedUrls.some((url) => url.includes('caf%25C3%25A9'))).toBe(
      false,
    );

    requestedUrls.length = 0;

    const slashBranch = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/app/-/commits/feature/café',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(slashBranch.handled).toBe(true);
    if (slashBranch.handled && slashBranch.ok) {
      expect(
        slashBranch.discoveredFeeds.map((f) => [
          f.streamLabel,
          f.url,
          f.linkTitle,
        ]),
      ).toEqual([
        [
          'Commits',
          'https://gitlab.com/org/app/-/commits/feature/caf%C3%A9?format=atom',
          'org/app (feature/café) — Commits',
        ],
        [
          'Releases',
          'https://gitlab.com/org/app/-/releases.atom',
          'org/app — Releases',
        ],
        [
          'Tags',
          'https://gitlab.com/org/app/-/tags?format=atom',
          'org/app — Tags',
        ],
      ]);
    }
    expect(requestedUrls).toContain(
      'https://gitlab.com/org/app/-/commits/feature/caf%C3%A9?format=atom',
    );

    requestedUrls.length = 0;

    const malformedBranch = await tryDiscoverPlatformSource({
      url: 'https://gitlab.com/org/app/-/commits/%E0%A4%A',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(malformedBranch).toEqual({ handled: false });
    expect(requestedUrls).toEqual([]);
  });
});

describe('Codeberg platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers stream labels for direct Codeberg feed URLs and ignores non-feed URLs', () => {
    expect(inferStreamLabelFromFeedUrl('https://codeberg.org/alice.atom')).toBe(
      'User activity',
    );
    expect(
      inferStreamLabelFromFeedUrl('https://www.codeberg.org/alice.atom'),
    ).toBe('User activity');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://codeberg.org/forgejo/forgejo/releases.rss',
      ),
    ).toBe('Releases');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://codeberg.org/forgejo/forgejo/tags.rss',
      ),
    ).toBe('Tags');

    expect(
      inferStreamLabelFromFeedUrl(
        'https://codeberg.org/forgejo/forgejo/releases',
      ),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://codeberg.org/explore.atom'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://codeberg.org/@alice.rss'),
    ).toBeUndefined();
  });

  it('synthesizes Codeberg repo release/tag feeds ordered by subroute and user activity feeds', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        const isAtom = target.endsWith('.atom');
        return Promise.resolve(
          new Response(
            isAtom
              ? makeAtomFeed('Codeberg User', target)
              : makeRssFeed('Codeberg Repo', target),
            {
              status: 200,
              headers: {
                'content-type': isAtom
                  ? 'application/atom+xml'
                  : 'application/rss+xml',
              },
            },
          ),
        );
      }),
    );

    const repoDefault = await tryDiscoverPlatformSource({
      url: 'https://codeberg.org/forgejo/forgejo.git',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(repoDefault.handled).toBe(true);
    if (repoDefault.handled && repoDefault.ok) {
      expect(
        repoDefault.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
      ).toEqual([
        ['Releases', 'https://codeberg.org/forgejo/forgejo/releases.rss'],
        ['Tags', 'https://codeberg.org/forgejo/forgejo/tags.rss'],
      ]);
    }

    const repoTags = await tryDiscoverPlatformSource({
      url: 'https://www.codeberg.org/forgejo/forgejo/tags',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(repoTags.handled).toBe(true);
    if (repoTags.handled && repoTags.ok) {
      expect(
        repoTags.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
      ).toEqual([
        ['Tags', 'https://codeberg.org/forgejo/forgejo/tags.rss'],
        ['Releases', 'https://codeberg.org/forgejo/forgejo/releases.rss'],
      ]);
    }

    const repoSrc = await tryDiscoverPlatformSource({
      url: 'https://codeberg.org/forgejo/forgejo/src/branch/main',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(repoSrc.handled).toBe(true);
    if (repoSrc.handled && repoSrc.ok) {
      expect(
        repoSrc.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
      ).toEqual([
        ['Releases', 'https://codeberg.org/forgejo/forgejo/releases.rss'],
        ['Tags', 'https://codeberg.org/forgejo/forgejo/tags.rss'],
      ]);
    }

    const userProfile = await tryDiscoverPlatformSource({
      url: 'https://codeberg.org/alice',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(userProfile.handled).toBe(true);
    if (userProfile.handled && userProfile.ok) {
      expect(userProfile.discoveredFeeds).toHaveLength(1);
      expect(userProfile.discoveredFeeds[0]?.url).toBe(
        'https://codeberg.org/alice.atom',
      );
      expect(userProfile.discoveredFeeds[0]?.streamLabel).toBe('User activity');
    }
  });

  it('skips direct Codeberg feed URLs, reserved routes, and non-feed subroutes, and falls back when probes fail', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    const skippedUrls = [
      'https://codeberg.org/alice.atom',
      'https://codeberg.org/forgejo/forgejo/releases.rss',
      'https://codeberg.org/forgejo/forgejo/tags.rss',
      'https://codeberg.org/explore',
      'https://codeberg.org/login',
      'https://codeberg.org/admin',
      'https://codeberg.org/api/v1/version',
      'https://codeberg.org/user/login',
      'https://codeberg.org/org/create',
      'https://codeberg.org/forgejo/forgejo/issues',
      'https://codeberg.org/@alice',
    ];

    for (const skippedUrl of skippedUrls) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const failedProbe = await tryDiscoverPlatformSource({
      url: 'https://codeberg.org/acme/missing-repo',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(failedProbe).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('YouTube share-link discovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const CHANNEL_ID = 'UC_x5XG1OV2P6uZZ5FSM9Ttw';
  const CHANNEL_SUFFIX = CHANNEL_ID.slice(2);

  function makeYoutubeVideoHtml(videoTitle: string): string {
    return `<!doctype html>
<html>
  <head>
    <title>${videoTitle} - YouTube</title>
    <meta property="og:title" content="${videoTitle}" />
    <meta itemprop="channelId" content="${CHANNEL_ID}" />
  </head>
  <body></body>
</html>`;
  }

  function makeYoutubeAtomMock(requestedUrls: string[]) {
    return vi.fn((input: string | URL | Request) => {
      const target = getRequestTarget(input);
      requestedUrls.push(target);

      if (
        target === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' ||
        target === 'https://www.youtube.com/shorts/shortId1234' ||
        target === 'https://www.youtube.com/live/liveId56789'
      ) {
        return Promise.resolve(
          new Response(makeYoutubeVideoHtml('Amazing Video Title'), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        );
      }

      if (
        target ===
        `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${CHANNEL_SUFFIX}`
      ) {
        return Promise.resolve(
          new Response(makeAtomFeed('Videos', target), {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        );
      }
      if (
        target ===
        `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`
      ) {
        return Promise.resolve(
          new Response(makeAtomFeed('Real Channel Name', target), {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        );
      }
      if (
        target ===
        `https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${CHANNEL_SUFFIX}`
      ) {
        return Promise.resolve(
          new Response(makeAtomFeed('Short videos', target), {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        );
      }
      if (
        target ===
        `https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${CHANNEL_SUFFIX}`
      ) {
        return Promise.resolve(
          new Response(makeAtomFeed('Live streams', target), {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        );
      }
      if (
        target ===
        'https://www.youtube.com/feeds/videos.xml?playlist_id=PLtest12345'
      ) {
        return Promise.resolve(
          new Response(makeAtomFeed('My Playlist', target), {
            status: 200,
            headers: { 'content-type': 'application/atom+xml' },
          }),
        );
      }

      return Promise.resolve(new Response('Not Found', { status: 404 }));
    });
  }

  it('resolves youtu.be, /watch, /shorts, and /live URLs to the four channel Atom feeds using the channel title', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const cases = [
      {
        inputUrl: 'https://youtu.be/dQw4w9WgXcQ?si=sharetoken',
        expectedHtmlFetchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      },
      {
        inputUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        expectedHtmlFetchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      },
      {
        inputUrl: 'https://www.youtube.com/shorts/shortId1234',
        expectedHtmlFetchUrl: 'https://www.youtube.com/shorts/shortId1234',
      },
      {
        inputUrl: 'https://www.youtube.com/live/liveId56789',
        expectedHtmlFetchUrl: 'https://www.youtube.com/live/liveId56789',
      },
    ];

    for (const testCase of cases) {
      const requestedUrls: string[] = [];
      vi.stubGlobal('fetch', makeYoutubeAtomMock(requestedUrls));

      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });

      expect(result.handled).toBe(true);
      if (result.handled && result.ok) {
        expect(requestedUrls[0]).toBe(testCase.expectedHtmlFetchUrl);
        expect(
          result.discoveredFeeds.map((f) => [
            f.streamLabel,
            f.url,
            f.linkTitle,
          ]),
        ).toEqual([
          [
            'Videos (no Shorts)',
            `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${CHANNEL_SUFFIX}`,
            'Real Channel Name — Videos (no Shorts)',
          ],
          [
            'All uploads',
            `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`,
            'Real Channel Name — All uploads',
          ],
          [
            'Shorts',
            `https://www.youtube.com/feeds/videos.xml?playlist_id=UUSH${CHANNEL_SUFFIX}`,
            'Real Channel Name — Shorts',
          ],
          [
            'Live streams',
            `https://www.youtube.com/feeds/videos.xml?playlist_id=UULV${CHANNEL_SUFFIX}`,
            'Real Channel Name — Live streams',
          ],
        ]);
      }
    }
  });

  it('does not leak video title as channel name when Atom feeds only have generic titles', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        if (target === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ') {
          return Promise.resolve(
            new Response(makeYoutubeVideoHtml('Clickbait Video Title'), {
              status: 200,
              headers: { 'content-type': 'text/html' },
            }),
          );
        }
        if (
          target ===
          `https://www.youtube.com/feeds/videos.xml?playlist_id=UULF${CHANNEL_SUFFIX}`
        ) {
          return Promise.resolve(
            new Response(makeAtomFeed('Videos', target), {
              status: 200,
              headers: { 'content-type': 'application/atom+xml' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }),
    );

    const result = await tryDiscoverPlatformSource({
      url: 'https://youtu.be/dQw4w9WgXcQ',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });

    expect(result.handled).toBe(true);
    if (result.handled && result.ok) {
      expect(result.discoveredFeeds).toHaveLength(1);
      expect(result.discoveredFeeds[0]?.linkTitle).toBe('Videos (no Shorts)');
      expect(result.discoveredFeeds[0]?.linkTitle).not.toContain(
        'Clickbait Video Title',
      );
    }
  });

  it('preserves playlist discovery when list= is present on watch and youtu.be URLs', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLtest12345',
      'https://youtu.be/dQw4w9WgXcQ?list=PLtest12345',
    ]) {
      const requestedUrls: string[] = [];
      vi.stubGlobal('fetch', makeYoutubeAtomMock(requestedUrls));

      const result = await tryDiscoverPlatformSource({
        url,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });

      expect(result.handled).toBe(true);
      if (result.handled && result.ok) {
        expect(result.discoveredFeeds).toHaveLength(1);
        expect(result.discoveredFeeds[0]?.streamLabel).toBe('Playlist');
        expect(result.discoveredFeeds[0]?.url).toBe(
          'https://www.youtube.com/feeds/videos.xml?playlist_id=PLtest12345',
        );
      }
      expect(requestedUrls).toEqual([
        'https://www.youtube.com/feeds/videos.xml?playlist_id=PLtest12345',
      ]);
    }
  });

  it('skips video scraping when discover is false and supports proxy fallback for video HTML fetch', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target = getRequestTarget(input);
      if (target.startsWith('https://proxy.example.com/')) {
        const proxiedUrl = new URL(target).searchParams.get('url') || '';
        if (proxiedUrl === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ') {
          return Promise.resolve(
            new Response(makeYoutubeVideoHtml('Proxied Video'), {
              status: 200,
              headers: { 'content-type': 'text/html' },
            }),
          );
        }
        if (
          proxiedUrl ===
          `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`
        ) {
          return Promise.resolve(
            new Response(makeAtomFeed('Proxied Channel', proxiedUrl), {
              status: 200,
              headers: { 'content-type': 'application/atom+xml' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }
      return Promise.resolve(new Response('Forbidden', { status: 403 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const noDiscover = await tryDiscoverPlatformSource({
      url: 'https://youtu.be/dQw4w9WgXcQ',
      discover: false,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(noDiscover).toEqual({ handled: false });
    expect(fetchMock).not.toHaveBeenCalled();

    const proxiedResult = await tryDiscoverPlatformSource({
      url: 'https://youtu.be/dQw4w9WgXcQ',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: true,
      effectiveProxyBaseUrl: 'https://proxy.example.com/proxy',
    });
    expect(proxiedResult.handled).toBe(true);
    if (proxiedResult.handled && proxiedResult.ok) {
      expect(proxiedResult.useProxy).toBe(true);
      expect(proxiedResult.autoEnabledProxy).toBe(true);
      expect(proxiedResult.discoveredFeeds[0]?.linkTitle).toBe(
        'Proxied Channel — All uploads',
      );
    }
  });
});

describe('Substack share-link discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers Publication stream label for Substack publication feeds and ignores non-publication URLs', () => {
    expect(
      inferStreamLabelFromFeedUrl('https://stratechery.substack.com/feed'),
    ).toBe('Publication');
    expect(
      inferStreamLabelFromFeedUrl('https://www.substack.com/feed'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://open.substack.com/feed'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://substack.com/@stratechery.rss'),
    ).toBeUndefined();
  });

  it('resolves substack.com/@handle and open.substack.com/pub/<slug> share URLs without forwarding auth headers', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    const seenAuthHeaders: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(
          headers.get('authorization') ?? headers.get('cookie'),
        );
        if (
          target === 'https://stratechery.substack.com/feed' ||
          target === 'https://platformer.substack.com/feed'
        ) {
          return Promise.resolve(
            new Response(makeRssFeed('Substack Newsletter', target), {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }),
    );

    const cases = [
      {
        inputUrl: 'https://substack.com/@stratechery',
        expectedUrl: 'https://stratechery.substack.com/feed',
      },
      {
        inputUrl: 'https://www.substack.com/@Stratechery/p/some-post',
        expectedUrl: 'https://stratechery.substack.com/feed',
      },
      {
        inputUrl: 'https://open.substack.com/pub/platformer',
        expectedUrl: 'https://platformer.substack.com/feed',
      },
      {
        inputUrl: 'https://open.substack.com/pub/platformer/p/latest-issue',
        expectedUrl: 'https://platformer.substack.com/feed',
      },
    ];

    for (const testCase of cases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
        authorization: 'Bearer secret-token',
        cookie: 'session=abc',
      });
      expect(result.handled).toBe(true);
      if (result.handled && result.ok) {
        expect(result.discoveredFeeds).toHaveLength(1);
        expect(result.discoveredFeeds[0]?.url).toBe(testCase.expectedUrl);
        expect(result.discoveredFeeds[0]?.streamLabel).toBe('Publication');
      }
    }

    expect(requestedUrls).toEqual([
      'https://stratechery.substack.com/feed',
      'https://stratechery.substack.com/feed',
      'https://platformer.substack.com/feed',
      'https://platformer.substack.com/feed',
    ]);
    expect(seenAuthHeaders).toEqual([null, null, null, null]);
  });

  it('falls back to standard discovery when Substack feed probe fails or URL is non-matching, and propagates proxy state', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target = getRequestTarget(input);
      if (target.startsWith('https://proxy.example.com/')) {
        return Promise.resolve(
          new Response(
            makeRssFeed(
              'Proxied Substack',
              'https://proxied.substack.com/feed',
            ),
            {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            },
          ),
        );
      }
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Invalid handles or non-matching routes do not probe
    for (const skippedUrl of [
      'https://substack.com/@bad_handle',
      'https://substack.com/@www',
      'https://open.substack.com/pub/open',
      'https://open.substack.com/about',
      'https://substack.com/home',
    ]) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Non-publication profile returns handled: false for HTML fallback
    const nonPub = await tryDiscoverPlatformSource({
      url: 'https://substack.com/@readeronly',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(nonPub).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Proxy fallback succeeds and propagates proxy flags
    const proxied = await tryDiscoverPlatformSource({
      url: 'https://substack.com/@proxied',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: true,
      effectiveProxyBaseUrl: 'https://proxy.example.com/proxy',
    });
    expect(proxied.handled).toBe(true);
    if (proxied.handled && proxied.ok) {
      expect(proxied.useProxy).toBe(true);
      expect(proxied.autoEnabledProxy).toBe(true);
      expect(proxied.discoveredFeeds[0]?.url).toBe(
        'https://proxied.substack.com/feed',
      );
    }
  });
});

describe('Apple Podcasts share-link discovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves Apple Podcasts show and episode URLs via iTunes Lookup API and never forwards auth headers', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    const seenSensitiveHeaders: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        const headers = new Headers(init?.headers);
        seenSensitiveHeaders.push(
          headers.get('authorization') ?? headers.get('cookie'),
        );

        if (
          target ===
          'https://itunes.apple.com/lookup?id=1200361736&entity=podcast'
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                resultCount: 1,
                results: [
                  {
                    wrapperType: 'track',
                    kind: 'podcast',
                    collectionName: 'The Daily',
                    feedUrl: 'https://feeds.simplecast.com/54nAGcIl',
                  },
                ],
              }),
              {
                status: 200,
                headers: { 'content-type': 'text/javascript; charset=utf-8' },
              },
            ),
          );
        }

        if (target === 'https://feeds.simplecast.com/54nAGcIl') {
          return Promise.resolve(
            new Response(
              makeRssFeed('The Daily', 'https://feeds.simplecast.com/54nAGcIl'),
              {
                status: 200,
                headers: { 'content-type': 'application/rss+xml' },
              },
            ),
          );
        }

        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }),
    );

    const showResult = await tryDiscoverPlatformSource({
      url: 'https://podcasts.apple.com/us/podcast/the-daily/id1200361736',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
      authorization: 'Bearer top-secret',
      cookie: 'sid=123',
    });
    expect(showResult.handled).toBe(true);
    if (showResult.handled && showResult.ok) {
      expect(showResult.discoveredFeeds).toHaveLength(1);
      expect(showResult.discoveredFeeds[0]?.url).toBe(
        'https://feeds.simplecast.com/54nAGcIl',
      );
      expect(showResult.discoveredFeeds[0]?.streamLabel).toBe('Podcast');
      expect(showResult.discoveredFeeds[0]?.linkTitle).toBe('The Daily');
    }

    const episodeResult = await tryDiscoverPlatformSource({
      url: 'https://podcasts.apple.com/us/podcast/the-daily/id1200361736?i=1000678901234',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(episodeResult.handled).toBe(true);
    if (episodeResult.handled && episodeResult.ok) {
      expect(episodeResult.discoveredFeeds[0]?.url).toBe(
        'https://feeds.simplecast.com/54nAGcIl',
      );
      expect(episodeResult.discoveredFeeds[0]?.streamLabel).toBe('Podcast');
      expect(episodeResult.discoveredFeeds[0]?.linkTitle).toBe('The Daily');
    }

    expect(requestedUrls).toEqual([
      'https://itunes.apple.com/lookup?id=1200361736&entity=podcast',
      'https://feeds.simplecast.com/54nAGcIl',
      'https://itunes.apple.com/lookup?id=1200361736&entity=podcast',
      'https://feeds.simplecast.com/54nAGcIl',
    ]);
    expect(seenSensitiveHeaders).toEqual([null, null, null, null]);
  });

  it('rejects private or invalid feedUrl values from the lookup API without fetching them', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    for (const badFeedUrl of [
      'http://127.0.0.1/private.xml',
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
    ]) {
      const requestedUrls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn((input: string | URL | Request) => {
          const target = getRequestTarget(input);
          requestedUrls.push(target);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                resultCount: 1,
                results: [
                  {
                    kind: 'podcast',
                    collectionName: 'Evil Show',
                    feedUrl: badFeedUrl,
                  },
                ],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            ),
          );
        }),
      );

      const result = await tryDiscoverPlatformSource({
        url: 'https://podcasts.apple.com/us/podcast/evil-show/id999999',
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });

      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(false);
      }
      // Only the iTunes lookup was fetched; the bad feedUrl was never requested
      expect(requestedUrls).toEqual([
        'https://itunes.apple.com/lookup?id=999999&entity=podcast',
      ]);
    }
  });

  it('handles missing results, invalid JSON, non-ID paths, and proxy fallback cleanly', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    // Non-ID Apple Podcasts URL returns handled: false with zero requests
    const unusedFetch = vi.fn();
    vi.stubGlobal('fetch', unusedFetch);
    const nonIdResult = await tryDiscoverPlatformSource({
      url: 'https://podcasts.apple.com/us/browse',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(nonIdResult).toEqual({ handled: false });
    expect(unusedFetch).not.toHaveBeenCalled();

    // Empty results returns clear error
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ resultCount: 0, results: [] }), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        ),
      ),
    );
    const missingShow = await tryDiscoverPlatformSource({
      url: 'https://podcasts.apple.com/us/podcast/missing/id404404',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(missingShow.handled).toBe(true);
    if (missingShow.handled) {
      expect(missingShow.ok).toBe(false);
      if (!missingShow.ok) {
        expect(missingShow.error).toMatch(/public RSS feed URL/i);
      }
    }

    // Invalid JSON returns clear error
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response('not-json', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      ),
    );
    const badJson = await tryDiscoverPlatformSource({
      url: 'https://podcasts.apple.com/us/podcast/broken/id500500',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(badJson.handled).toBe(true);
    if (badJson.handled) {
      expect(badJson.ok).toBe(false);
      if (!badJson.ok) {
        expect(badJson.error).toMatch(/invalid JSON/i);
      }
    }

    // Proxy fallback for both iTunes Lookup and podcast RSS probe
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        if (target.startsWith('https://proxy.example.com/')) {
          const proxiedUrl = new URL(target).searchParams.get('url') || '';
          if (
            proxiedUrl ===
            'https://itunes.apple.com/lookup?id=777777&entity=podcast'
          ) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  resultCount: 1,
                  results: [
                    {
                      kind: 'podcast',
                      collectionName: 'Proxied Cast',
                      feedUrl: 'https://feeds.example.org/proxied.xml',
                    },
                  ],
                }),
                {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                },
              ),
            );
          }
          if (proxiedUrl === 'https://feeds.example.org/proxied.xml') {
            return Promise.resolve(
              new Response(
                makeRssFeed(
                  'Proxied Cast',
                  'https://feeds.example.org/proxied.xml',
                ),
                {
                  status: 200,
                  headers: { 'content-type': 'application/rss+xml' },
                },
              ),
            );
          }
        }
        return Promise.resolve(new Response('Forbidden', { status: 403 }));
      }),
    );

    const proxiedShow = await tryDiscoverPlatformSource({
      url: 'https://podcasts.apple.com/us/podcast/proxied-cast/id777777',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: true,
      effectiveProxyBaseUrl: 'https://proxy.example.com/proxy',
    });
    expect(proxiedShow.handled).toBe(true);
    if (proxiedShow.handled && proxiedShow.ok) {
      expect(proxiedShow.useProxy).toBe(true);
      expect(proxiedShow.autoEnabledProxy).toBe(true);
      expect(proxiedShow.discoveredFeeds[0]?.url).toBe(
        'https://feeds.example.org/proxied.xml',
      );
      expect(proxiedShow.discoveredFeeds[0]?.streamLabel).toBe('Podcast');
      expect(proxiedShow.discoveredFeeds[0]?.linkTitle).toBe('Proxied Cast');
    }
  });
});

describe('Apple Podcasts keyword search', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('queries iTunes Search API with media=podcast, entity=podcast, bounded limit, and filters out missing/private feedUrls', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    const seenAuthOrCookie: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        const headers = new Headers(init?.headers);
        seenAuthOrCookie.push(
          headers.get('authorization') ?? headers.get('cookie'),
        );

        return Promise.resolve(
          new Response(
            JSON.stringify({
              resultCount: 6,
              results: [
                {
                  collectionName: 'Acquired',
                  artistName: 'Ben Gilbert and David Rosenthal',
                  primaryGenreName: 'Business',
                  artworkUrl100: 'https://is1-ssl.mzstatic.com/image/acq.jpg',
                  feedUrl: 'https://feeds.transistor.fm/acquired',
                },
                {
                  // Duplicate feedUrl should be deduplicated
                  collectionName: 'Acquired Duplicate',
                  artistName: 'Ben Gilbert',
                  primaryGenreName: 'Business',
                  feedUrl: 'https://feeds.transistor.fm/acquired',
                },
                {
                  // Missing feedUrl should be excluded
                  collectionName: 'Spotify Exclusive',
                  artistName: 'Exclusive Host',
                  primaryGenreName: 'News',
                },
                {
                  // Private/loopback feedUrl should be excluded
                  collectionName: 'Localhost Podcast',
                  artistName: 'Internal',
                  feedUrl: 'http://127.0.0.1/private.xml',
                },
                {
                  // Non-http scheme should be excluded
                  collectionName: 'File Podcast',
                  artistName: 'Local',
                  feedUrl: 'file:///etc/passwd',
                },
                {
                  // Valid feedUrl with private artworkUrl should keep feedUrl and drop bad artworkUrl
                  trackName: '99% Invisible',
                  artistName: 'Roman Mars',
                  genres: ['Design', 'Podcasts'],
                  artworkUrl100: 'http://169.254.169.254/latest/meta-data',
                  feedUrl: 'https://feeds.simplecast.com/BqbsxVfO',
                },
              ],
            }),
            {
              status: 200,
              headers: { 'content-type': 'text/javascript; charset=utf-8' },
            },
          ),
        );
      }),
    );

    const outcome = await searchApplePodcasts({
      query: '  Acquired  ',
      limit: 50,
    });

    expect(requestedUrls).toEqual([
      'https://itunes.apple.com/search?term=Acquired&media=podcast&entity=podcast&limit=10',
    ]);
    expect(seenAuthOrCookie).toEqual([null]);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.results).toEqual([
        {
          title: 'Acquired',
          author: 'Ben Gilbert and David Rosenthal',
          genre: 'Business',
          artworkUrl: 'https://is1-ssl.mzstatic.com/image/acq.jpg',
          feedUrl: 'https://feeds.transistor.fm/acquired',
        },
        {
          title: '99% Invisible',
          author: 'Roman Mars',
          genre: 'Design',
          artworkUrl: '',
          feedUrl: 'https://feeds.simplecast.com/BqbsxVfO',
        },
      ]);
    }
  });

  it('handles blank queries, upstream HTTP errors, invalid JSON, and proxy fallback', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const unusedFetch = vi.fn();
    vi.stubGlobal('fetch', unusedFetch);
    const blankOutcome = await searchApplePodcasts({ query: '   ' });
    expect(blankOutcome).toEqual({
      ok: true,
      results: [],
      useProxy: false,
      autoEnabledProxy: false,
    });
    expect(unusedFetch).not.toHaveBeenCalled();

    // Upstream HTTP 503 error without proxy fallback
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response('Service Unavailable', { status: 503 })),
      ),
    );
    const httpErrorOutcome = await searchApplePodcasts({
      query: 'Hard Fork',
      canFallbackToProxy: false,
    });
    expect(httpErrorOutcome.ok).toBe(false);
    if (!httpErrorOutcome.ok) {
      expect(httpErrorOutcome.httpStatus).toBe(503);
      expect(httpErrorOutcome.error).toMatch(/503/);
    }

    // Proxy fallback succeeds when direct request returns 403
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        if (target.startsWith('https://proxy.example.com/')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                resultCount: 1,
                results: [
                  {
                    collectionName: 'Hard Fork',
                    artistName: 'The New York Times',
                    primaryGenreName: 'Technology',
                    feedUrl: 'https://feeds.simplecast.com/l2i9YnTd',
                  },
                ],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            ),
          );
        }
        return Promise.resolve(new Response('Forbidden', { status: 403 }));
      }),
    );

    const proxiedOutcome = await searchApplePodcasts({
      query: 'Hard Fork',
      requestedUseProxy: false,
      canFallbackToProxy: true,
      effectiveProxyBaseUrl: 'https://proxy.example.com/proxy',
    });
    expect(proxiedOutcome.ok).toBe(true);
    if (proxiedOutcome.ok) {
      expect(proxiedOutcome.useProxy).toBe(true);
      expect(proxiedOutcome.autoEnabledProxy).toBe(true);
      expect(proxiedOutcome.results).toHaveLength(1);
      expect(proxiedOutcome.results[0]?.title).toBe('Hard Fork');
    }
  });
});

describe('arXiv platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers RSS 2.0 and Atom stream labels for rss.arxiv.org feed URLs and ignores non-feed URLs', () => {
    expect(inferStreamLabelFromFeedUrl('https://rss.arxiv.org/rss/cs.AI')).toBe(
      'RSS 2.0',
    );
    expect(
      inferStreamLabelFromFeedUrl('https://rss.arxiv.org/atom/cs.AI'),
    ).toBe('Atom');
    expect(
      inferStreamLabelFromFeedUrl('https://rss.arxiv.org/rss/cs.AI+q-bio.NC'),
    ).toBe('RSS 2.0');
    expect(
      inferStreamLabelFromFeedUrl('https://rss.arxiv.org/atom/math.QA+hep-th'),
    ).toBe('Atom');

    expect(
      inferStreamLabelFromFeedUrl('https://arxiv.org/list/cs.AI/recent'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://rss.arxiv.org/rss/'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://rss.arxiv.org/json/cs.AI'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://arxiv.org/@alice.rss'),
    ).toBeUndefined();
  });

  it('synthesizes RSS 2.0 and Atom feeds for single and multi-category arXiv listing URLs and strips sensitive headers cross-origin', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    const seenSensitiveHeaders: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      custom: string | null;
    }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        const headers = new Headers(init?.headers);
        seenSensitiveHeaders.push({
          url: target,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          custom: headers.get('x-api-key'),
        });

        if (target.startsWith('https://rss.arxiv.org/rss/')) {
          return Promise.resolve(
            new Response(makeRssFeed('arXiv RSS', target), {
              status: 200,
              headers: { 'content-type': 'application/rss+xml' },
            }),
          );
        }
        if (target.startsWith('https://rss.arxiv.org/atom/')) {
          return Promise.resolve(
            new Response(makeAtomFeed('arXiv Atom', target), {
              status: 200,
              headers: { 'content-type': 'application/atom+xml' },
            }),
          );
        }
        return Promise.resolve(new Response('Not Found', { status: 404 }));
      }),
    );

    const cases = [
      {
        inputUrl: 'https://arxiv.org/list/cs.AI/recent',
        category: 'cs.AI',
      },
      {
        inputUrl: 'https://www.arxiv.org/list/math.QA/new',
        category: 'math.QA',
      },
      {
        inputUrl: 'https://export.arxiv.org/list/hep-th/current',
        category: 'hep-th',
      },
      {
        inputUrl: 'https://arxiv.org/list/cs.AI+q-bio.NC',
        category: 'cs.AI+q-bio.NC',
      },
    ];

    for (const testCase of cases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
        authorization: 'Bearer arxiv-secret',
        cookie: 'session=arxiv',
        customHeaders: { 'X-Api-Key': 'custom-secret' },
      });
      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(
            result.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
          ).toEqual([
            ['RSS 2.0', `https://rss.arxiv.org/rss/${testCase.category}`],
            ['Atom', `https://rss.arxiv.org/atom/${testCase.category}`],
          ]);
        }
      }
    }

    expect(requestedUrls).toEqual([
      'https://rss.arxiv.org/rss/cs.AI',
      'https://rss.arxiv.org/atom/cs.AI',
      'https://rss.arxiv.org/rss/math.QA',
      'https://rss.arxiv.org/atom/math.QA',
      'https://rss.arxiv.org/rss/hep-th',
      'https://rss.arxiv.org/atom/hep-th',
      'https://rss.arxiv.org/rss/cs.AI+q-bio.NC',
      'https://rss.arxiv.org/atom/cs.AI+q-bio.NC',
    ]);
    for (const entry of seenSensitiveHeaders) {
      expect(entry.authorization).toBeNull();
      expect(entry.cookie).toBeNull();
      expect(entry.custom).toBeNull();
    }
  });

  it('skips direct rss.arxiv.org URLs, non-list routes, and Mastodon/Lemmy heuristics, and falls back when probes fail', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    for (const skippedUrl of [
      'https://rss.arxiv.org/rss/cs.AI',
      'https://rss.arxiv.org/atom/cs.AI',
      'https://arxiv.org/abs/2401.12345',
      'https://arxiv.org/list/cs.AI/2024-01',
      'https://arxiv.org/@alice',
      'https://arxiv.org/c/cs',
    ]) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const failedProbe = await tryDiscoverPlatformSource({
      url: 'https://arxiv.org/list/cs.ZZ/recent',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(failedProbe).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Lobste.rs platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers stream labels for Lobste.rs RSS URLs and ignores non-feed URLs', () => {
    expect(inferStreamLabelFromFeedUrl('https://lobste.rs/rss')).toBe(
      'Front page',
    );
    expect(inferStreamLabelFromFeedUrl('https://www.lobste.rs/rss')).toBe(
      'Front page',
    );
    expect(inferStreamLabelFromFeedUrl('https://lobste.rs/newest.rss')).toBe(
      'Newest',
    );
    expect(inferStreamLabelFromFeedUrl('https://lobste.rs/t/rust.rss')).toBe(
      'Tag',
    );
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/t/rust,programming.rss'),
    ).toBe('Tag');
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/domains/example.com.rss'),
    ).toBe('Domain');
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/~alice/stories.rss'),
    ).toBe('User stories');
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/~alice/comments.rss'),
    ).toBe('User comments');

    expect(inferStreamLabelFromFeedUrl('https://lobste.rs/')).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/active.rss'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/u/alice.rss'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/t/rust'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/u/alice'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/~alice'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lobste.rs/@alice.rss'),
    ).toBeUndefined();
  });

  it('synthesizes scoped .rss feeds for Lobste.rs root, views, tags, domains, and users', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        return Promise.resolve(
          new Response(makeRssFeed('Lobsters Feed', target), {
            status: 200,
            headers: { 'content-type': 'application/rss+xml' },
          }),
        );
      }),
    );

    const singleFeedCases = [
      {
        inputUrl: 'https://lobste.rs/',
        expectedUrl: 'https://lobste.rs/rss',
        expectedLabel: 'Front page',
      },
      {
        inputUrl: 'https://www.lobste.rs/newest',
        expectedUrl: 'https://lobste.rs/newest.rss',
        expectedLabel: 'Newest',
      },
      {
        inputUrl: 'https://lobste.rs/t/rust',
        expectedUrl: 'https://lobste.rs/t/rust.rss',
        expectedLabel: 'Tag',
      },
      {
        inputUrl: 'https://lobste.rs/domains/example.com',
        expectedUrl: 'https://lobste.rs/domains/example.com.rss',
        expectedLabel: 'Domain',
      },
    ];

    for (const testCase of singleFeedCases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.discoveredFeeds).toHaveLength(1);
          expect(result.discoveredFeeds[0]?.url).toBe(testCase.expectedUrl);
          expect(result.discoveredFeeds[0]?.streamLabel).toBe(
            testCase.expectedLabel,
          );
        }
      }
    }

    const userCases = [
      {
        inputUrl: 'https://lobste.rs/~alice',
        expectedFeeds: [
          ['User stories', 'https://lobste.rs/~alice/stories.rss'],
          ['User comments', 'https://lobste.rs/~alice/comments.rss'],
        ],
      },
      {
        inputUrl: 'https://lobste.rs/~alice/stories',
        expectedFeeds: [
          ['User stories', 'https://lobste.rs/~alice/stories.rss'],
          ['User comments', 'https://lobste.rs/~alice/comments.rss'],
        ],
      },
      {
        inputUrl: 'https://lobste.rs/~alice/comments',
        expectedFeeds: [
          ['User comments', 'https://lobste.rs/~alice/comments.rss'],
          ['User stories', 'https://lobste.rs/~alice/stories.rss'],
        ],
      },
      {
        inputUrl: 'https://lobste.rs/u/alice',
        expectedFeeds: [
          ['User stories', 'https://lobste.rs/~alice/stories.rss'],
          ['User comments', 'https://lobste.rs/~alice/comments.rss'],
        ],
      },
    ];

    for (const testCase of userCases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(
            result.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
          ).toEqual(testCase.expectedFeeds);
        }
      }
    }

    expect(requestedUrls).toEqual([
      'https://lobste.rs/rss',
      'https://lobste.rs/newest.rss',
      'https://lobste.rs/t/rust.rss',
      'https://lobste.rs/domains/example.com.rss',
      'https://lobste.rs/~alice/stories.rss',
      'https://lobste.rs/~alice/comments.rss',
      'https://lobste.rs/~alice/stories.rss',
      'https://lobste.rs/~alice/comments.rss',
      'https://lobste.rs/~alice/comments.rss',
      'https://lobste.rs/~alice/stories.rss',
      'https://lobste.rs/~alice/stories.rss',
      'https://lobste.rs/~alice/comments.rss',
    ]);
  });

  it('skips direct feed URLs and non-matching routes on Lobste.rs and falls back on failed probes', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    for (const skippedUrl of [
      'https://lobste.rs/rss',
      'https://lobste.rs/newest.rss',
      'https://lobste.rs/active',
      'https://lobste.rs/active.rss',
      'https://lobste.rs/t/rust.rss',
      'https://lobste.rs/t/rust.rss/',
      'https://lobste.rs/t/rust.atom',
      'https://lobste.rs/t/rust.xml',
      'https://lobste.rs/domains/example.com.rss/',
      'https://lobste.rs/~alice/stories.rss',
      'https://lobste.rs/~alice/stories.rss/',
      'https://lobste.rs/~alice/comments.rss',
      'https://lobste.rs/u/alice.rss',
      'https://lobste.rs/hottest.json',
      'https://lobste.rs/s/abc123/some-story',
      'https://lobste.rs/@alice',
    ]) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const failedProbe = await tryDiscoverPlatformSource({
      url: 'https://lobste.rs/u/missing-user',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(failedProbe).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Hacker News platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers stream labels for official HN and hnrss.org feed URLs and ignores non-feed URLs', () => {
    expect(
      inferStreamLabelFromFeedUrl('https://news.ycombinator.com/rss'),
    ).toBe('Front page');
    expect(inferStreamLabelFromFeedUrl('https://hnrss.org/newest')).toBe(
      'Newest',
    );
    expect(inferStreamLabelFromFeedUrl('https://hnrss.org/ask')).toBe('Ask HN');
    expect(inferStreamLabelFromFeedUrl('https://hnrss.org/show')).toBe(
      'Show HN',
    );
    expect(inferStreamLabelFromFeedUrl('https://hnrss.org/frontpage')).toBe(
      'Front page',
    );

    expect(
      inferStreamLabelFromFeedUrl('https://news.ycombinator.com/'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://news.ycombinator.com/newest'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://news.ycombinator.com/item?id=123'),
    ).toBeUndefined();
    expect(inferStreamLabelFromFeedUrl('https://hnrss.org/')).toBeUndefined();
  });

  it('synthesizes official HN RSS and scoped hnrss.org feeds while isolating sensitive headers cross-origin', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const seenRequests: Array<{
      url: string;
      authorization: string | null;
      cookie: string | null;
      custom: string | null;
    }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const target = getRequestTarget(input);
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url: target,
          authorization: headers.get('authorization'),
          cookie: headers.get('cookie'),
          custom: headers.get('x-custom-token'),
        });
        return Promise.resolve(
          new Response(makeRssFeed('Hacker News', target), {
            status: 200,
            headers: { 'content-type': 'application/rss+xml' },
          }),
        );
      }),
    );

    for (const rootUrl of [
      'https://news.ycombinator.com/',
      'https://news.ycombinator.com/news',
      'https://news.ycombinator.com/front',
    ]) {
      const result = await tryDiscoverPlatformSource({
        url: rootUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(
            result.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
          ).toEqual([['Front page', 'https://news.ycombinator.com/rss']]);
        }
      }
    }

    seenRequests.length = 0;

    const subviewCases = [
      {
        inputUrl: 'https://news.ycombinator.com/newest',
        expectedHnrssUrl: 'https://hnrss.org/newest',
        expectedLabel: 'Newest',
      },
      {
        inputUrl: 'https://news.ycombinator.com/ask',
        expectedHnrssUrl: 'https://hnrss.org/ask',
        expectedLabel: 'Ask HN',
      },
      {
        inputUrl: 'https://news.ycombinator.com/show',
        expectedHnrssUrl: 'https://hnrss.org/show',
        expectedLabel: 'Show HN',
      },
    ];

    for (const testCase of subviewCases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
        authorization: 'Bearer hn-secret',
        cookie: 'user=alice',
        customHeaders: { 'X-Custom-Token': 'secret-val' },
      });
      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(
            result.discoveredFeeds.map((f) => [f.streamLabel, f.url]),
          ).toEqual([
            ['Front page', 'https://news.ycombinator.com/rss'],
            [testCase.expectedLabel, testCase.expectedHnrssUrl],
          ]);
        }
      }
    }

    const hnOfficialRequests = seenRequests.filter(
      (r) => r.url === 'https://news.ycombinator.com/rss',
    );
    const hnrssRequests = seenRequests.filter((r) =>
      r.url.startsWith('https://hnrss.org/'),
    );
    expect(hnOfficialRequests).toHaveLength(3);
    expect(hnrssRequests).toHaveLength(3);

    for (const req of hnOfficialRequests) {
      expect(req.authorization).toBe('Bearer hn-secret');
      expect(req.cookie).toBe('user=alice');
      expect(req.custom).toBe('secret-val');
    }
    for (const req of hnrssRequests) {
      expect(req.authorization).toBeNull();
      expect(req.cookie).toBeNull();
      expect(req.custom).toBeNull();
    }
  });

  it('skips direct /rss and non-view HN paths without probing', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('Not Found', { status: 404 })),
    );
    vi.stubGlobal('fetch', fetchMock);

    for (const skippedUrl of [
      'https://news.ycombinator.com/rss',
      'https://news.ycombinator.com/rss/',
      'https://news.ycombinator.com/newest.xml/',
      'https://news.ycombinator.com/item?id=12345',
      'https://news.ycombinator.com/user?id=pg',
      'https://news.ycombinator.com/@alice',
      'https://hnrss.org/@alice',
      'https://podcasts.apple.com/@alice',
    ]) {
      const res = await tryDiscoverPlatformSource({
        url: skippedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Lemmy platform discovery and stream labels', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('infers Community and User stream labels for Lemmy XML feed URLs and ignores non-feed or excluded hosts', () => {
    expect(
      inferStreamLabelFromFeedUrl(
        'https://lemmy.world/feeds/c/selfhosted.xml?sort=Active',
      ),
    ).toBe('Community');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://lemmy.ml/feeds/c/selfhosted@lemmy.world.xml?sort=New',
      ),
    ).toBe('Community');
    expect(
      inferStreamLabelFromFeedUrl(
        'https://lemmy.ml/feeds/c/selfhosted%40lemmy.world.xml?sort=Active',
      ),
    ).toBe('Community');
    expect(
      inferStreamLabelFromFeedUrl('https://lemmy.ml/feeds/u/alice.xml'),
    ).toBe('User');

    expect(
      inferStreamLabelFromFeedUrl('https://lemmy.world/c/selfhosted'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lemmy.ml/u/alice'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://lemmy.ml/feeds/c/selfhosted@..xml'),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl(
        'https://lemmy.ml/feeds/c/selfhosted@localhost.xml',
      ),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl(
        'https://lemmy.ml/feeds/c/selfhosted@-.-.xml',
      ),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl(
        'https://github.com/feeds/c/selfhosted.xml?sort=Active',
      ),
    ).toBeUndefined();
    expect(
      inferStreamLabelFromFeedUrl('https://reddit.com/feeds/u/alice.xml'),
    ).toBeUndefined();
  });

  it('synthesizes and probes Lemmy community and user feeds on arbitrary public instances', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target = getRequestTarget(input);
        requestedUrls.push(target);
        return Promise.resolve(
          new Response(makeRssFeed('Lemmy Feed', target), {
            status: 200,
            headers: { 'content-type': 'application/rss+xml' },
          }),
        );
      }),
    );

    const cases = [
      {
        inputUrl: 'https://lemmy.world/c/selfhosted',
        expectedUrl: 'https://lemmy.world/feeds/c/selfhosted.xml?sort=Active',
        expectedLabel: 'Community',
      },
      {
        inputUrl: 'https://lemmy.ml/c/selfhosted@lemmy.world/',
        expectedUrl:
          'https://lemmy.ml/feeds/c/selfhosted@lemmy.world.xml?sort=Active',
        expectedLabel: 'Community',
      },
      {
        inputUrl: 'https://lemmy.ml/c/selfhosted%40lemmy.world',
        expectedUrl:
          'https://lemmy.ml/feeds/c/selfhosted@lemmy.world.xml?sort=Active',
        expectedLabel: 'Community',
      },
      {
        inputUrl: 'https://lemmy.ml/u/alice',
        expectedUrl: 'https://lemmy.ml/feeds/u/alice.xml',
        expectedLabel: 'User',
      },
    ];

    for (const testCase of cases) {
      const result = await tryDiscoverPlatformSource({
        url: testCase.inputUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(result.handled).toBe(true);
      if (result.handled) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.discoveredFeeds).toHaveLength(1);
          expect(result.discoveredFeeds[0]?.url).toBe(testCase.expectedUrl);
          expect(result.discoveredFeeds[0]?.streamLabel).toBe(
            testCase.expectedLabel,
          );
        }
      }
    }

    expect(requestedUrls).toEqual([
      'https://lemmy.world/feeds/c/selfhosted.xml?sort=Active',
      'https://lemmy.ml/feeds/c/selfhosted@lemmy.world.xml?sort=Active',
      'https://lemmy.ml/feeds/c/selfhosted@lemmy.world.xml?sort=Active',
      'https://lemmy.ml/feeds/u/alice.xml',
    ]);
  });

  it('skips excluded non-Lemmy hosts, malformed handles, trailing-slash XML URLs, and private/loopback URLs without probing, and falls back cleanly on non-Lemmy /c/ and /u/ pages', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target = getRequestTarget(input);
      if (
        target === 'https://htmlsite.example.com/feeds/c/blog.xml?sort=Active'
      ) {
        return Promise.resolve(
          new Response('<html><body>Not a feed</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
        );
      }
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    // Excluded known non-Lemmy hosts, malformed slugs, trailing-slash direct feeds, and loopback URLs make zero probe requests
    for (const excludedUrl of [
      'https://www.reddit.com/u/alice',
      'https://reddit.com/c/something',
      'https://bsky.app/c/something',
      'https://bsky.app/u/alice',
      'https://arxiv.org/c/cs',
      'https://arxiv.org/u/alice',
      'https://news.ycombinator.com/c/something',
      'https://news.ycombinator.com/u/alice',
      'https://lemmy.world/feeds/c/selfhosted.xml?sort=Active',
      'https://lemmy.ml/feeds/u/alice.xml',
      'https://lemmy.world/c/selfhosted.xml/',
      'https://lemmy.world/u/alice.rss/',
      'https://lemmy.world/c/selfhosted@.',
      'https://lemmy.world/c/selfhosted@..',
      'https://lemmy.world/c/selfhosted@-.-',
      'https://lemmy.world/c/selfhosted@localhost',
      'https://lemmy.world/c/selfhosted@a@lemmy.world',
      'http://127.0.0.1/c/selfhosted',
    ]) {
      const res = await tryDiscoverPlatformSource({
        url: excludedUrl,
        discover: true,
        overallDeadline: AbortSignal.timeout(10_000),
        requestedUseProxy: false,
        canFallbackToProxy: false,
      });
      expect(res).toEqual({ handled: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Non-Lemmy site returning HTML for /feeds/c/...xml falls back cleanly
    const htmlFallback = await tryDiscoverPlatformSource({
      url: 'https://htmlsite.example.com/c/blog',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(htmlFallback).toEqual({ handled: false });

    // Non-Lemmy site returning 404 for /feeds/u/...xml falls back cleanly
    const notFoundFallback = await tryDiscoverPlatformSource({
      url: 'https://other.example.com/u/alice',
      discover: true,
      overallDeadline: AbortSignal.timeout(10_000),
      requestedUseProxy: false,
      canFallbackToProxy: false,
    });
    expect(notFoundFallback).toEqual({ handled: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
