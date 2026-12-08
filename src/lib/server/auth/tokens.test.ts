import crypto from 'node:crypto';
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

function createMockCookies(initialCookies: Record<string, string> = {}) {
  const jar = new Map<string, string>(Object.entries(initialCookies));
  return {
    get(name: string) {
      return jar.get(name);
    },
    set(name: string, value: string, options?: Record<string, unknown>) {
      if (options?.maxAge === 0) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    },
    delete(name: string) {
      jar.delete(name);
    },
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

describe('read tokens storage, validation, and hooks.server enforcement', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-read-tokens-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('stores only SHA-256 digest and short prefix, updates lastUsedAt, and deletes digest immediately upon revocation', async () => {
    const {
      createReadToken,
      listReadTokens,
      revokeReadToken,
      validateReadToken,
    } = await import('./tokens');

    const createdAt = 1_700_000_000_000;
    const { token, secret } = createReadToken({
      name: 'NetNewsWire iOS',
      scope: 'feeds',
      nowMs: createdAt,
    });

    expect(secret.startsWith('fmm_')).toBe(true);
    expect(secret.length).toBeGreaterThan(24);
    expect(token).toEqual({
      id: expect.any(String),
      userId: 'admin',
      name: 'NetNewsWire iOS',
      tokenPrefix: secret.slice(0, 12),
      scope: 'feeds',
      lastUsedAt: null,
      createdAt,
    });

    const rawRow = testDb.db
      .prepare('SELECT * FROM read_tokens WHERE id = ?')
      .get(token.id) as Record<string, unknown>;
    expect(rawRow.user_id).toBe('admin');
    expect(rawRow.token_prefix).toBe(secret.slice(0, 12));
    expect(rawRow.token_hash).toBe(
      crypto.createHash('sha256').update(secret, 'utf8').digest('hex'),
    );
    expect(JSON.stringify(rawRow)).not.toContain(secret);

    const listedBefore = listReadTokens();
    expect(listedBefore).toHaveLength(1);
    expect(listedBefore[0]?.lastUsedAt).toBeNull();
    expect(JSON.stringify(listedBefore)).not.toContain(secret);

    const usedAt = createdAt + 45_000;
    const validated = validateReadToken(secret, {
      source: 'query',
      nowMs: usedAt,
      db: testDb.db,
    });
    expect(validated).toMatchObject({
      id: token.id,
      scope: 'feeds',
      source: 'query',
      lastUsedAt: usedAt,
    });
    expect(listReadTokens()[0]?.lastUsedAt).toBe(usedAt);

    // Wrong secret with same prefix is rejected
    const tampered = `${secret.slice(0, -2)}ZZ`;
    expect(
      validateReadToken(tampered, { source: 'bearer', db: testDb.db }),
    ).toBeNull();

    // Revoking deletes the digest immediately
    expect(revokeReadToken(token.id)).toBe(true);
    expect(revokeReadToken(token.id)).toBe(false);
    expect(listReadTokens()).toEqual([]);
    expect(
      validateReadToken(secret, { source: 'bearer', db: testDb.db }),
    ).toBeNull();
  });

  it('authenticates GET and HEAD on allowlisted read API routes via Bearer and X-Auth-Token with zero session cookies', async () => {
    const { createReadToken } = await import('./tokens');
    const { handle } = await import('../../../hooks.server');
    const articlesRoute = await import('../../../routes/api/articles/+server');
    const searchRoute = await import('../../../routes/api/search/+server');
    const searchesRoute = await import('../../../routes/api/searches/+server');
    const digestRoute = await import('../../../routes/api/digest/+server');
    const { createSavedSearch } = await import('#lib/server/saved-searches.ts');

    const now = Date.now();
    const feedId = insertTestFeed(testDb.db, {
      id: 'feed-api',
      title: 'Kernel Weekly',
      category: 'Systems',
      now,
    });
    insertTestArticle(testDb.db, {
      id: 'art-api-1',
      feedId,
      title: 'SQLite WAL Internals',
      summary: 'Deep dive into write-ahead logging.',
      saved: 1,
      now,
    });
    createSavedSearch({ name: 'SQLite Watch', query: 'SQLite' });

    const { secret: apiSecret } = createReadToken({
      name: 'CLI Reader',
      scope: 'api',
    });

    async function dispatch(
      path: string,
      method: string,
      headers: Record<string, string>,
      handler: (event: never) => Promise<Response> | Response,
    ) {
      const url = new URL(`http://localhost${path}`);
      const request = new Request(url, { method, headers });
      const cookies = createMockCookies();
      const locals: Record<string, unknown> = {};
      return handle({
        event: {
          cookies,
          locals,
          request,
          url,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async (resolvedEvent) => handler(resolvedEvent as never),
      });
    }

    // 1. Authorization: Bearer on GET & HEAD /api/articles
    const getArticles = await dispatch(
      '/api/articles?saved=1',
      'GET',
      { Authorization: `Bearer ${apiSecret}` },
      articlesRoute.GET,
    );
    expect(getArticles.status).toBe(200);
    expect(getArticles.headers.get('Cache-Control')).toBe('private, no-store');
    expect(getArticles.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(getArticles.headers.getSetCookie()).toEqual([]);
    const articlesJson = (await getArticles.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(articlesJson.articles.map((a) => a.id)).toEqual(['art-api-1']);

    const headArticles = await dispatch(
      '/api/articles?saved=1',
      'HEAD',
      { Authorization: `Bearer ${apiSecret}` },
      articlesRoute.HEAD,
    );
    expect(headArticles.status).toBe(200);
    expect(await headArticles.text()).toBe('');
    expect(headArticles.headers.get('Cache-Control')).toBe('private, no-store');
    expect(headArticles.headers.getSetCookie()).toEqual([]);

    // 2. X-Auth-Token on GET & HEAD /api/search, /api/searches, /api/digest
    const getSearch = await dispatch(
      '/api/search?q=SQLite',
      'GET',
      { 'X-Auth-Token': apiSecret },
      searchRoute.GET,
    );
    expect(getSearch.status).toBe(200);
    const searchJson = (await getSearch.json()) as {
      articles: Array<{ id: string }>;
    };
    expect(searchJson.articles.map((a) => a.id)).toEqual(['art-api-1']);

    const headSearch = await dispatch(
      '/api/search?q=SQLite',
      'HEAD',
      { 'X-Auth-Token': apiSecret },
      searchRoute.HEAD,
    );
    expect(headSearch.status).toBe(200);
    expect(await headSearch.text()).toBe('');

    const getSearches = await dispatch(
      '/api/searches',
      'GET',
      { 'X-Auth-Token': apiSecret },
      searchesRoute.GET,
    );
    expect(getSearches.status).toBe(200);
    const searchesJson = (await getSearches.json()) as {
      searches: Array<{ name: string }>;
    };
    expect(searchesJson.searches.map((s) => s.name)).toEqual(['SQLite Watch']);

    const getDigest = await dispatch(
      '/api/digest?days=7&refresh=1',
      'GET',
      { Authorization: `Bearer ${apiSecret}` },
      digestRoute.GET,
    );
    expect(getDigest.status).toBe(200);
    expect(getDigest.headers.get('Cache-Control')).toBe('private, no-store');
    expect(getDigest.headers.get('Referrer-Policy')).toBe('no-referrer');

    const headDigest = await dispatch(
      '/api/digest?days=7',
      'HEAD',
      { Authorization: `Bearer ${apiSecret}` },
      digestRoute.HEAD,
    );
    expect(headDigest.status).toBe(200);
    expect(await headDigest.text()).toBe('');
  });

  it('enforces scope boundaries, blocks query ?token= outside /syndication/*, rejects mutations, and blocks admin/SSR routes', async () => {
    const { createReadToken } = await import('./tokens');
    const { handle } = await import('../../../hooks.server');
    const { createSession, getSessionCookieName } =
      await import('#lib/server/auth/session.ts');

    const { secret: feedsOnlySecret } = createReadToken({
      name: 'Feeds Only Reader',
      scope: 'feeds',
    });
    const { secret: apiSecret } = createReadToken({
      name: 'API Reader',
      scope: 'api',
    });

    async function runHook(
      path: string,
      options: {
        method?: string;
        headers?: Record<string, string>;
        cookies?: Record<string, string>;
      } = {},
    ) {
      const url = new URL(`http://localhost${path}`);
      const request = new Request(url, {
        method: options.method ?? 'GET',
        headers: options.headers,
      });
      const cookies = createMockCookies(options.cookies);
      return handle({
        event: {
          cookies,
          locals: {},
          request,
          url,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () => new Response('ok', { status: 200 }),
      });
    }

    // Query-string ?token= is accepted ONLY on /syndication/*
    const syndicationWithQuery = await runHook(
      `/syndication/saved.rss?token=${encodeURIComponent(feedsOnlySecret)}`,
    );
    expect(syndicationWithQuery.status).toBe(200);
    expect(syndicationWithQuery.headers.get('Cache-Control')).toBe(
      'private, no-store',
    );
    expect(syndicationWithQuery.headers.get('Referrer-Policy')).toBe(
      'no-referrer',
    );
    expect(syndicationWithQuery.headers.getSetCookie()).toEqual([]);

    // Query-string ?token= on /api/articles or SSR /saved is ignored/rejected (401)
    for (const forbiddenQueryPath of [
      `/api/articles?saved=1&token=${encodeURIComponent(apiSecret)}`,
      `/api/search?q=test&token=${encodeURIComponent(apiSecret)}`,
      `/saved?token=${encodeURIComponent(apiSecret)}`,
    ]) {
      const res = await runHook(forbiddenQueryPath);
      expect([302, 401]).toContain(res.status);
      expect(res.status).not.toBe(200);
    }

    // 'feeds' scope token cannot access JSON API endpoints (403)
    for (const apiPath of [
      '/api/articles?saved=1',
      '/api/search?q=test',
      '/api/searches',
      '/api/digest',
    ]) {
      const res = await runHook(apiPath, {
        headers: { Authorization: `Bearer ${feedsOnlySecret}` },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.getSetCookie()).toEqual([]);
    }

    // Even 'api' scope tokens are blocked (403) from sensitive API routes & SSR pages
    for (const blockedPath of [
      '/api/settings',
      '/api/ai/config',
      '/api/webhooks',
      '/api/opml/export',
      '/api/feeds',
      '/api/tokens',
      '/saved',
      '/settings',
      '/settings/tokens',
    ]) {
      const res = await runHook(blockedPath, {
        headers: { Authorization: `Bearer ${apiSecret}` },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    }

    // All POST, PUT, PATCH, DELETE requests with read tokens are rejected (403 valid, 401 invalid)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const validMut = await runHook('/api/searches', {
        method,
        headers: { Authorization: `Bearer ${apiSecret}` },
      });
      expect(validMut.status).toBe(403);

      const invalidMut = await runHook('/api/searches', {
        method,
        headers: { Authorization: 'Bearer fmm_invalid_secret_value' },
      });
      expect(invalidMut.status).toBe(401);
    }

    // Even if an active session cookie is present alongside a read token header, mutations are rejected
    const session = createSession();
    const mixedSessionAndTokenMut = await runHook('/api/searches', {
      method: 'POST',
      cookies: { [getSessionCookieName()]: session.id },
      headers: { Authorization: `Bearer ${apiSecret}` },
    });
    expect(mixedSessionAndTokenMut.status).toBe(403);

    // Cookie-only session mutation still enforces CSRF check (403 without CSRF token)
    const csrfBlocked = await runHook('/api/searches', {
      method: 'POST',
      cookies: { [getSessionCookieName()]: session.id },
    });
    expect(csrfBlocked.status).toBe(403);
  });
});
