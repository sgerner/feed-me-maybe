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

  it('recognizes strict HTTP/HTTPS loopback targets while rejecting RFC1918, link-local, subdomains, and credentials', () => {
    expect(isLoopbackIpAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('127.255.255.254')).toBe(true);
    expect(isLoopbackIpAddress('::1')).toBe(true);
    expect(isLoopbackIpAddress('[::1]')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('::ffff:7f00:1')).toBe(true);
    expect(isLoopbackIpAddress('0:0:0:0:0:ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackIpAddress('::1%lo0')).toBe(false);
    expect(isLoopbackIpAddress('127.0.0.1%eth0')).toBe(false);
    expect(isLoopbackIpAddress('::127.0.0.1')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:0.0.0.0')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:8.8.8.8')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:10.0.0.1')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:192.168.1.1')).toBe(false);
    expect(isLoopbackIpAddress('::ffff:169.254.169.254')).toBe(false);
    expect(isLoopbackIpAddress('0.0.0.0')).toBe(false);
    expect(isLoopbackIpAddress('10.0.0.1')).toBe(false);
    expect(isLoopbackIpAddress('192.168.1.1')).toBe(false);
    expect(isLoopbackIpAddress('169.254.169.254')).toBe(false);
    expect(isLoopbackIpAddress('fe80::1')).toBe(false);

    expect(isLoopbackUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackUrl('https://localhost:8443/v1')).toBe(true);
    expect(isLoopbackUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackUrl('https://127.255.255.254:8080/v1')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:8000/v1')).toBe(true);
    expect(isLoopbackUrl('https://[::1]:8443/v1')).toBe(true);
    expect(isLoopbackUrl('http://[::ffff:127.0.0.1]:11434/v1')).toBe(true);
    expect(isLoopbackUrl('https://[::ffff:127.255.255.254]:8443/v1')).toBe(
      true,
    );
    expect(isLoopbackUrl('http://[::ffff:7f00:1]:11434/v1')).toBe(true);
    expect(isLoopbackUrl('http://[0:0:0:0:0:ffff:127.0.0.1]:11434/v1')).toBe(
      true,
    );

    expect(isLoopbackUrl('http://evil.localhost:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://user:pass@localhost:11434/v1')).toBe(false);
    expect(isLoopbackUrl('ws://localhost:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://0.0.0.0:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://192.168.1.50:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://[::ffff:10.0.0.1]:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://[::ffff:93.184.216.34]:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://[::127.0.0.1]:11434/v1')).toBe(false);
    expect(isLoopbackUrl('http://169.254.169.254/latest/meta-data')).toBe(
      false,
    );
  });

  it('allows opt-in loopback only when every resolved localhost address is loopback and keeps default SSRF guards intact', async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    activeServers.push(server.close);

    // Default helpers still reject loopback unconditionally.
    expect(() =>
      validatePublicUrl(`http://127.0.0.1:${server.port}/v1`),
    ).toThrow(/private network/i);
    await expect(
      assertPublicNetworkUrl(`http://localhost:${server.port}/v1`),
    ).rejects.toMatchObject({ code: 'private_network' });
    await expect(
      fetchSafe(`http://127.0.0.1:${server.port}/v1`),
    ).rejects.toMatchObject({ code: 'private_network' });

    // Direct IPv4 loopback succeeds when allowLoopback: true.
    const directRes = await fetchSafe(
      `http://127.0.0.1:${server.port}/v1`,
      {},
      { allowLoopback: true },
    );
    expect(await directRes.response.json()).toEqual({ ok: true });

    // Pure loopback DNS answers (single, dual-stack, and IPv4-mapped loopback) succeed for localhost.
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

    const localhostSingle = await fetchSafe(
      `http://localhost:${server.port}/v1`,
      {},
      { allowLoopback: true },
    );
    expect(await localhostSingle.response.json()).toEqual({ ok: true });

    const localhostDual = await fetchSafe(
      `http://localhost:${server.port}/v1`,
      {},
      { allowLoopback: true },
    );
    expect(await localhostDual.response.json()).toEqual({ ok: true });

    const localhostMapped = await fetchSafe(
      `http://localhost:${server.port}/v1`,
      {},
      { allowLoopback: true },
    );
    expect(await localhostMapped.response.json()).toEqual({ ok: true });

    // Empty, public, mixed [loopback, public], mixed [public, loopback], mixed [loopback, RFC1918], and IPv4-mapped public answers for localhost must all reject.
    for (const badAnswers of [
      [],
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
        { address: '127.0.0.1', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      [
        { address: '::1', family: 6 },
        { address: '2606:4700:4700::1111', family: 6 },
      ],
      [
        { address: '::1', family: 6 },
        { address: '::ffff:93.184.216.34', family: 6 },
      ],
      [{ address: '10.0.0.5', family: 4 }],
    ]) {
      lookupSpy.mockResolvedValueOnce(badAnswers as never);
      await expect(
        fetchSafe(
          `http://localhost:${server.port}/v1`,
          {},
          { allowLoopback: true },
        ),
      ).rejects.toMatchObject({ code: 'private_network' });
    }

    // Ordinary public endpoint policy remains unchanged: multi-A public answers succeed, while empty, loopback, and mixed [public, loopback] answers reject.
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

    // Public hostname DNS-rebinding to 127.0.0.1 is still blocked even when allowLoopback: true.
    lookupSpy.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    await expect(
      fetchSafe(
        `http://rebind.example:${server.port}/v1`,
        {},
        { allowLoopback: true },
      ),
    ).rejects.toMatchObject({ code: 'private_network' });

    // Public origins cannot redirect into any loopback form (localhost, IPv4, IPv6, IPv4-mapped IPv6),
    // and loopback -> public -> loopback bounce chains are also blocked even when allowLoopback: true.
    for (const [status, redirectTarget] of [
      [301, `http://localhost:${server.port}/v1`],
      [302, `http://127.0.0.1:${server.port}/v1`],
      [303, `http://[0:0:0:0:0:ffff:127.0.0.1]:${server.port}/v1`],
      [307, `http://[::1]:${server.port}/v1`],
      [308, `http://[::ffff:127.0.0.1]:${server.port}/v1`],
    ] as const) {
      const redirectFetchMock = vi.fn().mockResolvedValueOnce(
        new Response(null, {
          status,
          headers: { location: redirectTarget },
        }),
      );
      vi.stubGlobal('fetch', redirectFetchMock);
      lookupSpy.mockResolvedValueOnce([
        { address: '93.184.216.34', family: 4 },
      ] as never);
      await expect(
        fetchSafe('https://public-api.example/v1', {}, { allowLoopback: true }),
      ).rejects.toMatchObject({ code: 'private_network' });
      expect(redirectFetchMock).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    }

    const bounceFetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://public-api.example/hop' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${server.port}/v1` },
        }),
      );
    vi.stubGlobal('fetch', bounceFetchMock);
    lookupSpy.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    await expect(
      fetchSafe(
        `http://127.0.0.1:${server.port}/start`,
        {},
        { allowLoopback: true },
      ),
    ).rejects.toMatchObject({ code: 'private_network' });
    expect(bounceFetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();

    // Direct loopback -> loopback redirects remain allowed under allowLoopback: true.
    const loopbackRedirectMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: `http://127.0.0.1:${server.port}/v2` },
        }),
      )
      .mockResolvedValueOnce(Response.json({ redirectedLoopback: true }));
    vi.stubGlobal('fetch', loopbackRedirectMock);
    lookupSpy.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    const loopbackRedirectRes = await fetchSafe(
      `http://localhost:${server.port}/v1`,
      {},
      { allowLoopback: true },
    );
    expect(await loopbackRedirectRes.response.json()).toEqual({
      redirectedLoopback: true,
    });
    expect(loopbackRedirectMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();

    // Proxy base URL disables allowLoopback so loopback URLs are never forwarded to an external proxy.
    await expect(
      fetchSafe(
        `http://127.0.0.1:${server.port}/v1`,
        {},
        { allowLoopback: true, proxyBaseUrl: 'https://proxy.example/fetch?u=' },
      ),
    ).rejects.toMatchObject({ code: 'private_network' });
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
});
