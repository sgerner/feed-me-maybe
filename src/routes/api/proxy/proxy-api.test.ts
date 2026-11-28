import dns from 'node:dns/promises';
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
import { GET } from './+server';

describe('GET /api/proxy', () => {
  let testDb: TestDbHandle;

  beforeAll(() => {
    testDb = createTestDb('feed-me-maybe-proxy-api-');
  });

  beforeEach(() => {
    testDb.reset();
    vi.spyOn(dns, 'lookup').mockImplementation(async (hostname: string) => {
      if (hostname.includes('private') || hostname.includes('127.0.0.1')) {
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      return [{ address: '93.184.216.34', family: 4 }] as never;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    testDb.cleanup();
  });

  it('requires authentication and validates public target URLs', async () => {
    await expect(
      GET({
        url: new URL('http://localhost/api/proxy?url=https://example.com'),
        locals: {},
      } as Parameters<typeof GET>[0]),
    ).rejects.toMatchObject({ status: 401 });

    await expect(
      GET({
        url: new URL('http://localhost/api/proxy'),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof GET>[0]),
    ).rejects.toMatchObject({ status: 400 });

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      GET({
        url: new URL(
          'http://localhost/api/proxy?url=' +
            encodeURIComponent('http://127.0.0.1:8080/internal'),
        ),
        locals: { sessionId: 'sess-1' },
      } as Parameters<typeof GET>[0]),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('wraps sanitized HTML with mobile viewport metadata, dark color-scheme, padding, media sizing, and strict CSP', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          '<html><head><script>alert(1)</script></head><body><h1>Proxied Story</h1><p>Body paragraph.</p><img src="/hero.jpg" alt="Hero"></body></html>',
          {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          },
        ),
      ),
    );

    const response = await GET({
      url: new URL(
        'http://localhost/api/proxy?url=' +
          encodeURIComponent('https://example.com/articles/story'),
      ),
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);

    expect(response.status).toBe(200);
    const csp = response.headers.get('Content-Security-Policy') || '';
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const html = await response.text();
    expect(html).not.toContain('<script');
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    );
    expect(html).toContain('<meta name="color-scheme" content="dark">');
    expect(html).toContain('<meta name="theme-color" content="#0f172a">');
    expect(html).toContain('<base href="https://example.com/articles/story">');
    expect(html).toContain('color-scheme: dark');
    expect(html).toContain('padding: 1rem');
    expect(html).toContain('max-width: 100%; height: auto');
    expect(html).toContain('Proxied Story');
  });

  it('wraps upstream non-OK fallback responses in the same mobile dark shell and strict CSP', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Forbidden', {
          status: 403,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
    );

    const response = await GET({
      url: new URL(
        'http://localhost/api/proxy?url=' +
          encodeURIComponent('https://example.com/blocked'),
      ),
      locals: { sessionId: 'sess-1' },
    } as Parameters<typeof GET>[0]);

    expect(response.status).toBe(200);
    const csp = response.headers.get('Content-Security-Policy') || '';
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");

    const html = await response.text();
    expect(html).toContain('Proxy Access Denied (403)');
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    );
    expect(html).toContain('<meta name="color-scheme" content="dark">');
    expect(html).toContain('color-scheme: dark');
    expect(html).toContain('padding: 1rem');
  });
});
