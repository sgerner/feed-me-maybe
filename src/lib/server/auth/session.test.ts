import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createTestDb, type TestDbHandle } from '#lib/server/db/test-db.ts';
import { getDb } from '#lib/server/db/index.ts';
import {
  clearSessionCookie,
  createSession,
  deriveClientSessionId,
  getSessionCookieName,
  SESSION_MAX_AGE_MS,
  SESSION_RENEWAL_INTERVAL_MS,
  setSessionCookie,
  shouldUseSecureCookies,
  validateSession,
} from './session';
import { CSRF_COOKIE_NAME } from './csrf';
import { resetLoginAttempts } from './rate-limit';
import { stopPolling } from '#lib/server/poller.ts';

describe('adaptive cookie security and sliding 30-day sessions', () => {
  let testDb: TestDbHandle;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalCookieSecure = process.env.COOKIE_SECURE;
  const originalProtocolHeader = process.env.PROTOCOL_HEADER;
  const originalAppPassword = process.env.APP_PASSWORD;

  beforeAll(() => {
    process.env.APP_PASSWORD = 'test-lan-password';
    testDb = createTestDb('feed-me-maybe-session-auth-');
  });

  beforeEach(() => {
    testDb.reset();
    const db = getDb();
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES ('setup_complete', 'true', ?)",
    ).run(Date.now());
    delete process.env.COOKIE_SECURE;
    delete process.env.PROTOCOL_HEADER;
    resetLoginAttempts('192.168.1.50');
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalCookieSecure === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = originalCookieSecure;
    if (originalProtocolHeader === undefined)
      delete process.env.PROTOCOL_HEADER;
    else process.env.PROTOCOL_HEADER = originalProtocolHeader;
    vi.restoreAllMocks();
  });

  afterAll(() => {
    stopPolling();
    if (originalAppPassword === undefined) delete process.env.APP_PASSWORD;
    else process.env.APP_PASSWORD = originalAppPassword;
    testDb.cleanup();
  });

  it('omits Secure over plain HTTP LAN in production unless COOKIE_SECURE=true', async () => {
    process.env.NODE_ENV = 'production';
    const lanUrl = new URL('http://192.168.1.50:3000/login');
    const lanRequest = new Request(lanUrl.href, { method: 'POST' });

    expect(shouldUseSecureCookies({ url: lanUrl, request: lanRequest })).toBe(
      false,
    );
    expect(
      setSessionCookie('sess-http', { url: lanUrl, request: lanRequest }),
    ).not.toContain('; Secure');
    expect(
      clearSessionCookie({ url: lanUrl, request: lanRequest }),
    ).not.toContain('; Secure');

    process.env.COOKIE_SECURE = 'true';
    expect(shouldUseSecureCookies({ url: lanUrl, request: lanRequest })).toBe(
      true,
    );
    expect(
      setSessionCookie('sess-http-forced', {
        url: lanUrl,
        request: lanRequest,
      }),
    ).toContain('; Secure');
  });

  it('sets Secure on https: and behind X-Forwarded-Proto: https unless COOKIE_SECURE=false', () => {
    process.env.NODE_ENV = 'production';

    const httpsUrl = new URL('https://feed.example.com/login');
    expect(shouldUseSecureCookies({ url: httpsUrl })).toBe(true);
    expect(setSessionCookie('sess-https', { url: httpsUrl })).toContain(
      '; Secure',
    );
    expect(clearSessionCookie({ url: httpsUrl })).toContain('; Secure');

    const proxyInternalUrl = new URL('http://127.0.0.1:3000/api/login');
    const proxyRequest = new Request(proxyInternalUrl.href, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(
      shouldUseSecureCookies({ url: proxyInternalUrl, request: proxyRequest }),
    ).toBe(true);
    expect(
      setSessionCookie('sess-proxy', {
        url: proxyInternalUrl,
        request: proxyRequest,
      }),
    ).toContain('; Secure');
    expect(
      clearSessionCookie({ url: proxyInternalUrl, request: proxyRequest }),
    ).toContain('; Secure');

    process.env.COOKIE_SECURE = 'false';
    expect(shouldUseSecureCookies({ url: httpsUrl })).toBe(false);
    expect(
      shouldUseSecureCookies({ url: proxyInternalUrl, request: proxyRequest }),
    ).toBe(false);
  });

  it('applies adaptive Secure flags and sanitized returnTo in login form, /api/login, and /api/logout', async () => {
    process.env.NODE_ENV = 'production';
    const { actions: loginActions } =
      await import('../../../routes/login/+page.server.ts');
    const { POST: apiLogin } =
      await import('../../../routes/api/login/+server.ts');
    const { POST: apiLogout } =
      await import('../../../routes/api/logout/+server.ts');

    const setCookies: Array<{
      name: string;
      value: string;
      options: Record<string, unknown>;
    }> = [];
    const formData = new FormData();
    formData.set('password', 'test-lan-password');
    formData.set('returnTo', '/saved?page=2');

    const formUrl = new URL('http://192.168.1.50:3000/login');
    const formRequest = new Request(formUrl.href, {
      method: 'POST',
      body: formData,
    });

    await expect(
      loginActions.default({
        request: formRequest,
        url: formUrl,
        getClientAddress: () => '192.168.1.50',
        cookies: {
          set: (
            name: string,
            value: string,
            options: Record<string, unknown>,
          ) => setCookies.push({ name, value, options }),
        },
      } as unknown as Parameters<typeof loginActions.default>[0]),
    ).rejects.toMatchObject({
      status: 303,
      location: '/saved?page=2',
    });

    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toMatchObject({
      name: getSessionCookieName(),
      options: {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: false,
        maxAge: SESSION_MAX_AGE_MS / 1000,
      },
    });

    const apiHttpUrl = new URL(
      'http://192.168.1.50:3000/api/login?returnTo=%2Finbox',
    );
    const apiHttpRes = await apiLogin({
      url: apiHttpUrl,
      request: new Request(apiHttpUrl.href, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-lan-password' }),
      }),
      getClientAddress: () => '192.168.1.50',
    } as unknown as Parameters<typeof apiLogin>[0]);
    expect(apiHttpRes.status).toBe(200);
    expect(apiHttpRes.headers.get('set-cookie')).not.toContain('; Secure');
    await expect(apiHttpRes.json()).resolves.toEqual({
      success: true,
      returnTo: '/inbox',
    });

    const apiProxyUrl = new URL('http://127.0.0.1:3000/api/login');
    const apiProxyRes = await apiLogin({
      url: apiProxyUrl,
      request: new Request(apiProxyUrl.href, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({
          password: 'test-lan-password',
          returnTo: '//evil.example',
        }),
      }),
      getClientAddress: () => '192.168.1.50',
    } as unknown as Parameters<typeof apiLogin>[0]);
    expect(apiProxyRes.headers.get('set-cookie')).toContain('; Secure');
    await expect(apiProxyRes.json()).resolves.toEqual({
      success: true,
      returnTo: '/',
    });

    const logoutProxyRes = await apiLogout({
      url: new URL('http://127.0.0.1:3000/api/logout'),
      request: new Request('http://127.0.0.1:3000/api/logout', {
        method: 'POST',
        headers: { 'x-forwarded-proto': 'https' },
      }),
      cookies: { get: () => undefined },
    } as unknown as Parameters<typeof apiLogout>[0]);
    expect(logoutProxyRes.headers.get('set-cookie')).toContain('; Secure');
  });

  it('extends expires_at across 35 daily visits with at most 1 DB write per 24h and never renews expired sessions', async () => {
    const db = getDb();
    const t0 = Date.UTC(2026, 0, 1, 8, 0, 0);
    const created = createSession(t0);

    let updateCount = 0;
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.trim().toUpperCase().startsWith('UPDATE SESSIONS')) {
        updateCount += 1;
      }
      return originalPrepare(sql);
    }) as typeof db.prepare);

    // Multiple visits within the first 24 hours do not write to SQLite
    expect(validateSession(created.id, t0 + 60_000)?.renewed).toBe(false);
    expect(validateSession(created.id, t0 + 12 * 3600_000)?.renewed).toBe(
      false,
    );
    expect(
      validateSession(created.id, t0 + SESSION_RENEWAL_INTERVAL_MS - 1)
        ?.renewed,
    ).toBe(false);
    expect(updateCount).toBe(0);

    // Simulate visiting once per day across 35 days (plus an extra intra-day visit each day)
    let currentNow = t0;
    for (let day = 1; day <= 35; day += 1) {
      currentNow = t0 + day * SESSION_RENEWAL_INTERVAL_MS;
      const renewed = validateSession(created.id, currentNow);
      expect(renewed).not.toBeNull();
      expect(renewed?.renewed).toBe(true);
      expect(renewed?.expiresAt.getTime()).toBe(
        currentNow + SESSION_MAX_AGE_MS,
      );

      const intraDay = validateSession(created.id, currentNow + 2 * 3600_000);
      expect(intraDay).not.toBeNull();
      expect(intraDay?.renewed).toBe(false);
    }

    // Exactly 1 UPDATE per 24-hour day across 35 days
    expect(updateCount).toBe(35);

    const rowAtDay35 = originalPrepare(
      'SELECT expires_at FROM sessions WHERE id = ?',
    ).get(created.id) as { expires_at: number } | undefined;
    expect(rowAtDay35?.expires_at).toBe(currentNow + SESSION_MAX_AGE_MS);

    // After 30 full idle days following day 35, session expires, is deleted, and cannot renew
    const expiredNow = currentNow + SESSION_MAX_AGE_MS;
    expect(validateSession(created.id, expiredNow)).toBeNull();
    expect(updateCount).toBe(35);
    expect(
      originalPrepare('SELECT id FROM sessions WHERE id = ?').get(created.id),
    ).toBeUndefined();
  });

  it('refreshes session cookie Max-Age and sets adaptive CSRF cookie in hooks.server.ts', async () => {
    process.env.NODE_ENV = 'production';
    const { handle } = await import('../../../hooks.server.ts');

    const t0 = Date.now() - SESSION_RENEWAL_INTERVAL_MS - 5_000;
    const session = createSession(t0);

    const cookieSets: Array<{
      name: string;
      value: string;
      options: Record<string, unknown>;
    }> = [];
    const cookieDeletes: Array<{
      name: string;
      options: Record<string, unknown>;
    }> = [];

    const httpUrl = new URL('http://192.168.1.50:3000/inbox');
    const event = {
      url: httpUrl,
      request: new Request(httpUrl.href),
      locals: {} as App.Locals,
      cookies: {
        get: (name: string) =>
          name === getSessionCookieName() ? session.id : undefined,
        set: (name: string, value: string, options: Record<string, unknown>) =>
          cookieSets.push({ name, value, options }),
        delete: (name: string, options: Record<string, unknown>) =>
          cookieDeletes.push({ name, options }),
      },
    };

    const response = await handle({
      event: event as unknown as Parameters<typeof handle>[0]['event'],
      resolve: async () => new Response('ok'),
    });
    expect(response.status).toBe(200);
    expect(event.locals.sessionId).toBe(session.id);
    expect(cookieDeletes).toEqual([]);
    expect(cookieSets).toEqual([
      expect.objectContaining({
        name: CSRF_COOKIE_NAME,
        options: expect.objectContaining({
          sameSite: 'strict',
          httpOnly: false,
          secure: false,
        }),
      }),
      expect.objectContaining({
        name: getSessionCookieName(),
        value: session.id,
        options: expect.objectContaining({
          sameSite: 'lax',
          httpOnly: true,
          secure: false,
          maxAge: SESSION_MAX_AGE_MS / 1000,
        }),
      }),
    ]);
  });

  it('derives a one-way s_-prefixed client session fingerprint that never equals raw sessionId or offline', () => {
    const previousAppSecret = process.env.APP_SECRET;
    try {
      process.env.APP_SECRET =
        'secret-a-for-client-session-fingerprint-32chars';
      const rawA = '11111111-2222-4333-8444-555555555555';
      const rawB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

      const derivedA1 = deriveClientSessionId(rawA);
      const derivedA2 = deriveClientSessionId(rawA);
      const derivedB = deriveClientSessionId(rawB);
      const derivedOffline = deriveClientSessionId('offline');

      expect(derivedA1).toMatch(/^s_[A-Za-z0-9_-]{32,}$/);
      expect(derivedA1).toBe(derivedA2);
      expect(derivedA1).not.toBe(rawA);
      expect(derivedA1).not.toBe('offline');
      expect(derivedA1).not.toContain(rawA);
      expect(derivedB).toMatch(/^s_[A-Za-z0-9_-]{32,}$/);
      expect(derivedB).not.toBe(derivedA1);
      expect(derivedOffline).toMatch(/^s_[A-Za-z0-9_-]{32,}$/);
      expect(derivedOffline).not.toBe('offline');

      // Rotating APP_SECRET changes the derived fingerprint
      process.env.APP_SECRET =
        'secret-b-for-client-session-fingerprint-32chars';
      const derivedARotated = deriveClientSessionId(rawA);
      expect(derivedARotated).toMatch(/^s_[A-Za-z0-9_-]{32,}$/);
      expect(derivedARotated).not.toBe(derivedA1);
      expect(derivedARotated).not.toBe(rawA);

      // Empty/unset APP_SECRET still derives a deterministic process-scoped token
      process.env.APP_SECRET = '';
      const fallbackA1 = deriveClientSessionId(rawA);
      const fallbackA2 = deriveClientSessionId(rawA);
      const fallbackB = deriveClientSessionId(rawB);
      expect(fallbackA1).toMatch(/^s_[A-Za-z0-9_-]{32,}$/);
      expect(fallbackA1).toBe(fallbackA2);
      expect(fallbackA1).not.toBe(rawA);
      expect(fallbackA1).not.toBe('offline');
      expect(fallbackA1).not.toBe(fallbackB);
    } finally {
      if (previousAppSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = previousAppSecret;
    }
  });
});
