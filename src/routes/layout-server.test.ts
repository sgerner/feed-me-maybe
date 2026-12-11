import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deriveClientSessionId } from '#lib/server/auth/session.ts';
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
      setupComplete: boolean;
    };
    expect(signedOutDepends).toContain('app:reader-counts');
    expect(signedOut.sessionId).toBeUndefined();
    expect(signedOut).toMatchObject({
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
      setupComplete: false,
    });

    const emptySignedIn = (await load({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      feeds: unknown[];
      totalFeeds: number;
      pausedFeeds: number;
      feedCategories: string[];
      setupComplete: boolean;
    };
    expect(emptySignedIn).toMatchObject({
      feeds: [],
      totalFeeds: 0,
      pausedFeeds: 0,
      feedCategories: [],
      setupComplete: false,
    });

    const { getDb } = await import('#lib/server/db/index.ts');
    const db = getDb();
    db.prepare(
      'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).run('setup_complete', 'true', Date.now());
    const skippedOnboardingSignedIn = (await load({
      locals: { sessionId: 'sess-1' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      setupComplete: boolean;
      totalFeeds: number;
    };
    expect(skippedOnboardingSignedIn.totalFeeds).toBe(0);
    expect(skippedOnboardingSignedIn.setupComplete).toBe(true);
    db.prepare("DELETE FROM app_settings WHERE key = 'setup_complete'").run();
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
      feeds: Array<{
        id: string;
        url: string;
        enabled: number;
        poll_suspended_reason: string | null;
        last_http_status: number | null;
        redirected_from_url: string | null;
        error_count: number;
        last_fetch_status: string | null;
        last_fetch_at: number | null;
        last_error: string | null;
        saved_count: number;
        visible_count: number;
      }>;
      totalFeeds: number;
      pausedFeeds: number;
      feedCategories: string[];
      setupComplete: boolean;
    };

    expect(result.feeds.map((f) => ({ id: f.id, enabled: f.enabled }))).toEqual(
      [
        { id: 'f-active', enabled: 1 },
        { id: 'f-paused', enabled: 0 },
      ],
    );
    expect(result.feeds[1]).toMatchObject({
      id: 'f-paused',
      url: 'https://example.com/paused.xml',
      enabled: 0,
      poll_suspended_reason: null,
      last_http_status: null,
      redirected_from_url: null,
      error_count: 0,
      last_fetch_status: 'never',
      last_fetch_at: null,
      last_error: '',
      saved_count: 0,
      visible_count: 0,
    });
    expect(result.totalFeeds).toBe(2);
    expect(result.pausedFeeds).toBe(1);
    expect(result.feedCategories).toEqual(['Releases', 'Tech']);
    expect(result.setupComplete).toBe(true);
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

  it('propagates session-bound userId and derived session fingerprint across user switches while keeping admin fallback when signed out', async () => {
    const aliceLayout = (await load({
      locals: { sessionId: 'sess-alice', userId: 'alice' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      sessionId?: string;
      userId: string;
    };
    expect(aliceLayout.sessionId).toBe(deriveClientSessionId('sess-alice'));
    expect(aliceLayout.sessionId).toBeTruthy();
    expect(aliceLayout.sessionId).not.toBe('sess-alice');
    expect(aliceLayout.sessionId).not.toBe('offline');
    expect(aliceLayout.userId).toBe('alice');

    const bobLayout = (await load({
      locals: { sessionId: 'sess-bob', userId: 'bob' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      sessionId?: string;
      userId: string;
    };
    expect(bobLayout.sessionId).toBe(deriveClientSessionId('sess-bob'));
    expect(bobLayout.sessionId).toBeTruthy();
    expect(bobLayout.sessionId).not.toBe('sess-bob');
    expect(bobLayout.sessionId).not.toBe('offline');
    expect(bobLayout.sessionId).not.toBe(aliceLayout.sessionId);
    expect(bobLayout.userId).toBe('bob');

    const offlineSentinelLayout = (await load({
      locals: { sessionId: 'offline', userId: 'admin' },
      depends: () => undefined,
    } as unknown as Parameters<typeof load>[0])) as {
      sessionId?: string;
    };
    expect(offlineSentinelLayout.sessionId).toBeTruthy();
    expect(offlineSentinelLayout.sessionId).not.toBe('offline');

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
});
