import { afterEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import {
  createPinnedLookup,
  fetchSafe,
  isPrivateIpAddress,
  readResponseText,
  validatePublicUrl,
} from './network';

describe('safe server-side networking', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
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
});
