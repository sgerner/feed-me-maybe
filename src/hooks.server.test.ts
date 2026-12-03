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
});
