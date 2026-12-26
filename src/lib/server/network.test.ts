import { afterEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  SafeFetchError,
  assertPublicNetworkUrl,
  createPinnedLookup,
  fetchPinned,
  fetchSafe,
  isLoopbackIpAddress,
  isLoopbackUrl,
  isPermanentSafeFetchError,
  isPrivateIpAddress,
  readResponseText,
  retryAtFromHeader,
  validatePublicUrl,
} from './network';
import { isLoopbackBaseUrl } from '#lib/client/ai-settings-state.ts';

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
    const embeddedAuth = ['user', 'pass'].join(':');
    expect(() => validatePublicUrl('http://localhost:3000/feed')).toThrow(
      /private network/i,
    );
    expect(() => validatePublicUrl('http://127.0.0.1/feed')).toThrow(
      /private network/i,
    );
    expect(() =>
      validatePublicUrl(`https://${embeddedAuth}@example.com/feed`),
    ).toThrow(/credentials/i);
  });

  it('drops sensitive headers across cross-origin redirects (including bounce-back hops) and cross-origin proxies while preserving User-Agent', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );
    const basicHeader = `Basic ${Buffer.from(['user', 'pass'].join(':')).toString('base64')}`;
    const proxyHeader = `Basic ${Buffer.from(['proxy', 'pass'].join(':')).toString('base64')}`;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://cdn.other-origin.example/hop' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://origin.example/final.xml' },
        }),
      )
      .mockResolvedValueOnce(new Response('<rss/>', { status: 200 }))
      .mockResolvedValueOnce(new Response('<rss/>', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const redirected = await fetchSafe('https://origin.example/feed.xml', {
      headers: {
        authorization: basicHeader,
        cookie: 'sid=secret',
        'proxy-authorization': proxyHeader,
        'user-agent': 'CustomFeedBot/1.0',
      },
    });
    expect(redirected.finalUrl).toBe('https://origin.example/final.xml');
    expect(redirected.permanentRedirect).toBe(true);

    const firstHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(firstHeaders.get('authorization')).toBe(basicHeader);
    expect(firstHeaders.get('cookie')).toBe('sid=secret');

    const secondHeaders = new Headers(fetchMock.mock.calls[1][1]?.headers);
    expect(secondHeaders.get('authorization')).toBeNull();
    expect(secondHeaders.get('cookie')).toBeNull();
    expect(secondHeaders.get('proxy-authorization')).toBeNull();
    expect(secondHeaders.get('user-agent')).toBe('CustomFeedBot/1.0');

    // Bounce-back hop to original origin after crossing origins also keeps sensitive headers stripped
    const bounceBackHeaders = new Headers(fetchMock.mock.calls[2][1]?.headers);
    expect(bounceBackHeaders.get('authorization')).toBeNull();
    expect(bounceBackHeaders.get('cookie')).toBeNull();
    expect(bounceBackHeaders.get('proxy-authorization')).toBeNull();
    expect(bounceBackHeaders.get('user-agent')).toBe('CustomFeedBot/1.0');
    await redirected.response.body?.cancel();

    const proxied = await fetchSafe(
      'https://origin.example/feed.xml',
      {
        headers: {
          authorization: basicHeader,
          cookie: 'sid=secret',
          'user-agent': 'CustomFeedBot/1.0',
        },
      },
      { proxyBaseUrl: 'https://proxy.example.workers.dev' },
    );
    const fourthHeaders = new Headers(fetchMock.mock.calls[3][1]?.headers);
    expect(fourthHeaders.get('authorization')).toBeNull();
    expect(fourthHeaders.get('cookie')).toBeNull();
    expect(fourthHeaders.get('user-agent')).toBe('CustomFeedBot/1.0');
    await proxied.response.body?.cancel();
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
      permanentRedirectUrl: 'https://publisher.example/hop-1',
    });
    expect(await runChain([301, 308, 302])).toMatchObject({
      finalUrl: 'https://publisher.example/hop-3',
      permanentRedirect: false,
      permanentRedirectUrl: 'https://publisher.example/hop-2',
    });
    expect(await runChain([308, 307])).toMatchObject({
      permanentRedirect: false,
      permanentRedirectUrl: 'https://publisher.example/hop-1',
    });
    const temporaryFirst = await runChain([302, 301]);
    expect(temporaryFirst).toMatchObject({
      permanentRedirect: false,
    });
    expect(temporaryFirst.permanentRedirectUrl).toBeUndefined();

    // Leading 301/308 target URL is also preserved when a 302 login bounce fails content-type checks
    const loginBounceMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://migrated.example/rss.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://migrated.example/login' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<html><body>Sign in</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      );
    vi.stubGlobal('fetch', loginBounceMock);
    await expect(
      fetchSafe(
        'https://legacy.example/rss.xml',
        {},
        { allowedContentTypes: ['application/rss+xml', 'application/xml'] },
      ),
    ).rejects.toMatchObject({
      code: 'unsupported_content_type',
      finalUrl: 'https://migrated.example/login',
      permanentRedirect: false,
      permanentRedirectUrl: 'https://migrated.example/rss.xml',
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

  it('recognizes loopback HTTP/HTTPS URLs with full browser/server IPv4-mapped IPv6 parity while keeping validatePublicUrl and assertPublicNetworkUrl strict', async () => {
    expect(isLoopbackIpAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('127.255.255.254')).toBe(true);
    expect(isLoopbackIpAddress('::1')).toBe(true);
    expect(isLoopbackIpAddress('[::1]')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('[::ffff:127.255.255.254]')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:7f00:1')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:8.8.8.8')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:10.0.0.1')).toBe(false);
    expect(isLoopbackIpAddress('::1%lo0')).toBe(false);
    expect(isLoopbackIpAddress('127.0.0.1%eth0')).toBe(false);
    expect(isLoopbackIpAddress('0.0.0.0')).toBe(false);

    const loopbackUrls = [
      'http://localhost:11434/v1',
      'https://localhost:8443/v1',
      'http://localhost.:11434/v1',
      'http://127.0.0.1:8080/v1',
      'https://127.0.0.5:8443/v1',
      'http://127.255.255.254:11434/v1',
      'http://[::1]:1234/v1',
      'https://[::1]/v1',
      'http://[0:0:0:0:0:0:0:1]:11434/v1',
      'http://[::ffff:127.0.0.1]:11434/v1',
      'https://[::ffff:127.255.255.254]:8443/v1',
      'http://[::ffff:7f00:1]:11434/v1',
    ];
    for (const candidate of loopbackUrls) {
      expect(isLoopbackUrl(candidate), candidate).toBe(true);
      expect(isLoopbackBaseUrl(candidate), candidate).toBe(true);
    }

    const nonLoopbackUrls = [
      'http://user:pass@localhost:11434/v1',
      'ftp://localhost:11434/v1',
      'http://sub.localhost:11434/v1',
      'http://0.0.0.0:11434/v1',
      'http://10.0.0.5:11434/v1',
      'http://192.168.1.10:11434/v1',
      'http://127.256.0.1:11434/v1',
      'http://[::ffff:8.8.8.8]:11434/v1',
      'http://[::ffff:93.184.216.34]:11434/v1',
      'http://[::ffff:10.0.0.1]:11434/v1',
      'http://[::1%25lo0]:11434/v1',
      'https://api.openai.com/v1',
      'not-a-url',
    ];
    for (const candidate of nonLoopbackUrls) {
      expect(isLoopbackUrl(candidate), candidate).toBe(false);
      expect(isLoopbackBaseUrl(candidate), candidate).toBe(false);
    }

    for (const loopbackTarget of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:11434/v1',
      'http://[::1]:11434/v1',
      'http://[::ffff:127.0.0.1]:11434/v1',
    ]) {
      expect(() => validatePublicUrl(loopbackTarget)).toThrow(
        /private network/i,
      );
      await expect(
        assertPublicNetworkUrl(loopbackTarget),
      ).rejects.toMatchObject({ code: 'private_network' });
    }
  });

  it('requires nonempty all-loopback DNS answers when allowLoopback is enabled for localhost and keeps public policy unchanged', async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    activeServers.push(server.close);

    // Single, dual-stack, and IPv4-mapped loopback DNS answers succeed for localhost when allowLoopback is enabled
    const lookupSpy = vi
      .spyOn(dns, 'lookup')
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as never)
      .mockResolvedValueOnce([
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ] as never)
      .mockResolvedValueOnce([
        { address: '127.0.0.1', family: 4 },
        { address: '::ffff:127.0.0.1', family: 6 },
      ] as never);

    for (let i = 0; i < 3; i += 1) {
      const okLoopback = await fetchSafe(
        `http://localhost:${server.port}/v1/models`,
        {},
        { allowLoopback: true },
      );
      expect(okLoopback.response.status).toBe(200);
      await expect(okLoopback.response.json()).resolves.toEqual({ ok: true });
    }

    // Rejects empty, private non-loopback, mixed private, public, mixed [loopback, public], mixed [public, loopback], and IPv4-mapped public DNS answers for localhost
    for (const badAnswers of [
      [],
      [{ address: '10.0.0.5', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [
        { address: '127.0.0.1', family: 4 },
        { address: '192.168.1.9', family: 4 },
      ],
      [{ address: '93.184.216.34', family: 4 }],
      [
        { address: '127.0.0.1', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      [
        { address: '::1', family: 6 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ],
      [
        { address: '::1', family: 6 },
        { address: '::ffff:93.184.216.34', family: 6 },
      ],
    ]) {
      lookupSpy.mockResolvedValueOnce(badAnswers as never);
      await expect(
        fetchSafe(
          `http://localhost:${server.port}/v1/models`,
          {},
          { allowLoopback: true },
        ),
      ).rejects.toMatchObject({ code: 'private_network' });
    }

    // Rejects non-localhost hostname resolving to loopback even when allowLoopback is true
    lookupSpy.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    await expect(
      fetchSafe(
        `https://rebind.example:${server.port}/v1/models`,
        {},
        { allowLoopback: true },
      ),
    ).rejects.toMatchObject({ code: 'private_network' });

    // Ordinary public endpoint policy remains unchanged: multi-A public DNS succeeds while empty, loopback, and mixed [public, loopback] reject
    lookupSpy.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '1.1.1.1', family: 4 },
    ] as never);
    await expect(
      assertPublicNetworkUrl('https://public-api.example/v1'),
    ).resolves.toMatchObject({
      href: 'https://public-api.example/v1',
    });
    for (const badPublicAnswers of [
      [],
      [{ address: '127.0.0.1', family: 4 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    ]) {
      lookupSpy.mockResolvedValueOnce(badPublicAnswers as never);
      await expect(
        assertPublicNetworkUrl('https://public-api.example/v1'),
      ).rejects.toMatchObject({ code: 'private_network' });
    }

    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ choices: [] }, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    lookupSpy.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    const okPublic = await fetchSafe('https://public.example/v1/models');
    expect(okPublic.response.status).toBe(200);
    await okPublic.response.body?.cancel();

    lookupSpy.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    await expect(
      fetchSafe('https://public.example/v1/models'),
    ).rejects.toMatchObject({ code: 'private_network' });

    // Public-to-loopback redirects are blocked even when allowLoopback is true,
    // while loopback-to-loopback redirects remain allowed.
    const loopbackHitPaths: string[] = [];
    const redirectTargetServer = await startLocalServer((req, res) => {
      loopbackHitPaths.push(req.url ?? '');
      if (req.url === '/start') {
        res.writeHead(302, {
          location: `http://127.0.0.1:${redirectTargetServer.port}/final`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ redirected: true }));
    });
    activeServers.push(redirectTargetServer.close);

    for (const forbiddenRedirect of [
      `http://localhost:${redirectTargetServer.port}/final`,
      `http://127.0.0.1:${redirectTargetServer.port}/final`,
      `http://[::1]:${redirectTargetServer.port}/final`,
      `http://[::ffff:127.0.0.1]:${redirectTargetServer.port}/final`,
    ]) {
      lookupSpy.mockImplementation(async (hostname: string) => {
        if (hostname === 'public-redirect.example') {
          return [{ address: '93.184.216.34', family: 4 }] as never;
        }
        if (hostname === 'localhost') {
          return [{ address: '127.0.0.1', family: 4 }] as never;
        }
        throw new Error(`Unexpected DNS lookup for ${hostname}`);
      });
      fetchMock.mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: forbiddenRedirect },
        }),
      );
      await expect(
        fetchSafe(
          'https://public-redirect.example/v1/chat/completions',
          {},
          { allowLoopback: true },
        ),
      ).rejects.toMatchObject({ code: 'private_network' });
    }
    expect(loopbackHitPaths).toEqual([]);

    vi.unstubAllGlobals();
    lookupSpy.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    const loopbackRedirect = await fetchSafe(
      `http://localhost:${redirectTargetServer.port}/start`,
      {},
      { allowLoopback: true },
    );
    expect(loopbackRedirect.response.status).toBe(200);
    await expect(loopbackRedirect.response.json()).resolves.toEqual({
      redirected: true,
    });
    expect(loopbackHitPaths).toEqual(['/start', '/final']);

    // Proxy base URL disables allowLoopback so loopback URLs are never forwarded to an external proxy
    await expect(
      fetchSafe(
        `http://127.0.0.1:${server.port}/v1/models`,
        {},
        { allowLoopback: true, proxyBaseUrl: 'https://proxy.example/fetch?u=' },
      ),
    ).rejects.toMatchObject({ code: 'private_network' });
  });

  it('keeps loopback strictly opt-in for AI requests while blocking feeds, previews, crawls, archives, webhooks, and ranking callers', async () => {
    const { createTestDb } = await import('#lib/server/db/test-db.ts');
    const { encrypt } = await import('#lib/server/ai/crypto.ts');
    const { getConfiguredAiClient } = await import('#lib/server/ai/runtime.ts');
    const { processJevArticle } = await import('#lib/server/ai/jev.ts');
    const { fetchFeed } = await import('#lib/server/feed/fetcher.ts');
    const { fetchArchivedArticle, fetchPublisherArticle } =
      await import('#lib/server/archive.ts');
    const { validatePublicUrlWithDns } =
      await import('#lib/server/webhooks.ts');
    const { POST: previewFeedPost } =
      await import('../../routes/api/feeds/preview/+server');

    const prevAppSecret = process.env.APP_SECRET;
    const prevTypesafeUrl = process.env.TYPESAFE_API_URL;
    const prevTypesafeKey = process.env.TYPESAFE_API_KEY;
    process.env.APP_SECRET = 'test-app-secret-which-is-at-least-32-characters';

    const hitPaths: string[] = [];
    const server = await startLocalServer((req, res) => {
      hitPaths.push(req.url ?? '');
      if (req.url?.endsWith('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: 'ai-ok' } }],
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end(
        '<rss><channel><title>Should never be read</title></channel></rss>',
      );
    });
    activeServers.push(server.close);

    const testDb = createTestDb('feed-me-maybe-loopback-scope-');
    try {
      const now = Date.now();
      const emptyCreds = encrypt(JSON.stringify({}));
      testDb.db
        .prepare(
          `INSERT INTO provider_configs
           (id, provider_id, model_id, api_key_encrypted, api_key_nonce, custom_base_url, enabled, created_at, updated_at)
           VALUES ('loopback-ai', 'ollama', 'llama3.2', ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          emptyCreds.encrypted,
          emptyCreds.nonce,
          `http://127.0.0.1:${server.port}/v1`,
          now,
          now,
        );

      // 1. Configured AI client with loopback custom_base_url CAN reach loopback server
      const aiClient = await getConfiguredAiClient();
      expect(aiClient).not.toBeNull();
      await expect(aiClient!.completeChat('sys', 'hello')).resolves.toBe(
        'ai-ok',
      );
      expect(hitPaths).toEqual(['/v1/chat/completions']);

      // 2. Non-AI callers MUST reject loopback URLs without touching the loopback server
      const loopbackBase = `http://127.0.0.1:${server.port}`;
      const localhostBase = `http://localhost:${server.port}`;

      const feedResult = await fetchFeed(`${loopbackBase}/feed.xml`);
      expect(feedResult.success).toBe(false);
      expect(feedResult.errorCode).toBe('private_network');

      const previewRes = await previewFeedPost({
        request: new Request('http://localhost/api/feeds/preview', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: `${localhostBase}/feed.xml` }),
        }),
        locals: { sessionId: 'test-session' },
      } as never);
      expect(previewRes.status).toBe(400);

      await expect(
        fetchPublisherArticle(`${loopbackBase}/article`, 'Story'),
      ).resolves.toBeNull();
      await expect(
        fetchArchivedArticle(`${localhostBase}/article`, 'Story'),
      ).resolves.toBeNull();

      await expect(
        validatePublicUrlWithDns(`${loopbackBase}/webhook`),
      ).rejects.toMatchObject({ code: 'private_network' });
      await expect(
        validatePublicUrlWithDns(`http://[::1]:${server.port}/webhook`),
      ).rejects.toMatchObject({ code: 'private_network' });

      // Ranking provider (Jev/SystemOne) must also reject loopback endpoint
      process.env.TYPESAFE_API_URL = `${loopbackBase}/v1/systemone`;
      process.env.TYPESAFE_API_KEY = 'ts-test-key';
      testDb.db
        .prepare(
          'INSERT INTO feeds (id, url, enabled, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
        )
        .run('f-rank', 'https://example.com/rss', now, now);
      testDb.db
        .prepare(
          'INSERT INTO articles (id, feed_id, url, title, content, fetched_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'a-rank',
          'f-rank',
          'https://example.com/1',
          'Ranking Story',
          'Body text for ranking.',
          now,
          now,
          now,
        );
      await expect(processJevArticle('a-rank')).rejects.toMatchObject({
        cause: { code: 'private_network' },
      });

      // Only the initial AI request ever hit the loopback server
      expect(hitPaths).toEqual(['/v1/chat/completions']);
    } finally {
      testDb.cleanup();
      if (prevAppSecret === undefined) delete process.env.APP_SECRET;
      else process.env.APP_SECRET = prevAppSecret;
      if (prevTypesafeUrl === undefined) delete process.env.TYPESAFE_API_URL;
      else process.env.TYPESAFE_API_URL = prevTypesafeUrl;
      if (prevTypesafeKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = prevTypesafeKey;
    }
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

  it('follows proxied 301/308 redirects, tracks finalUrl and permanentRedirect, and enforces maxRedirects and loop detection', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );

    const proxyBaseUrl = 'https://proxy.example.workers.dev';

    // 1. Proxied 301 -> 308 chain marks permanentRedirect and wraps every hop via proxyBaseUrl
    const permanentFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://mid.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
          headers: { location: 'https://new.example/atom.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<feed/>', {
          status: 200,
          headers: { 'content-type': 'application/atom+xml' },
        }),
      );
    vi.stubGlobal('fetch', permanentFetch);

    const permanentResult = await fetchSafe(
      'https://old.example/rss.xml',
      {},
      { proxyBaseUrl },
    );
    await permanentResult.response.body?.cancel();
    expect(permanentResult).toMatchObject({
      finalUrl: 'https://new.example/atom.xml',
      permanentRedirect: true,
      permanentRedirectUrl: 'https://new.example/atom.xml',
    });
    expect(
      permanentFetch.mock.calls.map(([url]) => {
        const parsed = new URL(String(url));
        expect(parsed.origin).toBe(proxyBaseUrl);
        return parsed.searchParams.get('url');
      }),
    ).toEqual([
      'https://old.example/rss.xml',
      'https://mid.example/feed.xml',
      'https://new.example/atom.xml',
    ]);

    // 2. Proxied 302 -> 307 temporary chain updates finalUrl while keeping permanentRedirect false
    const tempFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example/temp.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: 'https://cdn.example/live.xml' },
        }),
      )
      .mockResolvedValueOnce(new Response('<rss/>', { status: 200 }));
    vi.stubGlobal('fetch', tempFetch);

    const tempResult = await fetchSafe(
      'https://origin.example/rss.xml',
      {},
      { proxyBaseUrl },
    );
    await tempResult.response.body?.cancel();
    expect(tempResult).toMatchObject({
      finalUrl: 'https://cdn.example/live.xml',
      permanentRedirect: false,
    });
    expect(tempResult.permanentRedirectUrl).toBeUndefined();

    // 3. Proxied maxRedirects limit
    const tooManyFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://hop1.example/feed.xml' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://hop2.example/feed.xml' },
        }),
      );
    vi.stubGlobal('fetch', tooManyFetch);

    await expect(
      fetchSafe(
        'https://start.example/feed.xml',
        {},
        { proxyBaseUrl, maxRedirects: 1 },
      ),
    ).rejects.toMatchObject({
      code: 'too_many_redirects',
      finalUrl: 'https://hop1.example/feed.xml',
      permanentRedirect: true,
      permanentRedirectUrl: 'https://hop1.example/feed.xml',
    });

    // 4. Proxied redirect loop detection
    const loopFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 308,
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
      fetchSafe(
        'https://loop-a.example/feed.xml',
        {},
        { proxyBaseUrl, maxRedirects: 4 },
      ),
    ).rejects.toMatchObject({
      code: 'too_many_redirects',
      message: 'Redirect loop detected',
    });
    expect(loopFetch).toHaveBeenCalledTimes(2);
  });

  it('translates recognized X-Proxy-Error-Code headers on proxied non-2xx responses into SafeFetchError and ignores them on direct or 2xx responses', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(
      async () => [{ address: '8.8.8.8', family: 4 }] as never,
    );

    const proxyBaseUrl = 'https://proxy.example.workers.dev';

    // 1. All recognized proxy error codes map to matching SafeFetchError with redirectDetails
    const errorCases = [
      { status: 403, code: 'private_network' },
      { status: 403, code: 'unsafe_redirect' },
      { status: 413, code: 'response_too_large' },
      { status: 415, code: 'unsupported_content_type' },
      { status: 400, code: 'too_many_redirects' },
    ] as const;

    for (const { status, code } of errorCases) {
      let bodyCancelled = false;
      const errorBody = new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, {
            status: 301,
            headers: { location: 'https://moved.example/feed.xml' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(errorBody, {
            status,
            headers: { 'X-Proxy-Error-Code': code },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        fetchSafe('https://origin.example/feed.xml', {}, { proxyBaseUrl }),
      ).rejects.toMatchObject({
        name: 'SafeFetchError',
        code,
        finalUrl: 'https://moved.example/feed.xml',
        permanentRedirect: true,
        permanentRedirectUrl: 'https://moved.example/feed.xml',
      });
      expect(bodyCancelled).toBe(true);
    }

    // 2. Unrecognized X-Proxy-Error-Code and missing header on proxied non-2xx are returned as normal responses
    const unknownCodeFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Bad Gateway', {
          status: 502,
          headers: { 'X-Proxy-Error-Code': 'unknown_reason' },
        }),
      )
      .mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }));
    vi.stubGlobal('fetch', unknownCodeFetch);

    const unknownRes = await fetchSafe(
      'https://origin.example/feed.xml',
      {},
      { proxyBaseUrl },
    );
    expect(unknownRes.response.status).toBe(502);
    await unknownRes.response.body?.cancel();

    const timeoutRes = await fetchSafe(
      'https://origin.example/feed.xml',
      {},
      { proxyBaseUrl },
    );
    expect(timeoutRes.response.status).toBe(504);
    await timeoutRes.response.body?.cancel();

    // 3. 2xx response with X-Proxy-Error-Code is not treated as an error
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('<rss/>', {
          status: 200,
          headers: { 'X-Proxy-Error-Code': 'private_network' },
        }),
      ),
    );
    const okRes = await fetchSafe(
      'https://origin.example/feed.xml',
      {},
      { proxyBaseUrl },
    );
    expect(okRes.response.status).toBe(200);
    await okRes.response.body?.cancel();

    // 4. Direct non-proxied request ignores X-Proxy-Error-Code completely
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Forbidden', {
          status: 403,
          headers: { 'X-Proxy-Error-Code': 'private_network' },
        }),
      ),
    );
    const directRes = await fetchSafe('https://origin.example/feed.xml');
    expect(directRes.response.status).toBe(403);
    await directRes.response.body?.cancel();
  });

  it('strips caller-supplied sensitiveHeaders on cross-origin redirects and proxy hops while keeping them on same-origin redirects', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);

    const seenHeaders: Array<Record<string, string>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const record: Record<string, string> = {};
      headers.forEach((value, key) => {
        record[key.toLowerCase()] = value;
      });
      seenHeaders.push(record);
      if (seenHeaders.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://origin.example/same-origin-feed.xml' },
        });
      }
      if (seenHeaders.length === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://other.example/cross-origin-feed.xml' },
        });
      }
      return new Response('<rss/>', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { response } = await fetchSafe(
      'https://origin.example/start.xml',
      {
        headers: {
          'X-API-Key': 'demo-key-alpha',
          'X-Custom-Token': 'demo-tok-beta',
          Accept: 'application/rss+xml',
        },
      },
      {
        sensitiveHeaders: ['X-API-Key', 'X-Custom-Token'],
      },
    );
    expect(response.status).toBe(200);
    await response.body?.cancel();

    expect(seenHeaders).toHaveLength(3);
    // Initial request and same-origin redirect preserve custom sensitive headers
    expect(seenHeaders[0]['x-api-key']).toBe('demo-key-alpha');
    expect(seenHeaders[0]['x-custom-token']).toBe('demo-tok-beta');
    expect(seenHeaders[1]['x-api-key']).toBe('demo-key-alpha');
    expect(seenHeaders[1]['x-custom-token']).toBe('demo-tok-beta');
    // Cross-origin redirect strips custom sensitive headers while preserving Accept
    expect(seenHeaders[2]['x-api-key']).toBeUndefined();
    expect(seenHeaders[2]['x-custom-token']).toBeUndefined();
    expect(seenHeaders[2]['accept']).toBe('application/rss+xml');

    // Proxy hop strips custom sensitive headers immediately
    seenHeaders.length = 0;
    const proxyFetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const record: Record<string, string> = {};
      headers.forEach((value, key) => {
        record[key.toLowerCase()] = value;
      });
      seenHeaders.push(record);
      return new Response('<rss/>', { status: 200 });
    });
    vi.stubGlobal('fetch', proxyFetchMock);

    const proxied = await fetchSafe(
      'https://origin.example/feed.xml',
      {
        headers: {
          'X-API-Key': 'demo-key-alpha',
          Accept: 'application/rss+xml',
        },
      },
      {
        proxyBaseUrl: 'https://proxy.example',
        sensitiveHeaders: ['X-API-Key'],
      },
    );
    expect(proxied.response.status).toBe(200);
    await proxied.response.body?.cancel();
    expect(seenHeaders[0]['x-api-key']).toBeUndefined();
    expect(seenHeaders[0]['accept']).toBe('application/rss+xml');
  });
});
