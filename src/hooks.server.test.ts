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
});
