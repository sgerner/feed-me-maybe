import { DOMParser } from 'linkedom';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { stringifySetCookie } from 'cookie';
import {
  createTestDb,
  insertTestArticle,
  insertTestFeed,
  type TestDbHandle,
} from '#lib/server/db/test-db.ts';

vi.mock('$app/env', () => ({
  building: true,
  dev: true,
}));

function createMockCookies() {
  return {
    get() {
      return undefined;
    },
    set() {},
    delete() {},
    serialize(
      name: string,
      value: string,
      options: Record<string, unknown> = {},
    ) {
      return stringifySetCookie({
        name,
        value,
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        ...options,
      } as Parameters<typeof stringifySetCookie>[0]);
    },
  };
}

describe('outbound syndication feeds (RSS 2.0, Atom 1.0, JSON Feed 1.1) and conditional caching', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-syndication-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  async function requestSyndication(
    pathWithQuery: string,
    options: {
      method?: 'GET' | 'HEAD';
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const { handle } = await import('../../hooks.server');
    const route = await import('./[...stream]/+server');
    const url = new URL(`http://localhost${pathWithQuery}`);
    const method = options.method ?? 'GET';
    const request = new Request(url, {
      method,
      headers: options.headers,
    });
    const prefix = '/syndication/';
    const rawStream = decodeURIComponent(url.pathname.slice(prefix.length));

    return handle({
      event: {
        cookies: createMockCookies(),
        locals: {},
        params: { stream: rawStream },
        request,
        url,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async (resolvedEvent) => {
        const handler = method === 'HEAD' ? route.HEAD : route.GET;
        return handler({
          ...(resolvedEvent as object),
          params: { stream: rawStream },
        } as never);
      },
    });
  }

  it('publishes valid RSS 2.0, Atom 1.0, and JSON Feed 1.1 across saved, category, saved search, and briefing streams while redacting ?token=', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { createSavedSearch } = await import('#lib/server/saved-searches.ts');

    const now = 1_710_000_000_000;
    const systemsFeed = insertTestFeed(testDb.db, {
      id: 'feed-systems',
      title: 'Systems Journal',
      category: 'Systems',
      now,
    });
    const designFeed = insertTestFeed(testDb.db, {
      id: 'feed-design',
      title: 'Design Notes',
      category: 'Design',
      now,
    });

    insertTestArticle(testDb.db, {
      id: 'art-sys-1',
      feedId: systemsFeed,
      url: 'https://systems.example/raft-notes',
      externalUrl: 'https://github.com/example/raft',
      title: 'Raft Consensus & Linearizability',
      author: 'Ada Lovelace',
      summary: 'Consensus safety properties & quorum intersection.',
      content:
        '<p>Full <strong>Raft</strong> consensus safety proof.</p><script>alert(1)</script>',
      saved: 1,
      publishedAt: now - 5_000,
      fetchedAt: now - 2_000,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-des-1',
      feedId: designFeed,
      url: 'https://design.example/typography',
      title: 'Fluid Optical Typography',
      author: 'Grace Hopper',
      summary: ' variable font sizing scales.',
      content: '<p>Optical sizing details for long-form reading.</p>',
      saved: 0,
      publishedAt: now - 10_000,
      fetchedAt: now - 8_000,
      now,
    });

    const savedSearch = createSavedSearch({
      name: 'Raft Papers',
      query: 'Raft',
      sort: 'relevance',
    });

    const { secret } = createReadToken({
      name: 'Feedbin Downstream',
      scope: 'feeds',
    });

    // 1. Saved Articles — RSS 2.0, Atom 1.0, JSON Feed 1.1
    const savedRssRes = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
    );
    expect(savedRssRes.status).toBe(200);
    expect(savedRssRes.headers.get('Content-Type')).toBe(
      'application/rss+xml; charset=utf-8',
    );
    expect(savedRssRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(savedRssRes.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(savedRssRes.headers.getSetCookie()).toEqual([]);

    const savedRssText = await savedRssRes.text();
    expect(savedRssText).not.toContain(secret);
    expect(savedRssText).not.toContain('<script');
    const rssDoc = new DOMParser().parseFromString(savedRssText, 'text/xml');
    expect(rssDoc.querySelector('rss')?.getAttribute('version')).toBe('2.0');
    expect(rssDoc.querySelector('channel > title')?.textContent).toContain(
      'Saved Articles',
    );
    const rssItems = rssDoc.querySelectorAll('channel > item');
    expect(rssItems).toHaveLength(1);
    expect(rssItems[0]?.querySelector('title')?.textContent).toBe(
      'Raft Consensus & Linearizability',
    );
    expect(rssItems[0]?.querySelector('link')?.textContent).toBe(
      'https://systems.example/raft-notes',
    );

    const savedAtomRes = await requestSyndication(
      `/syndication/saved.atom?token=${encodeURIComponent(secret)}`,
    );
    expect(savedAtomRes.status).toBe(200);
    expect(savedAtomRes.headers.get('Content-Type')).toBe(
      'application/atom+xml; charset=utf-8',
    );
    const savedAtomText = await savedAtomRes.text();
    expect(savedAtomText).not.toContain(secret);
    const atomDoc = new DOMParser().parseFromString(savedAtomText, 'text/xml');
    expect(atomDoc.querySelector('feed > title')?.textContent).toContain(
      'Saved Articles',
    );
    const atomEntries = atomDoc.querySelectorAll('feed > entry');
    expect(atomEntries).toHaveLength(1);
    expect(atomEntries[0]?.querySelector('id')?.textContent).toBe(
      'urn:feed-me-maybe:article:art-sys-1',
    );
    expect(atomEntries[0]?.querySelector('title')?.textContent).toBe(
      'Raft Consensus & Linearizability',
    );

    const savedJsonRes = await requestSyndication(
      `/syndication/saved.json?token=${encodeURIComponent(secret)}`,
    );
    expect(savedJsonRes.status).toBe(200);
    expect(savedJsonRes.headers.get('Content-Type')).toBe(
      'application/feed+json; charset=utf-8',
    );
    const savedJsonBody = (await savedJsonRes.json()) as {
      version: string;
      title: string;
      feed_url: string;
      items: Array<{
        id: string;
        url: string;
        external_url?: string;
        title: string;
        content_html: string;
      }>;
    };
    expect(savedJsonBody.version).toBe('https://jsonfeed.org/version/1.1');
    expect(savedJsonBody.feed_url).toBe(
      'http://localhost/syndication/saved.json',
    );
    expect(savedJsonBody.items).toHaveLength(1);
    expect(savedJsonBody.items[0]).toMatchObject({
      id: 'art-sys-1',
      url: 'https://systems.example/raft-notes',
      external_url: 'https://github.com/example/raft',
      title: 'Raft Consensus & Linearizability',
    });
    expect(savedJsonBody.items[0]?.content_html).not.toContain('<script');

    // 2. Category stream
    const categoryJsonRes = await requestSyndication(
      `/syndication/category.json?category=Design&token=${encodeURIComponent(secret)}`,
    );
    expect(categoryJsonRes.status).toBe(200);
    const categoryJson = (await categoryJsonRes.json()) as {
      title: string;
      items: Array<{ title: string }>;
    };
    expect(categoryJson.title).toBe('Feed Me Maybe · Design');
    expect(categoryJson.items.map((item) => item.title)).toEqual([
      'Fluid Optical Typography',
    ]);

    // 3. Saved Search stream (by ID and by ad-hoc query)
    const searchByIdAtomRes = await requestSyndication(
      `/syndication/search/${encodeURIComponent(savedSearch.id)}.atom`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    expect(searchByIdAtomRes.status).toBe(200);
    const searchByIdAtomText = await searchByIdAtomRes.text();
    expect(searchByIdAtomText).toContain('Feed Me Maybe · Raft Papers');
    expect(searchByIdAtomText).toContain(
      'Raft Consensus &amp; Linearizability',
    );
    expect(searchByIdAtomText).not.toContain('Fluid Optical Typography');

    const searchByQueryJsonRes = await requestSyndication(
      '/syndication/search.json?q=Typography&sort=recent',
      { headers: { 'X-Auth-Token': secret } },
    );
    expect(searchByQueryJsonRes.status).toBe(200);
    const searchByQueryJson = (await searchByQueryJsonRes.json()) as {
      items: Array<{ title: string }>;
    };
    expect(searchByQueryJson.items.map((item) => item.title)).toEqual([
      'Fluid Optical Typography',
    ]);

    // 4. Weekly Digest / Briefing stream
    const realNow = Date.now();
    insertTestArticle(testDb.db, {
      id: 'art-briefing-recent',
      feedId: systemsFeed,
      url: 'https://systems.example/recent-briefing',
      title: 'Weekly Briefing Highlight',
      summary: 'Recent top ranked item.',
      publishedAt: realNow - 3_600_000,
      fetchedAt: realNow - 1_800_000,
      now: realNow,
    });

    for (const ext of ['rss', 'atom', 'json'] as const) {
      const briefingRes = await requestSyndication(
        `/syndication/briefing.${ext}?days=7&token=${encodeURIComponent(secret)}`,
      );
      expect(briefingRes.status).toBe(200);
      const body = await briefingRes.text();
      expect(body).toContain('Weekly Briefing Highlight');
      expect(body).not.toContain(secret);
    }
  });

  it('emits ETag and Last-Modified headers, returns 304 Not Modified when unchanged, updates on item changes, and returns 401 immediately upon revocation', async () => {
    const { createReadToken, revokeReadToken } =
      await import('#lib/server/auth/tokens.ts');
    const articlesRoute = await import('../api/articles/+server');
    const { handle } = await import('../../hooks.server');

    const now = 1_720_000_000_000;
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-cond',
      title: 'Conditional Feed',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-cond-1',
      feedId,
      url: 'https://example.com/cond-1',
      title: 'Initial Saved Item',
      saved: 1,
      publishedAt: now,
      fetchedAt: now,
      now,
    });

    const { token, secret } = createReadToken({
      name: 'Revocable Reader',
      scope: 'api',
    });

    const firstRes = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
    );
    expect(firstRes.status).toBe(200);
    const etag = firstRes.headers.get('ETag');
    const lastModified = firstRes.headers.get('Last-Modified');
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(lastModified).toBeTruthy();

    // Conditional If-None-Match -> 304 Not Modified with empty body
    const notModifiedByEtag = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
      { headers: { 'If-None-Match': etag! } },
    );
    expect(notModifiedByEtag.status).toBe(304);
    expect(notModifiedByEtag.headers.get('ETag')).toBe(etag);
    expect(notModifiedByEtag.headers.get('Last-Modified')).toBe(lastModified);
    expect(notModifiedByEtag.headers.get('Cache-Control')).toBe(
      'private, no-store',
    );
    expect(await notModifiedByEtag.text()).toBe('');

    // Conditional If-Modified-Since -> 304 Not Modified
    const notModifiedByDate = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
      { headers: { 'If-Modified-Since': lastModified! } },
    );
    expect(notModifiedByDate.status).toBe(304);

    // HEAD request also emits matching ETag & Last-Modified with empty body
    const headRes = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
      { method: 'HEAD' },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('ETag')).toBe(etag);
    expect(await headRes.text()).toBe('');

    // Mutate saved stream -> ETag changes and If-None-Match returns 200 with updated feed
    insertTestArticle(testDb.db, {
      id: 'art-cond-2',
      feedId,
      url: 'https://example.com/cond-2',
      title: 'Newly Saved Item',
      saved: 1,
      publishedAt: now + 5_000,
      fetchedAt: now + 5_000,
      now: now + 5_000,
    });

    const changedRes = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
      { headers: { 'If-None-Match': etag! } },
    );
    expect(changedRes.status).toBe(200);
    const updatedEtag = changedRes.headers.get('ETag');
    expect(updatedEtag).not.toBe(etag);
    expect(await changedRes.text()).toContain('Newly Saved Item');

    // Revoke token -> repeat syndication feed AND JSON API requests immediately return 401
    expect(revokeReadToken(token.id)).toBe(true);

    const revokedFeedRes = await requestSyndication(
      `/syndication/saved.rss?token=${encodeURIComponent(secret)}`,
    );
    expect(revokedFeedRes.status).toBe(401);

    const apiUrl = new URL('http://localhost/api/articles?saved=1');
    const revokedApiRes = await handle({
      event: {
        cookies: createMockCookies(),
        locals: {},
        request: new Request(apiUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${secret}` },
        }),
        url: apiUrl,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async (ev) => articlesRoute.GET(ev as never),
    });
    expect(revokedApiRes.status).toBe(401);
  });
});
