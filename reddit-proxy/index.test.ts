import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { isSafeTargetUrl } from './index.js';

type RecordedRequest = {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
};

type UpstreamHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void;

const proxyDir = path.dirname(fileURLToPath(import.meta.url));
const wranglerConfigPath = path.join(proxyDir, 'wrangler.toml');
const dotWranglerDir = path.join(proxyDir, '.wrangler');

describe('proxy target URL validation', () => {
  it('accepts public IPv4-mapped targets in compressed and expanded forms', () => {
    expect(isSafeTargetUrl('https://[::ffff:8.8.8.8]/')).toBe(true);
    expect(isSafeTargetUrl('https://[::ffff:808:808]/')).toBe(true);
    expect(isSafeTargetUrl('https://[0:0:0:0:0:ffff:808:808]/')).toBe(true);
  });

  it('blocks TEST-NET-2 198.51.100.0/24 while allowing public 198.51 addresses', () => {
    expect(isSafeTargetUrl('https://198.51.100.1/')).toBe(false);
    expect(isSafeTargetUrl('https://198.51.101.1/')).toBe(true);
  });

  it('rejects malformed target URLs without reaching fetch', () => {
    expect(isSafeTargetUrl('https://[not-an-ipv6-literal]/')).toBe(false);
  });

  it('allows public domains starting with IPv6 hex prefixes', () => {
    for (const target of [
      'https://ffmpeg.org/rss.xml',
      'https://fda.gov/feed.xml',
      'https://fcc.gov/feed.xml',
      'https://fd.nl/rss',
      'https://fc2.com/feed.xml',
      'https://fe8.example.com/',
      'https://fe9.example.com/',
      'https://fea.example.com/',
      'https://feb.example.com/',
    ]) {
      expect(isSafeTargetUrl(target)).toBe(true);
    }
  });

  it('blocks private and reserved IPv6 literals while allowing public IPv6 literals', () => {
    for (const blockedTarget of [
      'https://[::]/',
      'https://[::1]/',
      'https://[0:0:0:0:0:0:0:1]/',
      'https://[::127.0.0.1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://[fc00::1]/',
      'https://[fd12:3456::1]/',
      'https://[fe80::1]/',
      'https://[febf::1]/',
      'https://[ff02::1]/',
      'https://[2001:db8::1]/',
    ]) {
      expect(isSafeTargetUrl(blockedTarget)).toBe(false);
    }

    for (const allowedTarget of [
      'https://[2606:4700:4700::1111]/',
      'https://[2001:db9::1]/',
      'https://[fc::1]/',
      'https://[fe8::1]/',
      'https://[ff::1]/',
    ]) {
      expect(isSafeTargetUrl(allowedTarget)).toBe(true);
    }
  });
});

