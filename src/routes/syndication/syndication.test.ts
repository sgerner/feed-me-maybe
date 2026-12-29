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

  it('honors unread=1 and sort (oldest, newest, ranked) on /syndication/saved.* streams and URL builders', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { buildSyndicationUrl, buildTokensSettingsHref } =
      await import('#lib/syndication.ts');

    expect(
      buildSyndicationUrl('https://x.test', {
        stream: 'saved',
        format: 'rss',
        unread: true,
        sort: 'oldest',
        token: 'fmm_sample',
      }),
    ).toBe(
      'https://x.test/syndication/saved.rss?unread=1&sort=oldest&token=fmm_sample',
    );

    expect(
      buildSyndicationUrl('https://x.test', {
        stream: 'category',
        format: 'atom',
        category: 'Systems',
        unread: true,
        sort: 'ranked',
      }),
    ).toBe(
      'https://x.test/syndication/category.atom?category=Systems&unread=1&sort=ranked',
    );

    expect(
      buildTokensSettingsHref({
        stream: 'saved',
        format: 'rss',
        unread: true,
        sort: 'oldest',
      }),
    ).toBe('/settings/tokens?stream=saved&format=rss&unread=1&sort=oldest');

    const now = 1_710_000_000_000;
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-saved-filter',
      title: 'Saved Filter Feed',
      now,
    });

    insertTestArticle(testDb.db, {
      id: 'art-saved-oldest-unread',
      feedId,
      url: 'https://example.com/saved-1',
      title: 'Oldest Unread Saved',
      saved: 1,
      read: 0,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      combinedScore: 0.2,
      now: now - 30_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-saved-middle-read',
      feedId,
      url: 'https://example.com/saved-2',
      title: 'Middle Read Saved',
      saved: 1,
      read: 1,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      combinedScore: 0.9,
      now: now - 20_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-saved-newest-unread',
      feedId,
      url: 'https://example.com/saved-3',
      title: 'Newest Unread Saved',
      saved: 1,
      read: 0,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      combinedScore: 0.95,
      now: now - 10_000,
    });
    testDb.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(now - 30_000, 'art-saved-oldest-unread');
    testDb.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(now - 20_000, 'art-saved-middle-read');
    testDb.db
      .prepare('UPDATE articles SET saved_at = ? WHERE id = ?')
      .run(now - 10_000, 'art-saved-newest-unread');

    const { secret } = createReadToken({
      name: 'Saved Reader',
      scope: 'feeds',
    });

    // unread=1 & sort=oldest -> only unread saved items, oldest first
    const unreadOldestJsonRes = await requestSyndication(
      `/syndication/saved.json?unread=1&sort=oldest&token=${encodeURIComponent(secret)}`,
    );
    expect(unreadOldestJsonRes.status).toBe(200);
    const unreadOldestJson = (await unreadOldestJsonRes.json()) as {
      home_page_url: string;
      items: Array<{ id: string; title: string }>;
    };
    expect(unreadOldestJson.home_page_url).toBe(
      'http://localhost/saved?unread=1&sort=oldest',
    );
    expect(unreadOldestJson.items.map((item) => item.id)).toEqual([
      'art-saved-oldest-unread',
      'art-saved-newest-unread',
    ]);

    // RSS & Atom also honor unread=1 & sort=oldest without cookies
    const unreadOldestRssRes = await requestSyndication(
      `/syndication/saved.rss?unread=1&sort=oldest&token=${encodeURIComponent(secret)}`,
    );
    expect(unreadOldestRssRes.status).toBe(200);
    const rssDoc = new DOMParser().parseFromString(
      await unreadOldestRssRes.text(),
      'text/xml',
    );
    const rssTitles = Array.from(
      rssDoc.querySelectorAll('channel > item > title') as Iterable<{
        textContent: string | null;
      }>,
    ).map((el) => el.textContent);
    expect(rssTitles).toEqual(['Oldest Unread Saved', 'Newest Unread Saved']);

    const unreadOldestAtomRes = await requestSyndication(
      `/syndication/saved.atom?unread=1&sort=oldest&token=${encodeURIComponent(secret)}`,
    );
    expect(unreadOldestAtomRes.status).toBe(200);
    const atomDoc = new DOMParser().parseFromString(
      await unreadOldestAtomRes.text(),
      'text/xml',
    );
    const atomTitles = Array.from(
      atomDoc.querySelectorAll('feed > entry > title') as Iterable<{
        textContent: string | null;
      }>,
    ).map((el) => el.textContent);
    expect(atomTitles).toEqual(['Oldest Unread Saved', 'Newest Unread Saved']);

    // sort=ranked includes read items when unread=1 is not set and orders highest ranked first
    const rankedJsonRes = await requestSyndication(
      `/syndication/saved.json?sort=ranked&token=${encodeURIComponent(secret)}`,
    );
    expect(rankedJsonRes.status).toBe(200);
    const rankedJson = (await rankedJsonRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(rankedJson.items.map((item) => item.id)).toEqual([
      'art-saved-newest-unread',
      'art-saved-middle-read',
      'art-saved-oldest-unread',
    ]);

    // Default (newest) orders newest saved first including read items
    const newestJsonRes = await requestSyndication(
      `/syndication/saved.json?token=${encodeURIComponent(secret)}`,
    );
    expect(newestJsonRes.status).toBe(200);
    const newestJson = (await newestJsonRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(newestJson.items.map((item) => item.id)).toEqual([
      'art-saved-newest-unread',
      'art-saved-middle-read',
      'art-saved-oldest-unread',
    ]);
  });

  it('publishes /syndication/tag/{tag}.{rss|atom|json} with newest, oldest, ranked, unread, and limit options and returns 400 on invalid tags', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { addArticleTag } = await import('#lib/server/article-tags.ts');
    const { buildSyndicationUrl, buildTokensSettingsHref } =
      await import('#lib/syndication.ts');

    expect(
      buildSyndicationUrl('https://x.test', {
        stream: 'tag',
        format: 'rss',
        tag: 'read-later',
        unread: true,
        sort: 'oldest',
        token: 'fmm_sample',
      }),
    ).toBe(
      'https://x.test/syndication/tag/read-later.rss?unread=1&sort=oldest&token=fmm_sample',
    );

    expect(
      buildSyndicationUrl('https://x.test', {
        stream: 'saved',
        format: 'rss',
        tag: 'read-later',
        token: 'fmm_sample',
      }),
    ).toBe(
      'https://x.test/syndication/saved.rss?tag=read-later&token=fmm_sample',
    );

    expect(
      buildTokensSettingsHref({
        stream: 'tag',
        format: 'json',
        tag: 'systems',
        unread: true,
      }),
    ).toBe('/settings/tokens?stream=tag&format=json&tag=systems&unread=1');

    const now = 1_730_000_000_000;
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-tag-stream',
      title: 'Engineering Blog',
      category: 'Systems',
      now,
    });

    insertTestArticle(testDb.db, {
      id: 'art-tag-old',
      feedId,
      url: 'https://example.com/tag-old',
      title: 'Older Systems Article',
      read: 0,
      publishedAt: now - 30_000,
      fetchedAt: now - 30_000,
      combinedScore: 0.4,
      now: now - 30_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-mid-read',
      feedId,
      url: 'https://example.com/tag-mid',
      title: 'Middle Read Systems Article',
      read: 1,
      publishedAt: now - 20_000,
      fetchedAt: now - 20_000,
      combinedScore: 0.99,
      now: now - 20_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-new',
      feedId,
      url: 'https://example.com/tag-new',
      title: 'Newest Systems Article',
      read: 0,
      publishedAt: now - 10_000,
      fetchedAt: now - 10_000,
      combinedScore: 0.7,
      now: now - 10_000,
    });
    insertTestArticle(testDb.db, {
      id: 'art-other-tag',
      feedId,
      url: 'https://example.com/other',
      title: 'Unrelated Tag Article',
      read: 0,
      publishedAt: now - 5_000,
      fetchedAt: now - 5_000,
      now: now - 5_000,
    });

    addArticleTag('art-tag-old', 'Systems', testDb.db, now - 30_000);
    addArticleTag('art-tag-mid-read', 'systems', testDb.db, now - 20_000);
    addArticleTag('art-tag-new', 'Systems', testDb.db, now - 10_000);
    addArticleTag('art-other-tag', 'design', testDb.db, now - 5_000);

    const { secret } = createReadToken({
      name: 'Tag Reader',
      scope: 'feeds',
    });

    // RSS, Atom, JSON Feed — default newest first, case-insensitive tag match
    const tagRssRes = await requestSyndication(
      `/syndication/tag/systems.rss?token=${encodeURIComponent(secret)}`,
    );
    expect(tagRssRes.status).toBe(200);
    expect(tagRssRes.headers.get('Content-Type')).toBe(
      'application/rss+xml; charset=utf-8',
    );
    expect(tagRssRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(tagRssRes.headers.get('Referrer-Policy')).toBe('no-referrer');
    const tagRssText = await tagRssRes.text();
    expect(tagRssText).not.toContain(secret);
    const rssDoc = new DOMParser().parseFromString(tagRssText, 'text/xml');
    expect(rssDoc.querySelector('channel > title')?.textContent).toBe(
      'Feed Me Maybe · #systems',
    );
    const rssTitles = Array.from(
      rssDoc.querySelectorAll('channel > item > title') as Iterable<{
        textContent: string | null;
      }>,
    ).map((el) => el.textContent);
    expect(rssTitles).toEqual([
      'Newest Systems Article',
      'Middle Read Systems Article',
      'Older Systems Article',
    ]);

    const tagAtomRes = await requestSyndication(
      `/syndication/tag/Systems.atom?token=${encodeURIComponent(secret)}`,
    );
    expect(tagAtomRes.status).toBe(200);
    const atomDoc = new DOMParser().parseFromString(
      await tagAtomRes.text(),
      'text/xml',
    );
    expect(atomDoc.querySelector('feed > title')?.textContent).toBe(
      'Feed Me Maybe · #Systems',
    );
    expect(atomDoc.querySelectorAll('feed > entry')).toHaveLength(3);

    const tagJsonRes = await requestSyndication(
      `/syndication/tag/systems.json?token=${encodeURIComponent(secret)}`,
    );
    expect(tagJsonRes.status).toBe(200);
    const tagJson = (await tagJsonRes.json()) as {
      title: string;
      home_page_url: string;
      feed_url: string;
      items: Array<{ id: string }>;
    };
    expect(tagJson.title).toBe('Feed Me Maybe · #systems');
    expect(tagJson.home_page_url).toBe(
      'http://localhost/search?q=tag%3Asystems',
    );
    expect(tagJson.feed_url).toBe(
      'http://localhost/syndication/tag/systems.json',
    );
    expect(tagJson.items.map((item) => item.id)).toEqual([
      'art-tag-new',
      'art-tag-mid-read',
      'art-tag-old',
    ]);

    // Supports /syndication/tag.{format}?tag=... and /syndication/tags/{tag}.{format}
    const queryTagRes = await requestSyndication(
      `/syndication/tag.json?tag=systems&unread=1&sort=oldest&token=${encodeURIComponent(secret)}`,
    );
    expect(queryTagRes.status).toBe(200);
    const queryTagJson = (await queryTagRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(queryTagJson.items.map((item) => item.id)).toEqual([
      'art-tag-old',
      'art-tag-new',
    ]);

    const pluralRankedRes = await requestSyndication(
      `/syndication/tags/systems.json?sort=ranked&limit=2&token=${encodeURIComponent(secret)}`,
    );
    expect(pluralRankedRes.status).toBe(200);
    const pluralRankedJson = (await pluralRankedRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(pluralRankedJson.items.map((item) => item.id)).toEqual([
      'art-tag-mid-read',
      'art-tag-new',
    ]);

    // Missing, empty, whitespace-only, or overlong tags return HTTP 400
    for (const badPath of [
      `/syndication/tag.rss?token=${encodeURIComponent(secret)}`,
      `/syndication/tag.json?tag=&token=${encodeURIComponent(secret)}`,
      `/syndication/tag.json?tag=%20%20&token=${encodeURIComponent(secret)}`,
      `/syndication/tag/.rss?token=${encodeURIComponent(secret)}`,
      `/syndication/tag/${'a'.repeat(51)}.rss?token=${encodeURIComponent(secret)}`,
    ]) {
      const badRes = await requestSyndication(badPath);
      expect(badRes.status).toBe(400);
    }
  });

  it('filters /syndication/saved.* by ?tag=, exports personal tags across all streams without duplicates, and invalidates ETag on tag edits', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { addArticleTag, removeArticleTag } =
      await import('#lib/server/article-tags.ts');

    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-personal-tags',
      title: 'Distributed Systems Weekly',
      category: 'Systems',
      now,
    });

    insertTestArticle(testDb.db, {
      id: 'art-tagged-saved',
      feedId,
      url: 'https://example.com/tagged-saved',
      title: 'Tagged Saved Consensus Deep Dive',
      summary: 'Detailed consensus notes.',
      categories: JSON.stringify(['systems', 'Databases']),
      saved: 1,
      publishedAt: now - 3_600_000,
      fetchedAt: now - 1_800_000,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-untagged-saved',
      feedId,
      url: 'https://example.com/untagged-saved',
      title: 'Untagged Saved Article',
      summary: 'Another saved bookmark.',
      saved: 1,
      publishedAt: now - 7_200_000,
      fetchedAt: now - 7_200_000,
      now,
    });

    // Personal tags include a case-variant of feedCategory/upstream ('Systems' / 'systems')
    addArticleTag('art-tagged-saved', 'Read-Later', testDb.db, now - 2_000);
    addArticleTag('art-tagged-saved', 'systems', testDb.db, now - 1_000);

    const { secret } = createReadToken({
      name: 'Tag Export Reader',
      scope: 'feeds',
    });

    // 1. Saved stream filtered by ?tag= returns only matching saved article & updates metadata
    const savedTagJsonRes = await requestSyndication(
      `/syndication/saved.json?tag=read-later&token=${encodeURIComponent(secret)}`,
    );
    expect(savedTagJsonRes.status).toBe(200);
    const savedTagEtag = savedTagJsonRes.headers.get('ETag');
    expect(savedTagEtag).toMatch(/^"[0-9a-f]{32}"$/);

    const savedTagJson = (await savedTagJsonRes.json()) as {
      title: string;
      home_page_url: string;
      items: Array<{ id: string; tags?: string[] }>;
    };
    expect(savedTagJson.title).toBe(
      'Feed Me Maybe · Saved Articles (#read-later)',
    );
    expect(savedTagJson.home_page_url).toBe(
      'http://localhost/saved?tag=read-later',
    );
    expect(savedTagJson.items.map((item) => item.id)).toEqual([
      'art-tagged-saved',
    ]);
    // Personal tags come first and deduplicate case-insensitively against feed/upstream categories
    expect(savedTagJson.items[0]?.tags).toEqual([
      'Read-Later',
      'systems',
      'Databases',
      'Distributed Systems Weekly',
    ]);

    // Invalid overlong ?tag= on saved returns 400
    const badSavedTagRes = await requestSyndication(
      `/syndication/saved.rss?tag=${'x'.repeat(51)}&token=${encodeURIComponent(secret)}`,
    );
    expect(badSavedTagRes.status).toBe(400);

    // 2. RSS <category> and Atom <category term="..."> include personal tags without duplicates
    const savedTagRssRes = await requestSyndication(
      `/syndication/saved.rss?tag=read-later&token=${encodeURIComponent(secret)}`,
    );
    expect(savedTagRssRes.status).toBe(200);
    const rssDoc = new DOMParser().parseFromString(
      await savedTagRssRes.text(),
      'text/xml',
    );
    expect(rssDoc.querySelector('channel > title')?.textContent).toBe(
      'Feed Me Maybe · Saved Articles (#read-later)',
    );
    const rssCategories = Array.from(
      rssDoc.querySelectorAll('channel > item > category') as Iterable<{
        textContent: string | null;
      }>,
    ).map((el) => el.textContent);
    expect(rssCategories).toEqual([
      'Read-Later',
      'systems',
      'Databases',
      'Distributed Systems Weekly',
    ]);

    const savedTagAtomRes = await requestSyndication(
      `/syndication/saved.atom?tag=read-later&token=${encodeURIComponent(secret)}`,
    );
    expect(savedTagAtomRes.status).toBe(200);
    const atomDoc = new DOMParser().parseFromString(
      await savedTagAtomRes.text(),
      'text/xml',
    );
    const atomTerms = Array.from(
      atomDoc.querySelectorAll('feed > entry > category') as Iterable<{
        getAttribute(name: string): string | null;
      }>,
    ).map((el) => el.getAttribute('term'));
    expect(atomTerms).toEqual([
      'Read-Later',
      'systems',
      'Databases',
      'Distributed Systems Weekly',
    ]);

    // 3. Personal tags also appear on category, search, and briefing streams
    for (const path of [
      `/syndication/category.json?category=Systems&token=${encodeURIComponent(secret)}`,
      `/syndication/search.json?q=Consensus&token=${encodeURIComponent(secret)}`,
      `/syndication/briefing.json?days=7&token=${encodeURIComponent(secret)}`,
    ]) {
      const res = await requestSyndication(path);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: Array<{ id: string; tags?: string[] }>;
      };
      const target = body.items.find((item) => item.id === 'art-tagged-saved');
      expect(target).toBeDefined();
      expect(target?.tags?.slice(0, 2)).toEqual(['Read-Later', 'systems']);
      const lowerSet = new Set(target?.tags?.map((t) => t.toLowerCase()));
      expect(lowerSet.size).toBe(target?.tags?.length);
    }

    // 4. Modifying personal tags invalidates ETag
    addArticleTag('art-tagged-saved', 'architecture', testDb.db, now);
    const afterAddRes = await requestSyndication(
      `/syndication/saved.json?tag=read-later&token=${encodeURIComponent(secret)}`,
      { headers: { 'If-None-Match': savedTagEtag! } },
    );
    expect(afterAddRes.status).toBe(200);
    const afterAddEtag = afterAddRes.headers.get('ETag');
    expect(afterAddEtag).not.toBe(savedTagEtag);
    const afterAddJson = (await afterAddRes.json()) as {
      items: Array<{ tags?: string[] }>;
    };
    expect(afterAddJson.items[0]?.tags).toContain('architecture');

    removeArticleTag('art-tagged-saved', 'architecture', testDb.db);
    const afterRemoveRes = await requestSyndication(
      `/syndication/saved.json?tag=read-later&token=${encodeURIComponent(secret)}`,
      { headers: { 'If-None-Match': afterAddEtag! } },
    );
    expect(afterRemoveRes.status).toBe(200);
    expect(afterRemoveRes.headers.get('ETag')).toBe(savedTagEtag);
  });

  it('excludes hidden, rejected, thumbs-down, cleared, snoozed, and disabled-feed articles from /syndication/tag/*', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { addArticleTag } = await import('#lib/server/article-tags.ts');

    const now = Date.now();
    const enabledFeed = insertTestFeed(testDb.db, {
      id: 'feed-tag-visible',
      title: 'Visible Feed',
      enabled: 1,
      now,
    });
    const disabledFeed = insertTestFeed(testDb.db, {
      id: 'feed-tag-disabled',
      title: 'Disabled Feed',
      enabled: 0,
      now,
    });

    insertTestArticle(testDb.db, {
      id: 'art-tag-visible',
      feedId: enabledFeed,
      title: 'Visible Tagged Story',
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-expired-snooze',
      feedId: enabledFeed,
      title: 'Expired Snooze Tagged Story',
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      now,
    });
    testDb.db
      .prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?')
      .run(now - 60_000, 'art-tag-expired-snooze');

    insertTestArticle(testDb.db, {
      id: 'art-tag-hidden',
      feedId: enabledFeed,
      title: 'Hidden Tagged Story',
      hidden: 1,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-rejected',
      feedId: enabledFeed,
      title: 'Rejected Tagged Story',
      rejected: 1,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-thumbs-down',
      feedId: enabledFeed,
      title: 'Thumbs Down Tagged Story',
      thumbsDown: 1,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-cleared',
      feedId: enabledFeed,
      title: 'Cleared Tagged Story',
      clearedAt: now - 5_000,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-tag-snoozed',
      feedId: enabledFeed,
      title: 'Snoozed Tagged Story',
      now,
    });
    testDb.db
      .prepare('UPDATE articles SET snoozed_until = ? WHERE id = ?')
      .run(now + 3_600_000, 'art-tag-snoozed');

    insertTestArticle(testDb.db, {
      id: 'art-tag-disabled-feed',
      feedId: disabledFeed,
      title: 'Disabled Feed Tagged Story',
      now,
    });

    for (const id of [
      'art-tag-visible',
      'art-tag-expired-snooze',
      'art-tag-hidden',
      'art-tag-rejected',
      'art-tag-thumbs-down',
      'art-tag-cleared',
      'art-tag-snoozed',
      'art-tag-disabled-feed',
    ]) {
      addArticleTag(id, 'curated', testDb.db, now);
    }

    const { secret } = createReadToken({
      name: 'Tag Visibility Reader',
      scope: 'feeds',
    });

    for (const querySuffix of ['', '&sort=ranked', '&unread=1']) {
      const res = await requestSyndication(
        `/syndication/tag/curated.json?token=${encodeURIComponent(secret)}${querySuffix}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: Array<{ id: string }>;
      };
      expect(body.items.map((item) => item.id)).toEqual([
        'art-tag-visible',
        'art-tag-expired-snooze',
      ]);
    }
  });

  it('round-trips slash tags through buildSyndicationUrl and resolveSyndicationFeed, and escapes quoted/special tags for parseSearchQuery and XML', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const { addArticleTag } = await import('#lib/server/article-tags.ts');
    const { buildSyndicationUrl } = await import('#lib/syndication.ts');
    const { parseSyndicationRoute, resolveSyndicationFeed } =
      await import('#lib/server/syndication.ts');
    const { parseSearchQuery } = await import('#lib/search-query.ts');

    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-special-tags',
      title: 'Special Tags Feed',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-slash-tag',
      feedId,
      title: 'AI/ML Systems Paper',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-quoted-tag',
      feedId,
      title: 'Quoted Tag Story',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-backslash-tag',
      feedId,
      title: 'Backslash Tag Story',
      now,
    });

    const slashTag = 'ai/ml';
    const quotedTag = 'deep "dive" & <xml>';
    const backslashTag = 'ops\\note';
    addArticleTag('art-slash-tag', slashTag, testDb.db, now);
    addArticleTag('art-quoted-tag', quotedTag, testDb.db, now);
    addArticleTag('art-backslash-tag', backslashTag, testDb.db, now);

    const { secret } = createReadToken({
      name: 'Special Tag Reader',
      scope: 'feeds',
    });

    // Slash tags use query-string form so reverse proxies and path routing never 404
    const slashUrlStr = buildSyndicationUrl('http://localhost', {
      stream: 'tag',
      format: 'json',
      tag: slashTag,
      token: secret,
    });
    expect(slashUrlStr).toBe(
      `http://localhost/syndication/tag.json?tag=ai%2Fml&token=${encodeURIComponent(secret)}`,
    );

    const slashUrl = new URL(slashUrlStr);
    const parsedSlashRoute = parseSyndicationRoute(
      decodeURIComponent(slashUrl.pathname.slice('/syndication/'.length)),
      slashUrl,
    );
    const slashFeed = await resolveSyndicationFeed(parsedSlashRoute, slashUrl);
    expect(slashFeed.title).toBe('Feed Me Maybe · #ai/ml');
    expect(slashFeed.items.map((item) => item.id)).toEqual(['art-slash-tag']);

    const slashHttpRes = await requestSyndication(
      `${slashUrl.pathname}${slashUrl.search}`,
    );
    expect(slashHttpRes.status).toBe(200);
    const slashHttpJson = (await slashHttpRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(slashHttpJson.items.map((item) => item.id)).toEqual([
      'art-slash-tag',
    ]);

    // Backslash tags also use query-string form and parse back cleanly
    const backslashUrlStr = buildSyndicationUrl('http://localhost', {
      stream: 'tag',
      format: 'json',
      tag: backslashTag,
      token: secret,
    });
    expect(backslashUrlStr).toBe(
      `http://localhost/syndication/tag.json?tag=ops%5Cnote&token=${encodeURIComponent(secret)}`,
    );
    const backslashUrl = new URL(backslashUrlStr);
    const backslashFeed = await resolveSyndicationFeed(
      parseSyndicationRoute(
        decodeURIComponent(backslashUrl.pathname.slice('/syndication/'.length)),
        backslashUrl,
      ),
      backslashUrl,
    );
    expect(backslashFeed.items.map((item) => item.id)).toEqual([
      'art-backslash-tag',
    ]);
    const backslashHomeQ = new URL(backslashFeed.homePageUrl).searchParams.get(
      'q',
    );
    expect(backslashHomeQ).toBeTruthy();
    expect(parseSearchQuery(backslashHomeQ!).filters.tags).toEqual([
      backslashTag,
    ]);

    // Tags with quotes and XML characters round-trip through parseSearchQuery and XML escaping
    const quotedUrlStr = buildSyndicationUrl('http://localhost', {
      stream: 'tag',
      format: 'rss',
      tag: quotedTag,
      token: secret,
    });
    const quotedUrl = new URL(quotedUrlStr);
    const quotedFeed = await resolveSyndicationFeed(
      parseSyndicationRoute(
        decodeURIComponent(quotedUrl.pathname.slice('/syndication/'.length)),
        quotedUrl,
      ),
      quotedUrl,
    );
    expect(quotedFeed.items.map((item) => item.id)).toEqual(['art-quoted-tag']);
    const quotedHomeQ = new URL(quotedFeed.homePageUrl).searchParams.get('q');
    expect(quotedHomeQ).toBe('tag:"deep ""dive"" & <xml>"');
    expect(parseSearchQuery(quotedHomeQ!).filters.tags).toEqual([quotedTag]);

    const quotedRssRes = await requestSyndication(
      `${quotedUrl.pathname}${quotedUrl.search}`,
    );
    expect(quotedRssRes.status).toBe(200);
    const quotedRssXml = await quotedRssRes.text();
    expect(quotedRssXml).toContain(
      '<category>deep &quot;dive&quot; &amp; &lt;xml&gt;</category>',
    );
    const quotedRssDoc = new DOMParser().parseFromString(
      quotedRssXml,
      'text/xml',
    );
    const rssCategories = Array.from(
      quotedRssDoc.querySelectorAll('channel > item > category') as Iterable<{
        textContent: string | null;
      }>,
    ).map((el) => el.textContent);
    expect(rssCategories).toContain(quotedTag);

    const quotedAtomUrl = new URL(
      buildSyndicationUrl('http://localhost', {
        stream: 'tag',
        format: 'atom',
        tag: quotedTag,
        token: secret,
      }),
    );
    const quotedAtomRes = await requestSyndication(
      `${quotedAtomUrl.pathname}${quotedAtomUrl.search}`,
    );
    expect(quotedAtomRes.status).toBe(200);
    const quotedAtomXml = await quotedAtomRes.text();
    expect(quotedAtomXml).toContain(
      '<category term="deep &quot;dive&quot; &amp; &lt;xml&gt;" />',
    );
    const quotedAtomDoc = new DOMParser().parseFromString(
      quotedAtomXml,
      'text/xml',
    );
    const atomCategories = Array.from(
      quotedAtomDoc.querySelectorAll('feed > entry > category') as Iterable<{
        getAttribute(name: string): string | null;
      }>,
    );
    expect(atomCategories).toHaveLength(2);
    expect(atomCategories[0]?.getAttribute('term')).toContain('deep "dive"');
  });

  it('filters syndicated search streams with has:, -has:, and minutes: operators and rejects invalid syntax', async () => {
    const { createReadToken } = await import('#lib/server/auth/tokens.ts');
    const now = Date.now();
    const feedId = 'feed-synd-operators';
    insertTestFeed(testDb.db, {
      id: feedId,
      url: 'https://example.com/synd-ops.xml',
      title: 'Operator Feed',
      category: 'tech',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-audio-quick',
      feedId,
      url: 'https://example.com/audio-quick',
      title: 'Quick Audio Dispatch',
      publishedAt: now - 1_000,
      fetchedAt: now - 1_000,
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-video-long',
      feedId,
      url: 'https://example.com/video-long',
      title: 'Long Video Keynote',
      publishedAt: now - 2_000,
      fetchedAt: now - 2_000,
      now,
    });
    testDb.db
      .prepare(
        `UPDATE articles
         SET enclosure_kind = 'audio',
             note = 'Listen on commute',
             reading_time_minutes = 7
         WHERE id = ?`,
      )
      .run('art-audio-quick');
    testDb.db
      .prepare(
        `UPDATE articles
         SET enclosure_kind = 'video',
             reading_time_minutes = 40
         WHERE id = ?`,
      )
      .run('art-video-long');

    const { secret } = createReadToken({
      name: 'Search Operator Reader',
      scope: 'feeds',
    });

    const audioRes = await requestSyndication(
      `/syndication/search.json?q=${encodeURIComponent('has:audio minutes:<=10')}&token=${encodeURIComponent(secret)}`,
    );
    expect(audioRes.status).toBe(200);
    const audioJson = (await audioRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(audioJson.items.map((item) => item.id)).toEqual(['art-audio-quick']);

    const excludeVideoRes = await requestSyndication(
      `/syndication/search.json?q=${encodeURIComponent('-has:video has:notes')}&token=${encodeURIComponent(secret)}`,
    );
    expect(excludeVideoRes.status).toBe(200);
    const excludeVideoJson = (await excludeVideoRes.json()) as {
      items: Array<{ id: string }>;
    };
    expect(excludeVideoJson.items.map((item) => item.id)).toEqual([
      'art-audio-quick',
    ]);

    const invalidRes = await requestSyndication(
      `/syndication/search.json?q=${encodeURIComponent('minutes:20..5')}&token=${encodeURIComponent(secret)}`,
    );
    expect(invalidRes.status).toBe(400);
  });
});
