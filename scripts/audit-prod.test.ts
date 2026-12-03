import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  buildProductionAuditSet,
  loadBundledPackagesManifest,
  parseBundledPackagesManifest,
  type PackageJsonManifest,
  type PackageLockManifest,
} from './audit-prod.ts';
import {
  BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  resolveLockfilePackagePath,
  type BundledPackagesManifest,
} from './bundled-packages.ts';
import {
  createDefaultCheckWatchPlan,
  runCheckWatch,
  type SignalSource,
} from './check-watch.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');

describe('resolveLockfilePackagePath', () => {
  it('resolves top-level, scoped, query-suffixed, and nested node_modules paths', () => {
    expect(
      resolveLockfilePackagePath(
        path.join(repoRoot, 'node_modules/devalue/index.js?v=123'),
        repoRoot,
      ),
    ).toBe('node_modules/devalue');

    expect(
      resolveLockfilePackagePath(
        `\0${path.join(repoRoot, 'node_modules/@skeletonlabs/skeleton/src/themes/cerberus.css')}`,
        repoRoot,
      ),
    ).toBe('node_modules/@skeletonlabs/skeleton');

    expect(
      resolveLockfilePackagePath(
        path.join(
          repoRoot,
          'node_modules/sanitize-html/node_modules/entities/lib/esm/index.js',
        ),
        repoRoot,
      ),
    ).toBe('node_modules/sanitize-html/node_modules/entities');
  });

  it('ignores app source files, virtual modules, and cache directories', () => {
    expect(
      resolveLockfilePackagePath(path.join(repoRoot, 'src/sw.ts'), repoRoot),
    ).toBeNull();
    expect(
      resolveLockfilePackagePath('virtual:pwa-register', repoRoot),
    ).toBeNull();
    expect(resolveLockfilePackagePath('node:crypto', repoRoot)).toBeNull();
    expect(
      resolveLockfilePackagePath(
        path.join(repoRoot, 'node_modules/.vite/deps/svelte.js'),
        repoRoot,
      ),
    ).toBeNull();
  });
});

