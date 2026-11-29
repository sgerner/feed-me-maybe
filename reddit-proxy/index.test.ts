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
    ]) {
      const res = await fetch(
        `${workerdOrigin}/?url=${encodeURIComponent(unsafeTarget)}`,
      );
      expect(res.status).toBe(500);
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
    );
    expect(redirectRes.status).toBe(500);
    expect(await redirectRes.text()).toContain('Unsafe redirect target');
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0]?.url).toBe('/r/redirect');
  });

  it('rejects disallowed content types even on non-2xx responses', async () => {
    upstreamHandler = (_req, res) => {
      res.writeHead(404, { 'content-type': 'image/svg+xml' });
      res.end('<svg onload="alert(1)"/>');
    };

    const res = await fetch(
      `${workerdOrigin}/?url=${encodeURIComponent('https://8.8.8.8/r/test.json')}`,
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Unsupported content type');
    expect(upstreamRequests).toHaveLength(1);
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
});
