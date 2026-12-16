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