describe('audit-prod manifest validation and shipped package resolution', () => {
  it('fails immediately when the bundle manifest file is missing', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'audit-prod-missing-'));
    try {
      const missingPath = path.join(
        tempDir,
        BUNDLED_PACKAGES_MANIFEST_REL_PATH,
      );
      expect(() => loadBundledPackagesManifest(missingPath)).toThrow(
        /Bundle manifest is missing/,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed or empty bundle manifests', () => {
    expect(() => parseBundledPackagesManifest('{not-json')).toThrow(
      /Invalid JSON/,
    );
    expect(() =>
      parseBundledPackagesManifest(
        JSON.stringify({
          version: 1,
          packages: [],
          outputs: { server: [], client: [], serviceWorker: [], css: [] },
        }),
      ),
    ).toThrow(/non-empty array/);
  });

  it('fails immediately when the bundle manifest lists unresolved packages', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as PackageJsonManifest;
    const lock = JSON.parse(
      readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
    ) as PackageLockManifest;

    const badManifest: BundledPackagesManifest = {
      version: 1,
      packages: ['node_modules/devalue', 'node_modules/@nonexistent/pkg'],
      outputs: {
        server: ['node_modules/devalue'],
        client: [],
        serviceWorker: ['node_modules/@nonexistent/pkg'],
        css: [],
      },
    };

    expect(() => buildProductionAuditSet(pkg, lock, badManifest)).toThrow(
      /Unresolved bundled package\(s\) not found in package-lock\.json: node_modules\/@nonexistent\/pkg/,
    );
  });

  it('combines externalized runtime packages and recorded bundled packages while excluding CLI dev tools', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as PackageJsonManifest;
    const lock = JSON.parse(
      readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
    ) as PackageLockManifest;

    const manifest: BundledPackagesManifest = {
      version: 1,
      packages: [
        'node_modules/@skeletonlabs/skeleton',
        'node_modules/@sveltejs/adapter-node',
        'node_modules/@sveltejs/adapter-server',
        'node_modules/@sveltejs/kit',
        'node_modules/@vite-pwa/workbox-swkit',
        'node_modules/clsx',
        'node_modules/cookie',
        'node_modules/devalue',
        'node_modules/esm-env',
        'node_modules/marked',
        'node_modules/svelte',
        'node_modules/tailwindcss',
      ],
      outputs: {
        server: [
          'node_modules/@sveltejs/adapter-node',
          'node_modules/@sveltejs/adapter-server',
          'node_modules/@sveltejs/kit',
          'node_modules/clsx',
          'node_modules/cookie',
          'node_modules/devalue',
          'node_modules/esm-env',
          'node_modules/svelte',
        ],
        client: [
          'node_modules/@sveltejs/kit',
          'node_modules/clsx',
          'node_modules/devalue',
          'node_modules/esm-env',
          'node_modules/marked',
          'node_modules/svelte',
        ],
        serviceWorker: ['node_modules/@vite-pwa/workbox-swkit'],
        css: [
          'node_modules/@skeletonlabs/skeleton',
          'node_modules/tailwindcss',
        ],
      },
    };

    const tempDir = mkdtempSync(path.join(tmpdir(), 'audit-prod-valid-'));
    try {
      const manifestPath = path.join(tempDir, 'bundled-packages.json');
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      const loaded = loadBundledPackagesManifest(manifestPath);
      const result = buildProductionAuditSet(pkg, lock, loaded);

      const expectedExternalizedKeys = Object.entries(lock.packages ?? {})
        .filter(([key, entry]) => key !== '' && entry.dev !== true)
        .map(([key]) => key)
        .sort();

      expect(expectedExternalizedKeys.length).toBeGreaterThan(0);
      expect(result.externalizedLockfileKeys).toEqual(expectedExternalizedKeys);
      expect(result.bundledLockfileKeys).toHaveLength(12);
      expect(result.bundledDevLockfileKeys).toHaveLength(11);
      expect(result.shippedLockfileKeys).toHaveLength(
        expectedExternalizedKeys.length + 11,
      );

      // Bundled packages across all four outputs and externalized runtime packages are included and promoted
      for (const expectedKey of [
        'node_modules/@sveltejs/kit',
        'node_modules/@sveltejs/adapter-node',
        'node_modules/svelte',
        'node_modules/devalue',
        'node_modules/@vite-pwa/workbox-swkit',
        'node_modules/@skeletonlabs/skeleton',
        'node_modules/tailwindcss',
        'node_modules/better-sqlite3',
        'node_modules/linkedom',
        'node_modules/marked',
        'node_modules/rss-parser',
        'node_modules/undici',
      ]) {
        expect(result.shippedLockfileKeys).toContain(expectedKey);
        expect(
          result.synthesizedPackageLock.packages?.[expectedKey]?.dev,
        ).toBeUndefined();
      }

      // Unbundled CLI-only dev tools and nested CLI subdependencies are excluded
      for (const excludedKey of [
        'node_modules/drizzle-kit',
        'node_modules/drizzle-orm',
        'node_modules/esbuild',
        'node_modules/eslint',
        'node_modules/vitest',
        'node_modules/wrangler',
        'node_modules/youch/node_modules/cookie',
      ]) {
        expect(result.shippedLockfileKeys).not.toContain(excludedKey);
        expect(
          result.synthesizedPackageLock.packages?.[excludedKey],
        ).toBeUndefined();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

const sourceFileCache = new Map<string, ts.SourceFile | undefined>();

function resolveWorkspaceProgramFiles(tsconfigRelPath: string): string[] {
  const configPath = path.join(repoRoot, tsconfigRelPath);
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  expect(readResult.error).toBeUndefined();

  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    repoRoot,
    undefined,
    configPath,
  );
  expect(parsed.errors).toEqual([]);

  const baseHost = ts.createCompilerHost(parsed.options);
  const originalGetSourceFile = baseHost.getSourceFile.bind(baseHost);
  baseHost.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    onError,
    shouldCreateNewSourceFile,
  ) => {
    if (shouldCreateNewSourceFile) {
      return originalGetSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    }
    const cacheKey =
      typeof languageVersionOrOptions === 'number'
        ? `${fileName}::${languageVersionOrOptions}`
        : `${fileName}::${languageVersionOrOptions.languageVersion}::${languageVersionOrOptions.impliedNodeFormat ?? ''}`;
    if (sourceFileCache.has(cacheKey)) {
      return sourceFileCache.get(cacheKey);
    }
    const sourceFile = originalGetSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
    sourceFileCache.set(cacheKey, sourceFile);
    return sourceFile;
  };

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
    host: baseHost,
  });

  const normalizedRoot = `${repoRoot.replaceAll('\\', '/')}/`;
  return program
    .getSourceFiles()
    .map((sf) => sf.fileName.replaceAll('\\', '/'))
    .filter(
      (filePath) =>
        filePath.startsWith(normalizedRoot) &&
        !filePath.includes('/node_modules/') &&
        !filePath.includes('/.svelte-kit/'),
    )
    .map((filePath) => filePath.slice(normalizedRoot.length))
    .sort();
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('TypeScript runtime program boundaries', () => {
  it('keeps src/sw.ts, scripts/**, and reddit-proxy/index.js isolated across all four tsconfig programs', () => {
    const appFiles = resolveWorkspaceProgramFiles('tsconfig.json');
    const swFiles = resolveWorkspaceProgramFiles('tsconfig.sw.json');
    const scriptsFiles = resolveWorkspaceProgramFiles('tsconfig.scripts.json');
    const workerFiles = resolveWorkspaceProgramFiles('tsconfig.worker.json');

    // App/server program (tsconfig.json)
    expect(appFiles).toContain('src/hooks.server.ts');
    expect(appFiles).toContain('static/offline.js');
    expect(appFiles).not.toContain('src/sw.ts');
    expect(appFiles.filter((file) => file.startsWith('scripts/'))).toEqual([]);
    expect(appFiles.filter((file) => file.startsWith('reddit-proxy/'))).toEqual(
      [],
    );
    expect(appFiles).not.toContain('reddit-proxy/index.js');
    expect(appFiles).not.toContain('vite.config.ts');
    expect(appFiles).not.toContain('vitest.config.ts');
    expect(appFiles).not.toContain('drizzle.config.ts');
    expect(appFiles).not.toContain('eslint.config.js');

    // Service Worker program (tsconfig.sw.json)
    expect(swFiles).toContain('src/sw.ts');
    expect(swFiles.filter((file) => file.startsWith('scripts/'))).toEqual([]);
    expect(swFiles.filter((file) => file.startsWith('reddit-proxy/'))).toEqual(
      [],
    );
    expect(swFiles).not.toContain('reddit-proxy/index.js');

    // Node CLI, root configs, and proxy unit test program (tsconfig.scripts.json)
    expect(scriptsFiles).toContain('scripts/audit-prod.ts');
    expect(scriptsFiles).toContain('scripts/audit-prod.test.ts');
    expect(scriptsFiles).toContain('scripts/bundled-packages.ts');
    expect(scriptsFiles).toContain('scripts/check-watch.ts');
    expect(scriptsFiles).toContain('reddit-proxy/index.test.ts');
    expect(scriptsFiles).toContain('reddit-proxy/index.d.ts');
    expect(scriptsFiles).toContain('vite.config.ts');
    expect(scriptsFiles).toContain('vitest.config.ts');
    expect(scriptsFiles).toContain('drizzle.config.ts');
    expect(scriptsFiles).toContain('eslint.config.js');
    expect(scriptsFiles).not.toContain('src/sw.ts');
    expect(scriptsFiles).not.toContain('reddit-proxy/index.js');

    // Cloudflare Worker program (tsconfig.worker.json)
    expect(workerFiles).toEqual([
      'reddit-proxy/index.d.ts',
      'reddit-proxy/index.js',
    ]);
  }, 30_000);
});

