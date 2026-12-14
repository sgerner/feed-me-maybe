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
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';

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

describe('hooks.server handle auth and CSRF cookies', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-hooks-auth-');
  });

  beforeEach(() => {
    testDb.reset();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('includes Cache-Control: no-store and serialized Set-Cookie headers on unauthorized /api/* 401 responses', async () => {
    const { handle } = await import('./hooks.server');
    const { getSessionCookieName } =
      await import('#lib/server/auth/session.ts');
    const cookies = createMockCookies({
      [getSessionCookieName()]: 'expired-session-id',
    });
    const url = new URL('http://localhost/api/article-state');
    const request = new Request(url, { method: 'POST' });

    const response = await handle({
      event: {
        cookies,
        locals: {},
        request,
        url,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: vi.fn(),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const setCookies = response.headers.getSetCookie();
    expect(
      setCookies.some(
        (header) =>
          header.startsWith('feed-me-maybe-csrf=') &&
          header.includes('SameSite=Strict') &&
          !header.includes('HttpOnly'),
      ),
    ).toBe(true);
    expect(
      setCookies.some(
        (header) =>
          header.startsWith('feed-me-maybe-session=;') &&
          header.includes('Max-Age=0') &&
          header.includes('HttpOnly') &&
          header.includes('SameSite=Lax'),
      ),
    ).toBe(true);
  });

  it('includes Cache-Control: no-store and fresh CSRF Set-Cookie on 403 responses when CSRF cookie expired for an active session', async () => {
    const { handle } = await import('./hooks.server');
    const { createSession, getSessionCookieName } =
      await import('#lib/server/auth/session.ts');
    const session = createSession();
    const cookies = createMockCookies({
      [getSessionCookieName()]: session.id,
    });
    const url = new URL('http://localhost/api/article-state');
    const request = new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': 'expired-csrf-token',
      },
      body: JSON.stringify({ articleId: 'a-1', action: 'save' }),
    });

    const response = await handle({
      event: {
        cookies,
        locals: {},
        request,
        url,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: vi.fn(),
    });

    expect(response.status).toBe(403);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toContain('feed-me-maybe-csrf=');
    expect(setCookies[0]).toContain('SameSite=Strict');
    expect(setCookies[0]).toContain('Path=/');
  });

  it('redirects unauthenticated page requests to /login with sanitized returnTo', async () => {
    const { handle } = await import('./hooks.server');
    const cookies = createMockCookies();
    const url = new URL('http://localhost/saved?sort=newest');
    const request = new Request(url);

    await expect(
      handle({
        event: {
          cookies,
          locals: {},
          request,
          url,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: vi.fn(),
      }),
    ).rejects.toMatchObject({
      status: 302,
      location: '/login?returnTo=%2Fsaved%3Fsort%3Dnewest',
    });
  });

  it('rotates an existing CSRF cookie when evicting an invalid session on 401', async () => {
    const { handle } = await import('./hooks.server');
    const { getSessionCookieName } =
      await import('#lib/server/auth/session.ts');
    const staleCsrf = 'stale-csrf-from-expired-session';
    const cookies = createMockCookies({
      [getSessionCookieName()]: 'revoked-session-id',
      'feed-me-maybe-csrf': staleCsrf,
    });
    const url = new URL('http://localhost/api/feeds/preview');
    const request = new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': staleCsrf,
      },
      body: JSON.stringify({ url: 'https://example.com/feed.xml' }),
    });

    const response = await handle({
      event: {
        cookies,
        locals: {},
        request,
        url,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: vi.fn(),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const setCookies = response.headers.getSetCookie();
    const csrfHeader = setCookies.find((header) =>
      header.startsWith('feed-me-maybe-csrf='),
    );
    expect(csrfHeader).toBeDefined();
    expect(csrfHeader).not.toContain(staleCsrf);
    expect(csrfHeader).toContain('SameSite=Strict');
    expect(
      setCookies.some(
        (header) =>
          header.startsWith('feed-me-maybe-session=;') &&
          header.includes('Max-Age=0'),
      ),
    ).toBe(true);
  });

  it('rotates CSRF cookies on login and clears both session and CSRF cookies on logout after bounded 403 recovery', async () => {
    const previousPassword = process.env.APP_PASSWORD;
    process.env.APP_PASSWORD = 'hooks-rotation-password';
    try {
      const { handle } = await import('./hooks.server');
      const { POST: apiLogin } = await import('./routes/api/login/+server');
      const { POST: apiLogout } = await import('./routes/api/logout/+server');
      const { getSessionCookieName } =
        await import('#lib/server/auth/session.ts');

      // 1. POST /api/login issues both session and rotated CSRF cookies without duplicates
      const loginUrl = new URL('http://localhost/api/login');
      const loginCookies = createMockCookies({
        'feed-me-maybe-csrf': 'pre-login-csrf',
      });
      const loginReq = new Request(loginUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'hooks-rotation-password' }),
      });
      const loginEvent = {
        cookies: loginCookies,
        locals: {},
        request: loginReq,
        url: loginUrl,
        getClientAddress: () => '127.0.0.1',
      };
      const loginRes = await handle({
        event: loginEvent as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          apiLogin(loginEvent as unknown as Parameters<typeof apiLogin>[0]),
      });
      expect(loginRes.status).toBe(200);
      const loginSetCookies = loginRes.headers.getSetCookie();
      const issuedSession = loginSetCookies
        .find((h) => h.startsWith('feed-me-maybe-session='))
        ?.split(';')[0]
        ?.split('=')[1];
      const issuedCsrf = loginSetCookies
        .find((h) => h.startsWith('feed-me-maybe-csrf='))
        ?.split(';')[0]
        ?.split('=')[1];
      expect(issuedSession).toBeTruthy();
      expect(issuedCsrf).toBeTruthy();
      expect(issuedCsrf).not.toBe('pre-login-csrf');

      // 2. POST /login form redirect rotates pre-existing CSRF cookie (and issues one when absent)
      const formLoginUrl = new URL('http://localhost/login');
      const formLoginCookies = createMockCookies({
        'feed-me-maybe-csrf': 'pre-form-csrf',
      });
      const formRedirectRes = await handle({
        event: {
          cookies: formLoginCookies,
          locals: {},
          request: new Request(formLoginUrl, { method: 'POST' }),
          url: formLoginUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          new Response(null, {
            status: 303,
            headers: { Location: '/saved' },
          }),
      });
      expect(formRedirectRes.status).toBe(303);
      const formCsrfHeaders = formRedirectRes.headers
        .getSetCookie()
        .filter((h) => h.startsWith('feed-me-maybe-csrf='));
      expect(formCsrfHeaders).toHaveLength(1);
      expect(formCsrfHeaders[0]).not.toContain('pre-form-csrf');

      const freshFormCookies = createMockCookies();
      const freshFormRedirectRes = await handle({
        event: {
          cookies: freshFormCookies,
          locals: {},
          request: new Request(formLoginUrl, { method: 'POST' }),
          url: formLoginUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          new Response(null, {
            status: 303,
            headers: { Location: '/saved' },
          }),
      });
      expect(
        freshFormRedirectRes.headers
          .getSetCookie()
          .filter((h) => h.startsWith('feed-me-maybe-csrf=')),
      ).toHaveLength(1);

      // 3. POST /api/logout with missing CSRF cookie stages a fresh CSRF cookie on 403, then clears both cookies on retry
      const logoutUrl = new URL('http://localhost/api/logout');
      const logoutCookiesMissingCsrf = createMockCookies({
        [getSessionCookieName()]: issuedSession!,
      });
      const firstLogoutRes = await handle({
        event: {
          cookies: logoutCookiesMissingCsrf,
          locals: {},
          request: new Request(logoutUrl, { method: 'POST' }),
          url: logoutUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: vi.fn(),
      });
      expect(firstLogoutRes.status).toBe(403);
      const recoveredCsrf = firstLogoutRes.headers
        .getSetCookie()
        .find((h) => h.startsWith('feed-me-maybe-csrf='))
        ?.split(';')[0]
        ?.split('=')[1];
      expect(recoveredCsrf).toBeTruthy();

      const retryLogoutCookies = createMockCookies({
        [getSessionCookieName()]: issuedSession!,
        'feed-me-maybe-csrf': recoveredCsrf!,
      });
      const retryLogoutReq = new Request(logoutUrl, {
        method: 'POST',
        headers: { 'x-csrf-token': recoveredCsrf! },
      });
      const retryLogoutEvent = {
        cookies: retryLogoutCookies,
        locals: {},
        request: retryLogoutReq,
        url: logoutUrl,
      };
      const secondLogoutRes = await handle({
        event: retryLogoutEvent as unknown as Parameters<
          typeof handle
        >[0]['event'],
        resolve: async () =>
          apiLogout(
            retryLogoutEvent as unknown as Parameters<typeof apiLogout>[0],
          ),
      });
      expect(secondLogoutRes.status).toBe(200);
      expect(secondLogoutRes.headers.get('Cache-Control')).toBe('no-store');
      const logoutSetCookies = secondLogoutRes.headers.getSetCookie();
      expect(
        logoutSetCookies.some(
          (h) =>
            h.startsWith('feed-me-maybe-session=;') && h.includes('Max-Age=0'),
        ),
      ).toBe(true);
      expect(
        logoutSetCookies.some(
          (h) =>
            h.startsWith('feed-me-maybe-csrf=;') &&
            h.includes('Max-Age=0') &&
            h.includes('SameSite=Strict'),
        ),
      ).toBe(true);
    } finally {
      if (previousPassword === undefined) delete process.env.APP_PASSWORD;
      else process.env.APP_PASSWORD = previousPassword;
    }
  });

  it('preserves the existing cookie contract on steady-state authenticated API calls and sliding renewals', async () => {
    const { handle } = await import('./hooks.server');
    const { getDb } = await import('#lib/server/db/index.ts');
    const { SESSION_RENEWAL_INTERVAL_MS, createSession, getSessionCookieName } =
      await import('#lib/server/auth/session.ts');

    getDb()
      .prepare(
        "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)",
      )
      .run(Date.now());

    const createdAt = Date.now();
    const session = createSession(createdAt, 'alice');

    // 1. Steady-state authenticated GET and POST /api/* with existing session + CSRF cookies emit zero Set-Cookie headers
    for (const [pathname, init] of [
      ['/api/articles', { method: 'GET' }],
      [
        '/api/article-state',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': 'steady-csrf-token',
          },
          body: JSON.stringify({ articleId: 'a-1', action: 'save' }),
        },
      ],
    ] as const) {
      const cookies = createMockCookies({
        [getSessionCookieName()]: session.id,
        'feed-me-maybe-csrf': 'steady-csrf-token',
      });
      const setSpy = vi.spyOn(cookies, 'set');
      const deleteSpy = vi.spyOn(cookies, 'delete');
      const locals: App.Locals = {};
      const url = new URL(`http://localhost${pathname}`);
      const response = await handle({
        event: {
          cookies,
          locals,
          request: new Request(url, init),
          url,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () => Response.json({ ok: true }),
      });

      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(setSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(locals).toEqual({
        sessionId: session.id,
        userId: 'alice',
      });
    }

    // 2. Authenticated mutations with same-origin Origin or X-Offline-Protocol: v1 succeed even when CSRF cookie was not yet cached
    for (const [pathname, headers] of [
      [
        '/api/article-state',
        {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
      ],
      [
        '/api/interactions',
        {
          'content-type': 'application/json',
          'x-offline-protocol': 'v1',
        },
      ],
    ] as const) {
      const cookies = createMockCookies({
        [getSessionCookieName()]: session.id,
      });
      const setSpy = vi.spyOn(cookies, 'set');
      const url = new URL(`http://localhost${pathname}`);
      const response = await handle({
        event: {
          cookies,
          locals: {},
          request: new Request(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ articleId: 'a-1', type: 'save' }),
          }),
          url,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () => Response.json({ ok: true }),
      });
      expect(response.status).toBe(200);
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(setSpy.mock.calls[0]?.[0]).toBe('feed-me-maybe-csrf');
    }

    // 3. Sliding renewal window renews feed-me-maybe-session once without mutating feed-me-maybe-csrf
    const agedSession = createSession(
      Date.now() - SESSION_RENEWAL_INTERVAL_MS - 5_000,
      'bob',
    );
    const renewalCookies = createMockCookies({
      [getSessionCookieName()]: agedSession.id,
      'feed-me-maybe-csrf': 'existing-bob-csrf',
    });
    const renewalSetSpy = vi.spyOn(renewalCookies, 'set');
    const renewalLocals: App.Locals = {};
    const renewalUrl = new URL('http://localhost/api/offline/articles');
    const renewalRes = await handle({
      event: {
        cookies: renewalCookies,
        locals: renewalLocals,
        request: new Request(renewalUrl),
        url: renewalUrl,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => Response.json({ articles: [], savedArticles: [] }),
    });
    expect(renewalRes.status).toBe(200);
    expect(renewalSetSpy).toHaveBeenCalledTimes(1);
    expect(renewalSetSpy.mock.calls[0]?.[0]).toBe(getSessionCookieName());
    expect(renewalSetSpy.mock.calls[0]?.[1]).toBe(agedSession.id);
    expect(renewalLocals).toEqual({
      sessionId: agedSession.id,
      userId: 'bob',
    });
  });

  it('avoids duplicate or clearing session cookies on /api/login and /login when replacing expired or renewable sessions', async () => {
    const previousPassword = process.env.APP_PASSWORD;
    process.env.APP_PASSWORD = 'switch-user-password';
    try {
      const { handle } = await import('./hooks.server');
      const { POST: apiLogin } = await import('./routes/api/login/+server');
      const {
        SESSION_RENEWAL_INTERVAL_MS,
        createSession,
        getSessionCookieName,
        validateSession,
      } = await import('#lib/server/auth/session.ts');

      // 1. POST /api/login carrying an expired session cookie never emits a clearing Max-Age=0 header alongside the new session
      const expiredLoginCookies = createMockCookies({
        [getSessionCookieName()]: 'expired-prior-session',
        'feed-me-maybe-csrf': 'stale-csrf',
      });
      const expiredDeleteSpy = vi.spyOn(expiredLoginCookies, 'delete');
      const apiLoginUrl = new URL(
        'http://localhost/api/login?returnTo=%2Fsaved%3Fsort%3Dnewest',
      );
      const expiredLoginEvent = {
        cookies: expiredLoginCookies,
        locals: {},
        request: new Request(apiLoginUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'switch-user-password' }),
        }),
        url: apiLoginUrl,
        getClientAddress: () => '127.0.0.1',
      };
      const expiredLoginRes = await handle({
        event: expiredLoginEvent as unknown as Parameters<
          typeof handle
        >[0]['event'],
        resolve: async () =>
          apiLogin(
            expiredLoginEvent as unknown as Parameters<typeof apiLogin>[0],
          ),
      });
      expect(expiredLoginRes.status).toBe(200);
      expect(await expiredLoginRes.json()).toEqual({
        success: true,
        returnTo: '/saved?sort=newest',
      });
      expect(expiredDeleteSpy).not.toHaveBeenCalled();
      const expiredLoginSessionHeaders = expiredLoginRes.headers
        .getSetCookie()
        .filter((h) => h.startsWith('feed-me-maybe-session='));
      expect(expiredLoginSessionHeaders).toHaveLength(1);
      expect(expiredLoginSessionHeaders[0]).not.toContain('Max-Age=0');

      // 2. POST /api/login carrying a valid renewable session destroys the superseded session row and skips hook renewal
      const priorAliceSession = createSession(
        Date.now() - SESSION_RENEWAL_INTERVAL_MS - 5_000,
        'alice',
      );
      const switchLoginCookies = createMockCookies({
        [getSessionCookieName()]: priorAliceSession.id,
        'feed-me-maybe-csrf': 'alice-csrf',
      });
      const switchSetSpy = vi.spyOn(switchLoginCookies, 'set');
      const switchLoginEvent = {
        cookies: switchLoginCookies,
        locals: {},
        request: new Request(new URL('http://localhost/api/login'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            password: 'switch-user-password',
            returnTo: 'https://evil.example/phish',
          }),
        }),
        url: new URL('http://localhost/api/login'),
        getClientAddress: () => '127.0.0.1',
      };
      const switchLoginRes = await handle({
        event: switchLoginEvent as unknown as Parameters<
          typeof handle
        >[0]['event'],
        resolve: async () =>
          apiLogin(
            switchLoginEvent as unknown as Parameters<typeof apiLogin>[0],
          ),
      });
      expect(switchLoginRes.status).toBe(200);
      expect(await switchLoginRes.json()).toEqual({
        success: true,
        returnTo: '/',
      });
      expect(switchSetSpy).not.toHaveBeenCalled();
      expect(validateSession(priorAliceSession.id)).toBeNull();
      const switchSessionHeaders = switchLoginRes.headers
        .getSetCookie()
        .filter((h) => h.startsWith('feed-me-maybe-session='));
      expect(switchSessionHeaders).toHaveLength(1);
      expect(switchSessionHeaders[0]).not.toContain(priorAliceSession.id);
    } finally {
      if (previousPassword === undefined) delete process.env.APP_PASSWORD;
      else process.env.APP_PASSWORD = previousPassword;
    }
  });

  it('returns JSON 409 with Cache-Control: no-store for unconfigured API calls while preserving bypass routes and page redirects', async () => {
    const { handle } = await import('./hooks.server');
    const { createSession, getSessionCookieName } =
      await import('#lib/server/auth/session.ts');

    testDb.db
      .prepare("DELETE FROM app_settings WHERE key = 'setup_complete'")
      .run();

    const session = createSession();
    const csrfToken = 'steady-state-onboarding-csrf';
    const cookies = createMockCookies({
      [getSessionCookieName()]: session.id,
      'feed-me-maybe-csrf': csrfToken,
    });

    // 1. Pre-setup /api/events returns JSON 409 with Cache-Control: no-store and zero Set-Cookie headers
    const eventsUrl = new URL('http://localhost/api/events');
    const eventsResolve = vi.fn();
    const eventsRes = await handle({
      event: {
        cookies,
        locals: {},
        request: new Request(eventsUrl, {
          headers: { accept: 'text/event-stream' },
        }),
        url: eventsUrl,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: eventsResolve,
    });
    expect(eventsRes.status).toBe(409);
    expect(eventsRes.headers.get('Content-Type')).toContain('application/json');
    expect(eventsRes.headers.get('Cache-Control')).toBe('no-store');
    expect(eventsRes.headers.getSetCookie()).toHaveLength(0);
    expect(await eventsRes.json()).toEqual({
      error: 'Onboarding setup required',
    });
    expect(eventsResolve).not.toHaveBeenCalled();

    // 2. Pre-setup /api/offline/articles returns JSON 409 with Cache-Control: no-store
    const offlineUrl = new URL('http://localhost/api/offline/articles');
    const offlineResolve = vi.fn();
    const offlineRes = await handle({
      event: {
        cookies,
        locals: {},
        request: new Request(offlineUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': csrfToken,
          },
          body: JSON.stringify({ ids: ['a-1'] }),
        }),
        url: offlineUrl,
      } as unknown as Parameters<typeof handle>[0]['event'],
      resolve: offlineResolve,
    });
    expect(offlineRes.status).toBe(409);
    expect(offlineRes.headers.get('Content-Type')).toContain(
      'application/json',
    );
    expect(offlineRes.headers.get('Cache-Control')).toBe('no-store');
    expect(offlineRes.headers.getSetCookie()).toHaveLength(0);
    expect(await offlineRes.json()).toEqual({
      error: 'Onboarding setup required',
    });
    expect(offlineResolve).not.toHaveBeenCalled();

    // 3. Reader page navigation still redirects 302 -> /onboarding
    const homeUrl = new URL('http://localhost/');
    await expect(
      handle({
        event: {
          cookies,
          locals: {},
          request: new Request(homeUrl),
          url: homeUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: vi.fn(),
      }),
    ).rejects.toMatchObject({
      status: 302,
      location: '/onboarding',
    });

    // 4. Onboarding bypass API paths pass through cleanly
    for (const bypassPath of [
      '/api/feeds',
      '/api/feeds/preview',
      '/api/opml',
      '/api/settings',
      '/api/ai/config',
    ]) {
      const bypassUrl = new URL(`http://localhost${bypassPath}`);
      const bypassResolve = vi.fn(
        async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
      const bypassRes = await handle({
        event: {
          cookies,
          locals: {},
          request: new Request(bypassUrl),
          url: bypassUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: bypassResolve,
      });
      expect(bypassRes.status).toBe(200);
      expect(bypassResolve).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps the raw session cookie out of authenticated /settings and /settings/__data.json and sets Cache-Control: private, no-store', async () => {
    const previousPassword = process.env.APP_PASSWORD;
    process.env.APP_PASSWORD = 'settings-isolation-password';
    try {
      const { handle } = await import('./hooks.server');
      const { POST: apiLogin } = await import('./routes/api/login/+server');
      const { load: loadLayout } = await import('./routes/+layout.server');
      const { load: loadSettings } =
        await import('./routes/settings/+page.server');
      const { deriveClientSessionId, getSessionCookieName } =
        await import('#lib/server/auth/session.ts');

      // 1. Authenticate via POST /api/login and extract raw HttpOnly session cookie
      const loginUrl = new URL('http://localhost/api/login');
      const loginEvent = {
        cookies: createMockCookies(),
        locals: {},
        request: new Request(loginUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: 'settings-isolation-password' }),
        }),
        url: loginUrl,
        getClientAddress: () => '127.0.0.1',
      };
      const loginRes = await handle({
        event: loginEvent as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          apiLogin(loginEvent as unknown as Parameters<typeof apiLogin>[0]),
      });
      expect(loginRes.status).toBe(200);
      const rawSessionId = loginRes.headers
        .getSetCookie()
        .find((header) => header.startsWith(`${getSessionCookieName()}=`))
        ?.split(';')[0]
        ?.slice(`${getSessionCookieName()}=`.length);
      expect(rawSessionId).toBeTruthy();

      const expectedClientSessionId = deriveClientSessionId(rawSessionId!);
      expect(expectedClientSessionId).not.toBe(rawSessionId);

      const authCookies = createMockCookies({
        [getSessionCookieName()]: rawSessionId!,
        'feed-me-maybe-csrf': 'active-csrf-token',
      });

      // 2. Authenticated GET /settings HTML response
      const settingsUrl = new URL('http://localhost/settings');
      const settingsEvent = {
        cookies: authCookies,
        locals: {} as App.Locals,
        request: new Request(settingsUrl, {
          headers: { accept: 'text/html' },
        }),
        url: settingsUrl,
      };
      const settingsHtmlRes = await handle({
        event: settingsEvent as unknown as Parameters<
          typeof handle
        >[0]['event'],
        resolve: async (resolvedEvent) => {
          const layoutData = await loadLayout({
            locals: resolvedEvent.locals,
            depends: () => undefined,
            url: resolvedEvent.url,
          } as unknown as Parameters<typeof loadLayout>[0]);
          const pageData = await loadSettings({
            locals: resolvedEvent.locals,
          } as unknown as Parameters<typeof loadSettings>[0]);
          const html = `<!doctype html><html><body><script>window.__DATA__=${JSON.stringify(
            { layoutData, pageData },
          )}</script></body></html>`;
          return new Response(html, {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        },
      });
      expect(settingsHtmlRes.status).toBe(200);
      expect(settingsHtmlRes.headers.get('Cache-Control')).toBe(
        'private, no-store',
      );
      const settingsHtmlBody = await settingsHtmlRes.text();
      expect(settingsHtmlBody).not.toContain(rawSessionId!);
      expect(settingsHtmlBody).toContain(expectedClientSessionId);

      // 3. Authenticated GET /settings/__data.json response (including immutable headers fallback)
      const settingsDataUrl = new URL('http://localhost/settings/__data.json');
      const settingsDataEvent = {
        cookies: authCookies,
        locals: {} as App.Locals,
        request: new Request(settingsDataUrl, {
          headers: { accept: 'application/json' },
        }),
        url: settingsDataUrl,
      };
      const settingsDataRes = await handle({
        event: settingsDataEvent as unknown as Parameters<
          typeof handle
        >[0]['event'],
        resolve: async (resolvedEvent) => {
          const layoutData = await loadLayout({
            locals: resolvedEvent.locals,
            depends: () => undefined,
            url: resolvedEvent.url,
          } as unknown as Parameters<typeof loadLayout>[0]);
          const pageData = await loadSettings({
            locals: resolvedEvent.locals,
          } as unknown as Parameters<typeof loadSettings>[0]);
          const payload = JSON.stringify({
            type: 'data',
            nodes: [
              { type: 'data', data: layoutData },
              { type: 'data', data: pageData },
            ],
          });
          const res = new Response(payload, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
          vi.spyOn(res.headers, 'set').mockImplementation(() => {
            throw new TypeError('Headers are immutable');
          });
          return res;
        },
      });
      expect(settingsDataRes.status).toBe(200);
      expect(settingsDataRes.headers.get('Cache-Control')).toBe(
        'private, no-store',
      );
      expect(settingsDataRes.headers.get('Referrer-Policy')).toBe(
        'no-referrer',
      );
      const settingsDataBody = await settingsDataRes.text();
      expect(settingsDataBody).not.toContain(rawSessionId!);
      expect(settingsDataBody).toContain(expectedClientSessionId);

      // 4. Preserve explicit Cache-Control and Referrer-Policy headers set by routes and do not override PWA assets
      testDb.db
        .prepare(
          "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)",
        )
        .run(Date.now());
      const explicitCacheUrl = new URL('http://localhost/api/events');
      const explicitCacheRes = await handle({
        event: {
          cookies: authCookies,
          locals: {},
          request: new Request(explicitCacheUrl),
          url: explicitCacheUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          new Response('data: ok\n\n', {
            status: 200,
            headers: {
              'Cache-Control': 'no-cache, no-transform',
              'Referrer-Policy': 'same-origin',
            },
          }),
      });
      expect(explicitCacheRes.headers.get('Cache-Control')).toBe(
        'no-cache, no-transform',
      );
      expect(explicitCacheRes.headers.get('Referrer-Policy')).toBe(
        'same-origin',
      );

      const swUrl = new URL('http://localhost/service-worker.js');
      const swRes = await handle({
        event: {
          cookies: authCookies,
          locals: {},
          request: new Request(swUrl),
          url: swUrl,
        } as unknown as Parameters<typeof handle>[0]['event'],
        resolve: async () =>
          new Response('// sw', {
            status: 200,
            headers: { 'Content-Type': 'application/javascript' },
          }),
      });
      expect(swRes.headers.get('Cache-Control')).toBeNull();
      expect(swRes.headers.get('Referrer-Policy')).toBeNull();
    } finally {
      if (previousPassword === undefined) delete process.env.APP_PASSWORD;
      else process.env.APP_PASSWORD = previousPassword;
    }
  });
});
