import { afterEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SafeFetchError,
  createPinnedLookup,
  fetchPinned,
  fetchSafe,
  isPermanentSafeFetchError,
  isPrivateIpAddress,
  readResponseText,
  retryAtFromHeader,
  validatePublicUrl,
} from './network';

async function startLocalServer(
  handler: http.RequestListener,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

describe('safe server-side networking', () => {
  const activeServers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    while (activeServers.length > 0) {
      const close = activeServers.pop();
      if (close) await close();
    }
  });

  it('recognizes private, loopback, link-local, and mapped addresses', () => {
    expect(isPrivateIpAddress('10.0.0.4')).toBe(true);
    expect(isPrivateIpAddress('127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('169.254.169.254')).toBe(true);
    expect(isPrivateIpAddress('0.0.0.0')).toBe(true);
    expect(isPrivateIpAddress('100.64.0.1')).toBe(true);
    expect(isPrivateIpAddress('172.16.0.1')).toBe(true);
    expect(isPrivateIpAddress('192.168.1.1')).toBe(true);
    expect(isPrivateIpAddress('224.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('::')).toBe(true);
    expect(isPrivateIpAddress('::1')).toBe(true);
    expect(isPrivateIpAddress('[::1]')).toBe(true);
    expect(isPrivateIpAddress('fc00::1')).toBe(true);
    expect(isPrivateIpAddress('fd00::1')).toBe(true);
    expect(isPrivateIpAddress('fe80::1')).toBe(true);
    expect(isPrivateIpAddress('fe80::1%eth0')).toBe(true);
    expect(isPrivateIpAddress('2001:db8::1')).toBe(true);
    expect(isPrivateIpAddress('ff02::1')).toBe(true);
    expect(isPrivateIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('::ffff:8.8.8.8')).toBe(false);
    expect(isPrivateIpAddress('198.51.100.1')).toBe(true);
    expect(isPrivateIpAddress('198.51.101.1')).toBe(false);
    expect(isPrivateIpAddress('198.51.0.1')).toBe(false);
    expect(isPrivateIpAddress('1.1.1.1')).toBe(false);
    expect(isPrivateIpAddress('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateIpAddress('')).toBe(true);
    expect(isPrivateIpAddress('not-an-ip')).toBe(true);
    expect(isPrivateIpAddress('999.999.999.999')).toBe(true);
  });

  it('rejects private destinations and embedded credentials', () => {
    expect(() => validatePublicUrl('http://localhost:3000/feed')).toThrow(
      /private network/i,
    );
    expect(() => validatePublicUrl('http://127.0.0.1/feed')).toThrow(
      /private network/i,
    );
    expect(() =>
      validatePublicUrl('https://user:pass@example.com/feed'),
    ).toThrow(/credentials/i);
  });

  it('blocks redirects into private networks before making the next request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/private' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchSafe('https://1.1.1.1/feed')).rejects.toMatchObject({
      code: 'private_network',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('pins the validated DNS addresses into the request dispatcher', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(
      async () =>
        [
          { address: '8.8.8.8', family: 4 },
          { address: '8.8.4.4', family: 4 },
        ] as never,
    );
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);

    const { response } = await fetchSafe('https://rebind.example/feed');

    expect(lookup).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    expect(fetchMock.mock.calls[0][1]).toHaveProperty('dispatcher');

    const pinnedLookup = createPinnedLookup([
      { address: '8.8.8.8', family: 4 },
      { address: '8.8.4.4', family: 4 },
    ]);
    const callback = vi.fn();
    pinnedLookup('rebind.example', { all: false }, callback);
    expect(callback).toHaveBeenCalledWith(null, '8.8.8.8', 4);
    pinnedLookup('rebind.example', { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [
      { address: '8.8.8.8', family: 4 },
      { address: '8.8.4.4', family: 4 },
    ]);

    await response.body?.cancel();
  });

  it('streams 200 responses through the real Undici dispatcher using pinned addresses', async () => {
    let observedHost: string | undefined;
    const server = await startLocalServer((req, res) => {
      observedHost = req.headers.host;
      res.writeHead(200, {
        'content-type': 'application/rss+xml; charset=utf-8',
        'x-test-header': 'pinned-ok',
      });
      res.write('<rss><channel>');
      setTimeout(() => {
        res.end('<title>Pinned</title></channel></rss>');
      }, 5);
    });
    activeServers.push(server.close);

    const response = await fetchPinned(
      new URL(`http://pinned.example:${server.port}/feed.xml`),
      { headers: { accept: 'application/rss+xml' } },
      [{ address: '127.0.0.1', family: 4 }],
    );

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-test-header')).toBe('pinned-ok');
    expect(observedHost).toBe(`pinned.example:${server.port}`);
    await expect(readResponseText(response, 1024)).resolves.toBe(
      '<rss><channel><title>Pinned</title></channel></rss>',
    );
  });

  it('returns manual 302 redirects and empty 204 responses as global Response instances', async () => {
    let requests = 0;
    const server = await startLocalServer((req, res) => {
      requests += 1;
      if (req.url === '/empty') {
        res.writeHead(204, { 'x-empty': 'true' });
        res.end();
        return;
      }
      res.writeHead(302, {
        location: `http://pinned.example:${server.port}/target`,
      });
      res.end();
    });
    activeServers.push(server.close);

    const redirectResponse = await fetchPinned(
      new URL(`http://pinned.example:${server.port}/start`),
      {},
      [{ address: '127.0.0.1', family: 4 }],
    );
    expect(redirectResponse).toBeInstanceOf(Response);
    expect(redirectResponse.status).toBe(302);
    expect(redirectResponse.headers.get('location')).toBe(
      `http://pinned.example:${server.port}/target`,
    );
    await redirectResponse.body?.cancel();
    expect(requests).toBe(1);

    const emptyResponse = await fetchPinned(
      new URL(`http://pinned.example:${server.port}/empty`),
      {},
      [{ address: '127.0.0.1', family: 4 }],
    );
    expect(emptyResponse).toBeInstanceOf(Response);
    expect(emptyResponse.status).toBe(204);
    expect(emptyResponse.body).toBeNull();
    expect(emptyResponse.headers.get('x-empty')).toBe('true');
  });

  it('uses globalThis.fetch when spied with vi.spyOn and resumes Undici fetch after restore', async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('live-socket');
    });
    activeServers.push(server.close);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('spied-response', { status: 200 }));

    const mocked = await fetchPinned(
      new URL(`http://pinned.example:${server.port}/spied`),
      {},
      [{ address: '127.0.0.1', family: 4 }],
    );
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
    expect(fetchSpy.mock.calls[0][1]).toHaveProperty('dispatcher');
    expect(mocked).toBeInstanceOf(Response);
    await expect(mocked.text()).resolves.toBe('spied-response');

    fetchSpy.mockRestore();

    const live = await fetchPinned(
      new URL(`http://pinned.example:${server.port}/live`),
      {},
      [{ address: '127.0.0.1', family: 4 }],
    );
    expect(live).toBeInstanceOf(Response);
    await expect(live.text()).resolves.toBe('live-socket');
  });

  it('keeps unmocked Undici requests working even if globalThis.fetch was stubbed before module import', async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('after-unstub');
    });
    activeServers.push(server.close);

    vi.resetModules();
    const earlyMock = vi
      .fn()
      .mockResolvedValue(new Response('early-stub', { status: 200 }));
    vi.stubGlobal('fetch', earlyMock);

    const freshNetwork = await import('./network');
    const stubbed = await freshNetwork.fetchPinned(
      new URL(`http://pinned.example:${server.port}/early`),
      {},
      [{ address: '127.0.0.1', family: 4 }],
    );
    expect(earlyMock).toHaveBeenCalledOnce();
    await expect(stubbed.text()).resolves.toBe('early-stub');

    vi.unstubAllGlobals();

    const unmocked = await freshNetwork.fetchPinned(
      new URL(`http://pinned.example:${server.port}/after`),
      {},
      [{ address: '127.0.0.1', family: 4 }],
    );
    expect(unmocked).toBeInstanceOf(Response);
    await expect(unmocked.text()).resolves.toBe('after-unstub');
  });

  it('limits streamed response bodies', async () => {
    await expect(
      readResponseText(new Response('12345'), 4),
    ).rejects.toMatchObject({
      code: 'response_too_large',
    });
  });

  it('flags permanentRedirect only when redirectCount > 0 and every hop is 301 or 308', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );

    const runChain = async (statuses: number[]) => {
      const fetchMock = vi.fn();
      statuses.forEach((status, index) => {
        fetchMock.mockResolvedValueOnce(
          new Response(null, {
            status,
            headers: {
              location: `https://publisher.example/hop-${index + 1}`,
            },
          }),
        );
      });
      fetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      const result = await fetchSafe('https://origin.example/feed.xml');
      await result.response.body?.cancel();
      return result;
    };

    expect(await runChain([])).toMatchObject({
      finalUrl: 'https://origin.example/feed.xml',
      permanentRedirect: false,
    });
    expect(await runChain([301])).toMatchObject({
      finalUrl: 'https://publisher.example/hop-1',
      permanentRedirect: true,
    });
    expect(await runChain([308])).toMatchObject({
      finalUrl: 'https://publisher.example/hop-1',
      permanentRedirect: true,
    });
    expect(await runChain([301, 308])).toMatchObject({
      finalUrl: 'https://publisher.example/hop-2',
      permanentRedirect: true,
    });
    expect(await runChain([302])).toMatchObject({
      finalUrl: 'https://publisher.example/hop-1',
      permanentRedirect: false,
    });
    expect(await runChain([303])).toMatchObject({
      permanentRedirect: false,
    });
    expect(await runChain([307])).toMatchObject({
      permanentRedirect: false,
    });
    expect(await runChain([301, 302])).toMatchObject({
      finalUrl: 'https://publisher.example/hop-2',
      permanentRedirect: false,
    });
    expect(await runChain([308, 307])).toMatchObject({
      permanentRedirect: false,
    });
    expect(await runChain([302, 301])).toMatchObject({
      permanentRedirect: false,
    });
  });

  it('blocks unmocked external fetch, DNS, and pinned socket calls while allowing loopback HTTP servers', async () => {
    await expect(fetch('https://models.dev/api.json')).rejects.toThrow(
      /blocked live network fetch/i,
    );
    await expect(dns.lookup('models.dev')).rejects.toMatchObject({
      code: 'ENOTFOUND',
    });
    await expect(fetchSafe('https://1.1.1.1/feed')).rejects.toSatisfy(
      (err: unknown) => {
        const cause = err instanceof Error ? err.cause : undefined;
        return (
          cause instanceof Error &&
          /blocked live network socket/i.test(cause.message)
        );
      },
    );

    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('loopback-ok');
    });
    activeServers.push(server.close);

    const response = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(await response.text()).toBe('loopback-ok');
  });

  it('strips Authorization, Cookie, and Proxy-Authorization on cross-origin redirects and cross-origin proxy routing while preserving same-origin hops', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );

    const readSentHeaders = (callInit: RequestInit | undefined) => {
      const headers = new Headers(callInit?.headers);
      return {
        authorization: headers.get('authorization'),
        cookie: headers.get('cookie'),
        proxyAuthorization: headers.get('proxy-authorization'),
        accept: headers.get('accept'),
      };
    };

    const basicHeader = [
      'Basic',
      Buffer.from('acct:tok').toString('base64'),
    ].join(' ');

    // 1. Same-origin 301 keeps credentials, then cross-origin 301 -> bounce-back 302 strips and keeps stripped
    const redirectFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://origin-a.example/v2/rss.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://origin-b.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://origin-a.example/final.xml' },
        }),
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', redirectFetch);

    const chainRes = await fetchSafe(
      'https://origin-a.example/v1/rss.xml',
      {
        headers: {
          Authorization: basicHeader,
          Cookie: 'sid=secret-cookie',
          'Proxy-Authorization': basicHeader,
          Accept: 'application/rss+xml',
        },
      },
      { maxRedirects: 3 },
    );
    await chainRes.response.body?.cancel();

    expect(readSentHeaders(redirectFetch.mock.calls[0]?.[1])).toEqual({
      authorization: basicHeader,
      cookie: 'sid=secret-cookie',
      proxyAuthorization: basicHeader,
      accept: 'application/rss+xml',
    });
    expect(readSentHeaders(redirectFetch.mock.calls[1]?.[1])).toEqual({
      authorization: basicHeader,
      cookie: 'sid=secret-cookie',
      proxyAuthorization: basicHeader,
      accept: 'application/rss+xml',
    });
    expect(readSentHeaders(redirectFetch.mock.calls[2]?.[1])).toEqual({
      authorization: null,
      cookie: null,
      proxyAuthorization: null,
      accept: 'application/rss+xml',
    });
    expect(readSentHeaders(redirectFetch.mock.calls[3]?.[1])).toEqual({
      authorization: null,
      cookie: null,
      proxyAuthorization: null,
      accept: 'application/rss+xml',
    });

    // 2. Routing through a cross-origin proxyBaseUrl strips sensitive headers immediately
    const proxyFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('proxied', { status: 200 }));
    vi.stubGlobal('fetch', proxyFetch);

    const proxiedRes = await fetchSafe(
      'https://private-feed.example/rss.xml',
      {
        headers: {
          Authorization: basicHeader,
          Cookie: 'sid=secret-cookie',
          Accept: 'application/rss+xml',
        },
      },
      {
        maxRedirects: 2,
        proxyBaseUrl: 'https://relay-proxy.example/fetch',
      },
    );
    await proxiedRes.response.body?.cancel();

    expect(readSentHeaders(proxyFetch.mock.calls[0]?.[1])).toEqual({
      authorization: null,
      cookie: null,
      proxyAuthorization: null,
      accept: 'application/rss+xml',
    });
  });

  it('parses Retry-After headers with a positive-timestamp guard and classifies permanent SafeFetchErrors', () => {
    const before = Date.now();
    const zeroDelay = retryAtFromHeader('0');
    expect(zeroDelay).toBeGreaterThanOrEqual(before);
    expect(retryAtFromHeader('30')).toBeGreaterThanOrEqual(before + 30_000);
    expect(retryAtFromHeader(null)).toBeUndefined();
    expect(retryAtFromHeader('')).toBeUndefined();
    expect(retryAtFromHeader('not-a-date')).toBeUndefined();
    expect(retryAtFromHeader('Thu, 01 Jan 1970 00:00:00 GMT')).toBeUndefined();
    expect(retryAtFromHeader('Wed, 31 Dec 1969 23:59:59 GMT')).toBeUndefined();
    expect(retryAtFromHeader('Tue, 02 Jan 2035 00:00:00 GMT')).toBe(
      Date.parse('Tue, 02 Jan 2035 00:00:00 GMT'),
    );

    expect(
      isPermanentSafeFetchError(
        new SafeFetchError('DNS failed', 'dns_failure'),
      ),
    ).toBe(false);
    expect(
      isPermanentSafeFetchError(
        new SafeFetchError('Private host', 'private_network'),
      ),
    ).toBe(true);
    expect(
      isPermanentSafeFetchError(
        new SafeFetchError('Unsupported type', 'unsupported_content_type'),
      ),
    ).toBe(true);
    expect(isPermanentSafeFetchError(new Error('Generic error'))).toBe(false);
  });

  it('aborts 301/308 redirect loops immediately on the cycle hop with permanent too_many_redirects', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );

    const loopFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://loop-b.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://loop-a.example/feed.xml' },
        }),
      );
    vi.stubGlobal('fetch', loopFetch);

    await expect(
      fetchSafe('https://loop-a.example/feed.xml', {}, { maxRedirects: 4 }),
    ).rejects.toMatchObject({
      code: 'too_many_redirects',
      message: 'Redirect loop detected',
    });
    expect(loopFetch).toHaveBeenCalledTimes(2);
    expect(
      isPermanentSafeFetchError(
        new SafeFetchError('Redirect loop detected', 'too_many_redirects'),
      ),
    ).toBe(true);
  });
});