describe('check-watch orchestration', () => {
  it('configures svelte-kit sync and concurrent watchers for all four tsconfig files', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['check:watch']).toBe('node scripts/check-watch.ts');

    const plan = createDefaultCheckWatchPlan({ color: false });
    expect(plan.syncCommand.args.at(-1)).toBe('sync');
    expect(plan.watchers.map((watcher) => watcher.label)).toEqual([
      'tsconfig.json',
      'tsconfig.sw.json',
      'tsconfig.scripts.json',
      'tsconfig.worker.json',
    ]);
    for (const watcher of plan.watchers) {
      expect(watcher.args).toContain('--watch');
      expect(watcher.args).toContain('--preserveWatchOutput');
    }
  });

  it('stops all child watchers cleanly on SIGINT without leaking background processes', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'check-watch-sigint-'));
    try {
      const signalBus = new EventEmitter();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const watcherScript = [
        'const fs = require("node:fs");',
        'fs.writeFileSync(process.argv[1], String(process.pid), "utf8");',
        'setInterval(() => {}, 1000);',
      ].join(' ');

      const pidFiles = ['a.pid', 'b.pid', 'c.pid', 'd.pid'].map((name) =>
        path.join(tempDir, name),
      );

      const watchPromise = runCheckWatch({
        cwd: tempDir,
        stdout,
        stderr,
        signalSource: signalBus as unknown as SignalSource,
        killTimeoutMs: 1_000,
        syncCommand: {
          label: 'sync',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
        watchers: pidFiles.map((pidFile, idx) => ({
          label: `watcher-${idx}`,
          command: process.execPath,
          args: ['-e', watcherScript, pidFile],
        })),
      });

      const deadline = Date.now() + 5_000;
      while (!pidFiles.every((file) => existsSync(file))) {
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for test watchers to start');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const pids = pidFiles.map((file) =>
        Number.parseInt(readFileSync(file, 'utf8'), 10),
      );
      expect(
        pids.every((pid) => Number.isInteger(pid) && isPidAlive(pid)),
      ).toBe(true);

      signalBus.emit('SIGINT', 'SIGINT');
      const exitCode = await watchPromise;
      expect(exitCode).toBe(0);
      expect(pids.some((pid) => isPidAlive(pid))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('terminates sibling watchers and fails when any child watcher exits unexpectedly', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'check-watch-crash-'));
    try {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let stderrOutput = '';
      stderr.setEncoding('utf8');
      stderr.on('data', (chunk: string) => {
        stderrOutput += chunk;
      });

      const keepAliveScript = [
        'const fs = require("node:fs");',
        'fs.writeFileSync(process.argv[1], String(process.pid), "utf8");',
        'setInterval(() => {}, 1000);',
      ].join(' ');

      const crashAfterReadyScript = [
        'const fs = require("node:fs");',
        'const waitUntilReady = () => {',
        '  if (process.argv.slice(1).every((f) => fs.existsSync(f))) {',
        '    process.exit(2);',
        '  }',
        '  setTimeout(waitUntilReady, 15);',
        '};',
        'waitUntilReady();',
      ].join(' ');

      const pidFiles = ['sw.pid', 'scripts.pid', 'worker.pid'].map((name) =>
        path.join(tempDir, name),
      );

      const exitCode = await runCheckWatch({
        cwd: tempDir,
        stdout,
        stderr,
        killTimeoutMs: 1_000,
        syncCommand: {
          label: 'sync',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
        watchers: [
          ...pidFiles.map((pidFile, idx) => ({
            label: `keepalive-${idx}`,
            command: process.execPath,
            args: ['-e', keepAliveScript, pidFile],
          })),
          {
            label: 'crashing-watcher',
            command: process.execPath,
            args: ['-e', crashAfterReadyScript, ...pidFiles],
          },
        ],
      });

      expect(exitCode).toBe(2);
      expect(stderrOutput).toContain(
        'Watcher "crashing-watcher" exited unexpectedly',
      );

      const pids = pidFiles.map((file) =>
        Number.parseInt(readFileSync(file, 'utf8'), 10),
      );
      expect(pids.some((pid) => isPidAlive(pid))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
