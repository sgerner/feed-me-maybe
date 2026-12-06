import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { load } from './+layout.server';

describe('+layout.server load feed counts', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-layout-load-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('returns zero total and paused counts when no feeds exist or signed out', async () => {
    const signedOutDepends: string[] = [];
    const signedOut = (await load({
      locals: {},
      depends: (dep: string) => signedOutDepends.push(dep),
    } as unknown as Parameters<typeof load>[0])) as {
      feeds: unknown[];
      totalFeeds: number;
      pausedFeeds: number;
      feedCategories: string[];
      sessionId?: string;
    };
    expect(signedOutDepends).toContain('app:reader-counts');
    expect(signedOut.sessionId).toBeUndefined();
    expect(signedOut).toMatchObject({
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
    });

    const emptySignedIn = (await load({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      feeds: unknown[];
      totalFeeds: number;
      pausedFeeds: number;
      feedCategories: string[];
    };
    expect(emptySignedIn).toMatchObject({
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
    });
  });

  it('distinguishes total feeds and paused feeds and includes categories from paused feeds', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'f-active',
      'https://example.com/active.xml',
      'Active Feed',
      'Tech',
      1,
      now,
      now,
    );
    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'f-paused',
      'https://example.com/paused.xml',
      'Paused Feed',
      'Releases',
      0,
      now,
      now,
    );

    const result = (await load({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      feeds: Array<{ id: string; enabled: number }>;
      totalFeeds: number;
      pausedFeeds: number;
      feedCategories: string[];
    };

    expect(result.feeds.map((f) => [f.id, f.enabled])).toEqual([
      ['f-active', 1],
      ['f-paused', 0],
    ]);
    expect(result.totalFeeds).toBe(2);
    expect(result.pausedFeeds).toBe(1);
    expect(result.feedCategories).toEqual(['Releases', 'Tech']);
  });

  it('preserves and sanitizes returnTo on /login load and post-login redirect', async () => {
    const previousPassword = process.env.APP_PASSWORD;
    process.env.APP_PASSWORD = 'test-login-password';
    try {
      const { load: loginLoad, actions: loginActions } =
        await import('./login/+page.server');

      const loaded = (await loginLoad({
        cookies: { get: () => undefined },
        url: new URL(
          'http://localhost/login?returnTo=%2Fsaved%3Fsort%3Dnewest',
        ),
      } as unknown as Parameters<typeof loginLoad>[0])) as { returnTo: string };
      expect(loaded.returnTo).toBe('/saved?sort=newest');

      const loopLoaded = (await loginLoad({
        cookies: { get: () => undefined },
        url: new URL('http://localhost/login?returnTo=%2Flogin'),
      } as unknown as Parameters<typeof loginLoad>[0])) as { returnTo: string };
      expect(loopLoaded.returnTo).toBe('/');

      const form = new FormData();
      form.set('password', 'test-login-password');
      form.set('returnTo', '/saved?sort=newest');

      await expect(
        loginActions.default({
          request: new Request('http://localhost/login', {
            method: 'POST',
            body: form,
          }),
          cookies: { get: () => undefined, set: () => undefined },
          getClientAddress: () => '127.0.0.1',
          url: new URL('http://localhost/login'),
        } as unknown as Parameters<typeof loginActions.default>[0]),
      ).rejects.toMatchObject({
        status: 303,
        location: '/saved?sort=newest',
      });

      const { createSession, validateSession } =
        await import('#lib/server/auth/session.ts');
      const superseded = createSession(Date.now(), 'alice');
      const fallbackForm = new FormData();
      fallbackForm.set('password', 'test-login-password');
      fallbackForm.set('returnTo', '   ');
      let issuedCookieSessionId = '';

      await expect(
        loginActions.default({
          request: new Request(
            'http://localhost/login?returnTo=%2Finbox%3Fcategory%3DTech',
            {
              method: 'POST',
              body: fallbackForm,
            },
          ),
          cookies: {
            get: () => superseded.id,
            set: (_name: string, value: string) => {
              issuedCookieSessionId = value;
            },
          },
          getClientAddress: () => '127.0.0.1',
          url: new URL(
            'http://localhost/login?returnTo=%2Finbox%3Fcategory%3DTech',
          ),
        } as unknown as Parameters<typeof loginActions.default>[0]),
      ).rejects.toMatchObject({
        status: 303,
        location: '/inbox?category=Tech',
      });
      expect(issuedCookieSessionId).toBeTruthy();
      expect(issuedCookieSessionId).not.toBe(superseded.id);
      expect(validateSession(superseded.id)).toBeNull();
      expect(validateSession(issuedCookieSessionId)).not.toBeNull();
    } finally {
      if (previousPassword === undefined) {
        delete process.env.APP_PASSWORD;
      } else {
        process.env.APP_PASSWORD = previousPassword;
      }
    }
  });

  it('propagates session-bound userId across user switches while keeping admin fallback when signed out', async () => {
    const aliceLayout = (await load({
      locals: { sessionId: 'sess-alice', userId: 'alice' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      sessionId?: string;
      userId: string;
    };
    expect(aliceLayout.sessionId).toBe('sess-alice');
    expect(aliceLayout.userId).toBe('alice');

    const bobLayout = (await load({
      locals: { sessionId: 'sess-bob', userId: 'bob' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      sessionId?: string;
      userId: string;
    };
    expect(bobLayout.sessionId).toBe('sess-bob');
    expect(bobLayout.userId).toBe('bob');

    const signedOutLayout = (await load({
      locals: {},
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      sessionId?: string;
      userId: string;
    };
    expect(signedOutLayout.sessionId).toBeUndefined();
    expect(signedOutLayout.userId).toBe('admin');
  });

  it('returns both pinned and unpinned saved searches for quick jump', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO saved_searches (id, name, query, sort, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      's-pinned',
      'AI Unread',
      'category:"AI" is:unread',
      'recent',
      1,
      now,
      now,
      's-unpinned',
      'Deep Dives',
      'architecture',
      'relevance',
      0,
      now,
      now,
    );

    const result = (await load({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      pinnedSearches: Array<{ id: string }>;
      savedSearches: Array<{ id: string; pinned: boolean }>;
    };

    expect(result.pinnedSearches.map((s) => s.id)).toEqual(['s-pinned']);
    expect(result.savedSearches.map((s) => [s.id, s.pinned])).toEqual([
      ['s-pinned', true],
      ['s-unpinned', false],
    ]);
  });

  it('computes unread and read-only counts for unpinned saved searches across /, /inbox, and /search', async () => {
    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    const now = Date.now();

    db.prepare(
      'INSERT INTO feeds (id, url, title, category, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'f-arch',
      'https://example.com/arch.xml',
      'Systems Weekly',
      'Systems',
      1,
      now,
      now,
    );

    const insertArticle = db.prepare(
      `INSERT INTO articles (
        id, feed_id, guid, url, title, normalized_title, summary, content,
        published_at, fetched_at, read, saved, hidden, thumbs_down, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    );
    insertArticle.run(
      'a-unread-1',
      'f-arch',
      'g-1',
      'https://example.com/a1',
      'Distributed architecture patterns',
      'distributed architecture patterns',
      'Architecture notes',
      'Architecture body',
      now,
      now,
      0,
      now,
      now,
    );
    insertArticle.run(
      'a-unread-2',
      'f-arch',
      'g-2',
      'https://example.com/a2',
      'Compiler architecture overview',
      'compiler architecture overview',
      'Architecture summary',
      'Architecture details',
      now,
      now,
      0,
      now,
      now,
    );
    insertArticle.run(
      'a-read-1',
      'f-arch',
      'g-3',
      'https://example.com/a3',
      'Archived architecture retrospective',
      'archived architecture retrospective',
      'Read architecture post',
      'Read architecture body',
      now,
      now,
      1,
      now,
      now,
    );

    db.prepare(
      'INSERT INTO saved_searches (id, name, query, sort, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      's-pinned',
      'Pinned Systems',
      'category:"Systems"',
      'recent',
      1,
      now,
      now,
      's-unpinned-unread',
      'Architecture Unread',
      'architecture',
      'relevance',
      0,
      now,
      now,
      's-unpinned-read',
      'Architecture Read Archive',
      'architecture is:read',
      'recent',
      0,
      now,
      now,
    );

    for (const path of ['/', '/inbox', '/search']) {
      const result = (await load({
        locals: { sessionId: 'sess-1' },
        depends: () => undefined,
        url: new URL(`http://localhost${path}`),
      } as unknown as Parameters<typeof load>[0])) as {
        savedSearches: Array<{
          id: string;
          pinned: boolean;
          unreadCount?: number;
          totalCount?: number;
        }>;
      };

      const unpinnedUnread = result.savedSearches.find(
        (s) => s.id === 's-unpinned-unread',
      );
      const unpinnedRead = result.savedSearches.find(
        (s) => s.id === 's-unpinned-read',
      );

      expect(unpinnedUnread).toMatchObject({
        id: 's-unpinned-unread',
        pinned: false,
        unreadCount: 2,
      });
      expect(unpinnedRead).toMatchObject({
        id: 's-unpinned-read',
        pinned: false,
        totalCount: 1,
      });
    }
  });
});