describe('reddit-proxy worker in workerd', () => {
  let tempDir: string | undefined;
  let hadDotWrangler = false;
  let upstreamServer: http.Server | undefined;
  let workerdProcess: ChildProcess | undefined;
  let workerdOrigin = '';
  let upstreamRequests: RecordedRequest[] = [];
  let upstreamHandler: UpstreamHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  };

  async function cleanup() {
    const proc = workerdProcess;
    workerdProcess = undefined;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill('SIGKILL');
        }, 5000);
        killTimer.unref();
        proc.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
        proc.kill('SIGTERM');
      });
    }

    const srv = upstreamServer;
    upstreamServer = undefined;
    if (srv) {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }

    if (!hadDotWrangler) {
      fs.rmSync(dotWranglerDir, { recursive: true, force: true });
    }
  }

  beforeAll(async () => {
    hadDotWrangler = fs.existsSync(dotWranglerDir);
    try {
      const wranglerConfig = unstable_readConfig(
        { config: wranglerConfigPath },
        { hideWarnings: true },
      );
      if (!wranglerConfig.compatibility_date) {
        throw new Error('Missing compatibility_date in wrangler.toml');
      }

      const moduleRequire = createRequire(import.meta.url);
      const wranglerCliPath = path.join(
        path.dirname(moduleRequire.resolve('wrangler/package.json')),
        'bin',
        'wrangler.js',
      );
      const workerdPath = createRequire(import.meta.url)('workerd')
        .default as string;

      tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'feed-me-maybe-workerd-'),
      );
      const bundleDir = path.join(tempDir, 'bundle');

      execFileSync(
        process.execPath,
        [
          wranglerCliPath,
          'deploy',
          '--config',
          wranglerConfigPath,
          '--dry-run',
          '--outdir',
          bundleDir,
        ],
        {
          stdio: 'pipe',
          env: {
            ...process.env,
            CI: '1',
            WRANGLER_SEND_METRICS: 'false',
          },
        },
      );

      const entryFileName = path.basename(wranglerConfig.main ?? 'index.js');
      if (!fs.existsSync(path.join(bundleDir, entryFileName))) {
        throw new Error(
          `Expected bundled worker entry at ${path.join(bundleDir, entryFileName)}`,
        );
      }

      upstreamServer = http.createServer((req, res) => {
        upstreamRequests.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
        });
        upstreamHandler(req, res);
      });

      await new Promise<void>((resolve, reject) => {
        upstreamServer!.once('error', reject);
        upstreamServer!.listen(0, '127.0.0.1', () => {
          upstreamServer!.off('error', reject);
          resolve();
        });
      });

      const upstreamAddr = upstreamServer.address();
      if (!upstreamAddr || typeof upstreamAddr === 'string') {
        throw new Error('Expected upstream server to bind a TCP port');
      }

      const compatFlagsCapnp = (wranglerConfig.compatibility_flags ?? [])
        .map((flag) => JSON.stringify(flag))
        .join(', ');

      const capnpConfigPath = path.join(tempDir, 'config.capnp');
      const capnpConfig = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (
      name = "main",
      worker = (
        modules = [
          (name = ${JSON.stringify(entryFileName)}, esModule = embed ${JSON.stringify(`bundle/${entryFileName}`)}),
        ],
        compatibilityDate = ${JSON.stringify(wranglerConfig.compatibility_date)},
        compatibilityFlags = [${compatFlagsCapnp}],
        globalOutbound = "upstream",
      ),
    ),
    (
      name = "upstream",
      external = (
        address = "127.0.0.1:${upstreamAddr.port}",
        http = (),
      ),
    ),
  ],
  sockets = [
    (
      name = "http",
      address = "127.0.0.1:0",
      http = (),
      service = "main",
    ),
  ],
);
`;
      fs.writeFileSync(capnpConfigPath, capnpConfig, 'utf8');

      workerdProcess = spawn(
        workerdPath,
        ['serve', '--control-fd=3', capnpConfigPath, 'config'],
        {
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        },
      );

      let stderrOutput = '';
      workerdProcess.stderr?.setEncoding('utf8');
      workerdProcess.stderr?.on('data', (chunk: string) => {
        stderrOutput += chunk;
      });

      const controlStream = workerdProcess.stdio[3];
      if (!(controlStream instanceof Readable)) {
        throw new Error('Expected readable workerd control pipe on fd 3');
      }

      const workerdPort = await new Promise<number>((resolve, reject) => {
        let controlBuffer = '';
        const startupTimeout = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for workerd to listen. stderr:\n${stderrOutput}`,
            ),
          );
        }, 15000);

        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          clearTimeout(startupTimeout);
          reject(
            new Error(
              `workerd exited before listening (code=${code}, signal=${signal}). stderr:\n${stderrOutput}`,
            ),
          );
        };

        const onError = (err: Error) => {
          clearTimeout(startupTimeout);
          reject(err);
        };

        workerdProcess!.once('exit', onExit);
        workerdProcess!.once('error', onError);

        controlStream.setEncoding('utf8');
        controlStream.on('data', (chunk: string) => {
          controlBuffer += chunk;
          const lines = controlBuffer.split('\n');
          controlBuffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const message = JSON.parse(line) as {
              event?: string;
              socket?: string;
              port?: number;
            };
            if (
              message.event === 'listen' &&
              message.socket === 'http' &&
              typeof message.port === 'number'
            ) {
              clearTimeout(startupTimeout);
              workerdProcess!.off('exit', onExit);
              workerdProcess!.off('error', onError);
              resolve(message.port);
              return;
            }
          }
        });
      });

      workerdOrigin = `http://127.0.0.1:${workerdPort}`;
    } catch (err) {
      await cleanup();
      throw err;
    }
  }, 30000);

  afterAll(async () => {
    await cleanup();
  });

  beforeEach(() => {
    upstreamRequests = [];
    upstreamHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
  });

  it('blocks SSRF targets and unsafe redirects over HTTP without reaching private endpoints', async () => {
    for (const unsafeTarget of [
      'http://127.0.0.1/secret',
      'http://localhost/admin',
      'http://169.254.169.254/latest/meta-data/',
      'https://198.51.100.1/',
      'https://[::1]/secret',
      'https://[fc00::1]/internal',
      'https://[fe80::1]/link-local',
      'https://[ff02::1]/multicast',
      'https://[2001:db8::1]/docs',
    ]) {
      const res = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent(unsafeTarget)}`,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('x-proxy-error-code')).toBe('private_network');
      expect(await res.text()).toContain('Unsafe target URL');
    }
    expect(upstreamRequests).toHaveLength(0);

    upstreamHandler = (_req, res) => {
      res.writeHead(302, {
        location: 'http://169.254.169.254/latest/meta-data/',
      });
      res.end();
    };

    const redirectRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/redirect')}`,
      { redirect: 'manual' },
    );
    expect(redirectRes.status).toBe(403);
    expect(redirectRes.headers.get('x-proxy-error-code')).toBe(
      'unsafe_redirect',
    );
    expect(redirectRes.headers.get('location')).toBeNull();
    expect(await redirectRes.text()).toContain('Unsafe redirect target');
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.url).toBe('/r/redirect');

    upstreamRequests = [];
    upstreamHandler = (_req, res) => {
      res.writeHead(302, {
        location: 'https://[fe80::1]/internal',
      });
      res.end();
    };

    const ipv6RedirectRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/ipv6-redirect')}`,
      { redirect: 'manual' },
    );
    expect(ipv6RedirectRes.status).toBe(403);
    expect(ipv6RedirectRes.headers.get('x-proxy-error-code')).toBe(
      'unsafe_redirect',
    );
    expect(ipv6RedirectRes.headers.get('location')).toBeNull();
    expect(await ipv6RedirectRes.text()).toContain('Unsafe redirect target');
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.url).toBe('/r/ipv6-redirect');
  });

  it('proxies fetches and redirects for public domains starting with IPv6 hex prefixes', async () => {
    for (const target of [
      { url: 'https://ffmpeg.org/feed.xml', path: '/feed.xml' },
      { url: 'https://fda.gov/rss.xml', path: '/rss.xml' },
    ]) {
      upstreamRequests = [];
      upstreamHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/rss+xml' });
        res.end('<rss/>');
      };

      const res = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent(target.url)}`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('x-proxy-error-code')).toBeNull();
      expect(await res.text()).toBe('<rss/>');
      expect(upstreamRequests).toHaveLength(1);
      expect(upstreamRequests[0]?.url).toBe(target.path);
    }

    for (const redirectTarget of [
      'https://ffmpeg.org/moved.xml',
      'https://fda.gov/moved.xml',
    ]) {
      upstreamRequests = [];
      upstreamHandler = (_req, res) => {
        res.writeHead(302, { location: redirectTarget });
        res.end();
      };

      const redirectRes = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/hex-domain-redirect')}`,
        { redirect: 'manual' },
      );
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get('location')).toBe(redirectTarget);
      expect(redirectRes.headers.get('x-proxy-error-code')).toBeNull();
      expect(await redirectRes.text()).toBe('');
      expect(upstreamRequests).toHaveLength(1);
    }
  });

  it('passes through validated 301, 302, 303, 307, and 308 redirects with resolved Location and empty body', async () => {
    const cases = [
      {
        status: 301,
        location: '/moved/feed.xml',
        expectedLocation: 'https://8.8.8.8/moved/feed.xml',
      },
      {
        status: 302,
        location: 'https://1.1.1.1/temp/feed.xml',
        expectedLocation: 'https://1.1.1.1/temp/feed.xml',
      },
      {
        status: 303,
        location: '../other/feed.xml',
        expectedLocation: 'https://8.8.8.8/other/feed.xml',
      },
      {
        status: 307,
        location: 'https://1.1.1.1/temp-preserve/feed.xml',
        expectedLocation: 'https://1.1.1.1/temp-preserve/feed.xml',
      },
      {
        status: 308,
        location: 'https://1.1.1.1/permanent/feed.xml',
        expectedLocation: 'https://1.1.1.1/permanent/feed.xml',
      },
    ];

    for (const { status, location, expectedLocation } of cases) {
      upstreamRequests = [];
      upstreamHandler = (_req, res) => {
        res.writeHead(status, {
          location,
          // Verify 3xx pass-through skips content-type and content-length validation
          'content-type': 'image/svg+xml',
          'content-length': String(20 * 1024 * 1024),
          'set-cookie': 'session=secret',
          'x-proxy-error-code': 'private_network',
        });
        res.end();
      };

      const res = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/old.xml')}`,
        { redirect: 'manual' },
      );

      expect(res.status).toBe(status);
      expect(res.headers.get('location')).toBe(expectedLocation);
      expect(res.headers.get('content-length')).toBe('0');
      expect(res.headers.get('x-proxy-error-code')).toBeNull();
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe(
        "sandbox; default-src 'none'",
      );
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('cross-origin-resource-policy')).toBe(
        'cross-origin',
      );
      expect(await res.text()).toBe('');
      expect(upstreamRequests).toHaveLength(1);
    }
  });

  it('returns typed 403, 413, and 415 errors with X-Proxy-Error-Code and 502 without error code on upstream network failure', async () => {
    // Missing Location header on 3xx -> 403 unsafe_redirect
    upstreamHandler = (_req, res) => {
      res.writeHead(301);
      res.end();
    };
    const missingLocationRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/no-loc')}`,
      { redirect: 'manual' },
    );
    expect(missingLocationRes.status).toBe(403);
    expect(missingLocationRes.headers.get('x-proxy-error-code')).toBe(
      'unsafe_redirect',
    );
    expect(await missingLocationRes.text()).toContain(
      'Redirect did not include a location',
    );

    // Oversized response -> 413 response_too_large
    upstreamHandler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/rss+xml',
        'content-length': String(11 * 1024 * 1024),
      });
      res.end();
    };
    const oversizedRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/large.xml')}`,
    );
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get('x-proxy-error-code')).toBe(
      'response_too_large',
    );
    expect(await oversizedRes.text()).toContain('Response too large');

    // Disallowed content type -> 415 unsupported_content_type
    upstreamHandler = (_req, res) => {
      res.writeHead(404, { 'content-type': 'image/svg+xml' });
      res.end('<svg onload="alert(1)"/>');
    };
    const disallowedTypeRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/test.json')}`,
    );
    expect(disallowedTypeRes.status).toBe(415);
    expect(disallowedTypeRes.headers.get('x-proxy-error-code')).toBe(
      'unsupported_content_type',
    );
    expect(await disallowedTypeRes.text()).toContain(
      'Unsupported content type',
    );

    // Upstream connection failure -> 502 with no X-Proxy-Error-Code
    upstreamHandler = (req) => {
      req.socket.destroy();
    };
    const networkFailureRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/drop')}`,
    );
    expect(networkFailureRes.status).toBe(502);
    expect(networkFailureRes.headers.get('x-proxy-error-code')).toBeNull();
  });

  it('strips upstream X-Proxy-Error-Code and non-3xx Location headers to prevent spoofing', async () => {
    upstreamHandler = (_req, res) => {
      res.writeHead(404, {
        'content-type': 'text/plain',
        'x-proxy-error-code': 'private_network',
        location: 'https://1.1.1.1/spoofed',
      });
      res.end('Not Found');
    };

    const errorRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/missing')}`,
    );
    expect(errorRes.status).toBe(404);
    expect(errorRes.headers.get('x-proxy-error-code')).toBeNull();
    expect(errorRes.headers.get('location')).toBeNull();
    expect(await errorRes.text()).toBe('Not Found');

    upstreamHandler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-proxy-error-code': 'unsupported_content_type',
        location: 'https://1.1.1.1/ignored',
      });
      res.end('{"ok":true}');
    };

    const okRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/ok.json')}`,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('x-proxy-error-code')).toBeNull();
    expect(okRes.headers.get('location')).toBeNull();
    expect(await okRes.json()).toEqual({ ok: true });
  });

  it('drops unsafe upstream headers and attaches security headers', async () => {
    upstreamHandler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        etag: '"abc"',
        'set-cookie': 'session=secret; HttpOnly',
        'x-custom-secret': 'leak',
        'content-security-policy': 'default-src *',
      });
      res.end('{"ok":true}');
    };

    const res = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/test.json')}`,
      {
        headers: {
          authorization: 'Bearer secret-token',
          cookie: 'auth=secret-cookie',
          'cf-connecting-ip': '203.0.113.5',
        },
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.headers.authorization).toBeUndefined();
    expect(upstreamRequests[0]?.headers.cookie).toBeUndefined();
    expect(upstreamRequests[0]?.headers['cf-connecting-ip']).toBeUndefined();

    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-custom-secret')).toBeNull();
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'",
    );
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cross-origin-resource-policy')).toBe(
      'cross-origin',
    );
  });

  it('forwards multiple upstream Link headers and HTTP 503 cf-mitigated challenge headers', async () => {
    const linkHeaders = [
      '</feed.xml>; rel="alternate"; type="application/rss+xml"; title="RSS"',
      '</atom.xml>; rel="alternate"; type="application/atom+xml"; title="Atom"',
    ];
    upstreamHandler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        link: linkHeaders,
      });
      res.end('<!doctype html><html><body>ok</body></html>');
    };

    const linkRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/blog')}`,
    );
    expect(linkRes.status).toBe(200);
    expect(linkRes.headers.get('link')).toBe(linkHeaders.join(', '));
    expect(linkRes.headers.get('x-proxy-error-code')).toBeNull();
    expect(await linkRes.text()).toContain('ok');

    upstreamHandler = (_req, res) => {
      res.writeHead(503, {
        'content-type': 'text/html; charset=utf-8',
        'cf-mitigated': 'challenge',
      });
      res.end('<html><body>Just a moment...</body></html>');
    };

    const challengeRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/article')}`,
    );
    expect(challengeRes.status).toBe(503);
    expect(challengeRes.headers.get('cf-mitigated')).toBe('challenge');
    expect(challengeRes.headers.get('x-proxy-error-code')).toBeNull();
    expect(challengeRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await challengeRes.text()).toContain('Just a moment...');
  });

  it('allows passive raster /favicon.ico MIME types while still rejecting image/svg+xml', async () => {
    const rasterIconTypes = [
      'image/avif',
      'image/gif',
      'image/jpeg',
      'image/png',
      'image/vnd.microsoft.icon',
      'image/webp',
      'image/x-icon',
    ];

    for (const contentType of rasterIconTypes) {
      upstreamRequests = [];
      const payload = Buffer.from([0x00, 0x01, 0x02, 0x03]);
      upstreamHandler = (_req, res) => {
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': String(payload.byteLength),
        });
        res.end(payload);
      };

      const res = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/favicon.ico')}`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(contentType);
      expect(res.headers.get('x-proxy-error-code')).toBeNull();
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe(
        "sandbox; default-src 'none'",
      );
      expect(Buffer.from(await res.arrayBuffer())).toEqual(payload);
      expect(upstreamRequests).toHaveLength(1);
      expect(upstreamRequests[0]?.url).toBe('/favicon.ico');
    }

    upstreamRequests = [];
    upstreamHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      );
    };

    const svgRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/favicon.ico')}`,
    );
    expect(svgRes.status).toBe(415);
    expect(svgRes.headers.get('x-proxy-error-code')).toBe(
      'unsupported_content_type',
    );
    expect(await svgRes.text()).toContain('Unsupported content type');
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.url).toBe('/favicon.ico');
  });

  it('allows text/mf2+html responses with parameters and mixed casing while still rejecting disallowed types', async () => {
    const mf2ContentTypes = [
      'text/mf2+html',
      'text/mf2+html; charset=utf-8',
      'TEXT/MF2+HTML; charset=UTF-8',
    ];
    const payload = Buffer.from(
      '<!doctype html><html><body><div class="h-feed"><article class="h-entry"><a class="u-url p-name" href="https://example.com/1">Post 1</a></article></div></body></html>',
      'utf8',
    );

    for (const contentType of mf2ContentTypes) {
      upstreamRequests = [];
      upstreamHandler = (_req, res) => {
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': String(payload.byteLength),
        });
        res.end(payload);
      };

      const res = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/feed')}`,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(contentType);
      expect(res.headers.get('x-proxy-error-code')).toBeNull();
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe(
        "sandbox; default-src 'none'",
      );
      expect(Buffer.from(await res.arrayBuffer())).toEqual(payload);
      expect(upstreamRequests).toHaveLength(1);
      expect(upstreamRequests[0]?.url).toBe('/feed');
    }

    upstreamRequests = [];
    upstreamHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      );
    };

    const disallowedRes = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/feed')}`,
    );
    expect(disallowedRes.status).toBe(415);
    expect(disallowedRes.headers.get('x-proxy-error-code')).toBe(
      'unsupported_content_type',
    );
    expect(await disallowedRes.text()).toContain('Unsupported content type');
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.url).toBe('/feed');
  });
});
