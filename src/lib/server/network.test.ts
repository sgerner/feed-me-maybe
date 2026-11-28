import { afterEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import {
  assertPublicNetworkUrl,
  createPinnedLookup,
  fetchSafe,
  isLoopbackUrl,
  isPrivateIpAddress,
  readResponseText,
  validatePublicUrl,
} from './network';

describe('safe server-side networking', () => {
  afterEach(() => {
    vi.restoreAllMocks();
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

  it('matches loopback HTTP and HTTPS URLs without credentials while keeping public validation strict', async () => {
    for (const loopbackUrl of [
      'http://localhost:11434/v1',
      'https://localhost:11434/v1',
      'http://127.0.0.1:11434/v1',
      'https://127.0.0.1:11434/v1',
      'http://[::1]:11434/v1',
      'https://[::1]:11434/v1',
    ]) {
      expect(isLoopbackUrl(loopbackUrl)).toBe(true);
      expect(() => validatePublicUrl(loopbackUrl)).toThrow(/private network/i);
      await expect(assertPublicNetworkUrl(loopbackUrl)).rejects.toMatchObject({
        code: 'private_network',
      });
    }

    for (const nonLoopback of [
      null,
      undefined,
      '',
      'not-a-url',
      'ws://localhost:11434/v1',
      'ftp://127.0.0.1:11434/v1',
      'http://user:pass@localhost:11434/v1',
      'https://token@127.0.0.1:11434/v1',
      'http://sub.localhost:11434/v1',
      'http://10.0.0.1:11434/v1',
      'https://192.168.1.1:11434/v1',
      'http://169.254.169.254/latest/meta-data',
      'https://public.example/v1',
    ]) {
      expect(isLoopbackUrl(nonLoopback)).toBe(false);
    }
  });

  it('pins 127.0.0.0/8 and ::1 when allowLoopback is enabled and blocks non-loopback private resolutions', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(
      async () =>
        [
          { address: '127.0.1.1', family: 4 },
          { address: '::1', family: 6 },
        ] as never,
    );
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => new Response('loopback-ok'));
    vi.stubGlobal('fetch', fetchMock);

    const localHostRes = await fetchSafe(
      'http://localhost:11434/v1/chat/completions',
      { method: 'POST' },
      { allowLoopback: true },
    );
    expect(lookup).toHaveBeenCalledWith('localhost', {
      all: true,
      order: 'verbatim',
    });
    expect(await localHostRes.response.text()).toBe('loopback-ok');

    const ipv4Res = await fetchSafe(
      'https://127.0.0.1:11434/v1/chat/completions',
      { method: 'POST' },
      { allowLoopback: true },
    );
    expect(await ipv4Res.response.text()).toBe('loopback-ok');

    const ipv6Res = await fetchSafe(
      'http://[::1]:11434/v1/chat/completions',
      { method: 'POST' },
      { allowLoopback: true },
    );
    expect(await ipv6Res.response.text()).toBe('loopback-ok');

    // If localhost resolves to a non-loopback private/link-local address, reject with private_network
    for (const badResolved of [
      [{ address: '10.0.0.5', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [
        { address: '127.0.0.1', family: 4 },
        { address: '192.168.1.9', family: 4 },
      ],
    ]) {
      lookup.mockResolvedValueOnce(badResolved as never);
      await expect(
        fetchSafe('http://localhost:11434/v1', {}, { allowLoopback: true }),
      ).rejects.toMatchObject({ code: 'private_network' });
    }

    // Public hostname resolving to 127.0.0.1 is still blocked even when allowLoopback is true
    lookup.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    await expect(
      fetchSafe('https://rebind.example/v1', {}, { allowLoopback: true }),
    ).rejects.toMatchObject({ code: 'private_network' });

    // Direct non-loopback private IPs are blocked even when allowLoopback is true
    for (const blockedUrl of [
      'http://10.0.0.1:11434/v1',
      'http://172.16.0.1:11434/v1',
      'http://192.168.1.1:11434/v1',
      'http://169.254.169.254/v1',
      'http://0.0.0.0:11434/v1',
    ]) {
      await expect(
        fetchSafe(blockedUrl, {}, { allowLoopback: true }),
      ).rejects.toMatchObject({ code: 'private_network' });
    }
  });
});
