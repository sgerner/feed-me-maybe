import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { checkDeclarations, watchDeclarations } from './check-declarations.ts';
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
      const result = buildProductionAuditSet(pkg, lock, loaded, {
        rootDir: repoRoot,
      });

      const expectedExternalizedKeys = Object.entries(lock.packages ?? {})
        .filter(([key, entry]) => key !== '' && entry.dev !== true)
        .map(([key]) => key)
        .sort();

      expect(expectedExternalizedKeys.length).toBeGreaterThan(0);
      expect(result.externalizedLockfileKeys).toEqual(expectedExternalizedKeys);
      expect(result.bundledLockfileKeys).toHaveLength(13);
      expect(result.bundledDevLockfileKeys).toHaveLength(12);
      expect(result.shippedLockfileKeys).toHaveLength(
        expectedExternalizedKeys.length + 12,
      );

      // Bundled packages across all four outputs, pre-inlined sub-dependencies, and externalized runtime packages are included and promoted
      for (const expectedKey of [
        'node_modules/@sveltejs/kit',
        'node_modules/@sveltejs/adapter-node',
        'node_modules/svelte',
        'node_modules/devalue',
        'node_modules/@vite-pwa/workbox-swkit',
        'node_modules/idb',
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
      expect(
        result.synthesizedPackageLock.packages?.[
          'node_modules/@vite-pwa/workbox-swkit'
        ]?.dependencies?.idb,
      ).toBe('^8.0.4');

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

  it('transitively expands inlinedDependencies and bundleDependencies without expanding unbundled compiler deps', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'audit-prod-prebundled-'));
    try {
      const workboxDir = path.join(tempDir, 'node_modules/workbox-like');
      mkdirSync(workboxDir, { recursive: true });
      writeFileSync(
        path.join(workboxDir, 'package.json'),
        JSON.stringify({
          name: 'workbox-like',
          version: '1.0.0',
          dependencies: {
            'inlined-leaf': '^2.0.0',
            'unbundled-compiler': '^1.0.0',
          },
          inlinedDependencies: {
            'inlined-leaf': '2.0.0',
          },
        }),
        'utf8',
      );

      const pkg: PackageJsonManifest = {
        name: 'fixture-app',
        version: '0.1.0',
        dependencies: {
          'runtime-pkg': '^1.0.0',
        },
      };
      const lock: PackageLockManifest = {
        name: 'fixture-app',
        version: '0.1.0',
        lockfileVersion: 3,
        packages: {
          '': {
            name: 'fixture-app',
            version: '0.1.0',
            dependencies: { 'runtime-pkg': '^1.0.0' },
          },
          'node_modules/runtime-pkg': {
            version: '1.0.0',
          },
          'node_modules/workbox-like': {
            version: '1.0.0',
            dev: true,
            dependencies: {
              'inlined-leaf': '^2.0.0',
              'unbundled-compiler': '^1.0.0',
            },
          },
          'node_modules/inlined-leaf': {
            version: '2.0.0',
            dev: true,
            dependencies: {
              'transitive-dep': '^3.0.0',
            },
            optionalDependencies: {
              'installed-opt': '^1.0.0',
              'uninstalled-opt': '^1.0.0',
            },
          },
          'node_modules/transitive-dep': {
            version: '3.0.0',
            dev: true,
          },
          'node_modules/installed-opt': {
            version: '1.0.0',
            dev: true,
            optional: true,
          },
          'node_modules/unbundled-compiler': {
            version: '1.0.0',
            dev: true,
          },
          'node_modules/bundled-host': {
            version: '1.0.0',
            dev: true,
            bundleDependencies: true,
            dependencies: {
              'bundled-child': '^1.1.0',
            },
            optionalDependencies: {
              'missing-opt': '^1.0.0',
            },
          },
          'node_modules/bundled-host/node_modules/bundled-child': {
            version: '1.1.0',
            dev: true,
            inBundle: true,
            dependencies: {
              'ancestor-shared': '^4.0.0',
            },
          },
          'node_modules/ancestor-shared': {
            version: '4.0.0',
            dev: true,
          },
          'node_modules/cli-tool': {
            version: '9.0.0',
            dev: true,
          },
        },
      };
      const manifest: BundledPackagesManifest = {
        version: 1,
        packages: ['node_modules/workbox-like', 'node_modules/bundled-host'],
        outputs: {
          server: ['node_modules/bundled-host'],
          client: [],
          serviceWorker: ['node_modules/workbox-like'],
          css: [],
        },
      };

      const result = buildProductionAuditSet(pkg, lock, manifest, {
        rootDir: tempDir,
      });

      for (const expectedKey of [
        'node_modules/runtime-pkg',
        'node_modules/workbox-like',
        'node_modules/inlined-leaf',
        'node_modules/transitive-dep',
        'node_modules/installed-opt',
        'node_modules/bundled-host',
        'node_modules/bundled-host/node_modules/bundled-child',
        'node_modules/ancestor-shared',
      ]) {
        expect(result.shippedLockfileKeys).toContain(expectedKey);
        expect(
          result.synthesizedPackageLock.packages?.[expectedKey]?.dev,
        ).toBeUndefined();
      }

      // Ancestor scope dependency link is retained on nested bundled-child
      expect(
        result.synthesizedPackageLock.packages?.[
          'node_modules/bundled-host/node_modules/bundled-child'
        ]?.dependencies?.['ancestor-shared'],
      ).toBe('^4.0.0');

      // Unbundled compiler dependency of top-level manifest package and CLI tools remain excluded
      expect(result.shippedLockfileKeys).not.toContain(
        'node_modules/unbundled-compiler',
      );
      expect(result.shippedLockfileKeys).not.toContain('node_modules/cli-tool');
      expect(
        result.synthesizedPackageLock.packages?.['node_modules/workbox-like']
          ?.dependencies,
      ).toEqual({ 'inlined-leaf': '^2.0.0' });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('synthesizes isolated nested entries for unlisted or version-mismatched exact inlinedDependencies without promoting unrelated hoisted dev packages', () => {
    const pkg: PackageJsonManifest = {
      name: 'fixture-app',
      version: '0.1.0',
    };
    const lock: PackageLockManifest = {
      name: 'fixture-app',
      version: '0.1.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'fixture-app',
          version: '0.1.0',
        },
        'node_modules/prebundled-pkg': {
          version: '1.0.0',
          dev: true,
          inlinedDependencies: {
            'unlisted-dep': '1.2.3',
            'mismatched-dep': '2.0.0',
          },
        },
        'node_modules/mismatched-dep': {
          version: '9.9.9',
          dev: true,
        },
      },
    };
    const manifest: BundledPackagesManifest = {
      version: 1,
      packages: ['node_modules/prebundled-pkg'],
      outputs: {
        server: [],
        client: [],
        serviceWorker: ['node_modules/prebundled-pkg'],
        css: [],
      },
    };

    const result = buildProductionAuditSet(pkg, lock, manifest);

    expect(result.shippedLockfileKeys).toContain(
      'node_modules/prebundled-pkg/node_modules/unlisted-dep',
    );
    expect(result.shippedLockfileKeys).toContain(
      'node_modules/prebundled-pkg/node_modules/mismatched-dep',
    );
    expect(result.shippedLockfileKeys).not.toContain(
      'node_modules/mismatched-dep',
    );
    expect(
      result.synthesizedPackageLock.packages?.[
        'node_modules/prebundled-pkg/node_modules/unlisted-dep'
      ],
    ).toEqual({ version: '1.2.3', inBundle: true });
    expect(
      result.synthesizedPackageLock.packages?.[
        'node_modules/prebundled-pkg/node_modules/mismatched-dep'
      ],
    ).toEqual({ version: '2.0.0', inBundle: true });
    expect(
      result.synthesizedPackageLock.packages?.['node_modules/prebundled-pkg']
        ?.dependencies,
    ).toEqual({
      'unlisted-dep': '1.2.3',
      'mismatched-dep': '2.0.0',
    });
    expect(
      result.synthesizedPackageJson.dependencies?.['mismatched-dep'],
    ).toBeUndefined();
  });

  it('handles cyclic pre-bundled dependencies and fails closed on unresolved required pre-bundled dependencies', () => {
    const pkg: PackageJsonManifest = {
      name: 'fixture-app',
      version: '0.1.0',
    };
    const cyclicLock: PackageLockManifest = {
      name: 'fixture-app',
      version: '0.1.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '0.1.0' },
        'node_modules/pkg-a': {
          version: '1.0.0',
          dev: true,
          bundledDependencies: ['pkg-b'],
          dependencies: { 'pkg-b': '^1.0.0' },
        },
        'node_modules/pkg-b': {
          version: '1.0.0',
          dev: true,
          dependencies: { 'pkg-a': '^1.0.0' },
        },
      },
    };
    const cyclicManifest: BundledPackagesManifest = {
      version: 1,
      packages: ['node_modules/pkg-a'],
      outputs: {
        server: ['node_modules/pkg-a'],
        client: [],
        serviceWorker: [],
        css: [],
      },
    };

    const cyclicResult = buildProductionAuditSet(
      pkg,
      cyclicLock,
      cyclicManifest,
    );
    expect(cyclicResult.shippedLockfileKeys).toEqual([
      'node_modules/pkg-a',
      'node_modules/pkg-b',
    ]);

    const missingLock: PackageLockManifest = {
      name: 'fixture-app',
      version: '0.1.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-app', version: '0.1.0' },
        'node_modules/pkg-a': {
          version: '1.0.0',
          dev: true,
          bundleDependencies: ['missing-dep'],
          dependencies: { 'missing-dep': '^1.0.0' },
        },
      },
    };

    expect(() =>
      buildProductionAuditSet(pkg, missingLock, cyclicManifest),
    ).toThrow(
      /Unresolved bundled dependency "missing-dep" of "node_modules\/pkg-a" not found in package-lock\.json/,
    );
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
    expect(scriptsFiles).toContain('scripts/check-declarations.ts');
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
    const workerConfigRaw = JSON.parse(
      readFileSync(path.join(repoRoot, 'tsconfig.worker.json'), 'utf8'),
    ) as {
      compilerOptions?: { skipLibCheck?: boolean };
      include?: string[];
    };
    expect(workerConfigRaw.compilerOptions?.skipLibCheck).toBe(false);
    expect(workerConfigRaw.include).toEqual(['reddit-proxy/index.js']);
    expect(workerFiles).toEqual([
      'reddit-proxy/index.d.ts',
      'reddit-proxy/index.js',
    ]);
  }, 30_000);

  it('enforces NodeNext resolution with explicit extensions across scripts and non-test server modules', () => {
    const scriptsConfigRaw = JSON.parse(
      readFileSync(path.join(repoRoot, 'tsconfig.scripts.json'), 'utf8'),
    ) as {
      compilerOptions?: {
        module?: string;
        moduleResolution?: string;
        allowImportingTsExtensions?: boolean;
      };
    };
    expect(scriptsConfigRaw.compilerOptions?.module).toBe('NodeNext');
    expect(scriptsConfigRaw.compilerOptions?.moduleResolution).toBe('NodeNext');
    expect(scriptsConfigRaw.compilerOptions?.allowImportingTsExtensions).toBe(
      true,
    );

    const configPath = path.join(repoRoot, 'tsconfig.scripts.json');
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

    const preferenceInputPath = path
      .join(repoRoot, 'src/lib/server/ai/preference-input.ts')
      .replaceAll('\\', '/');
    const originalPreferenceInput = readFileSync(preferenceInputPath, 'utf8');
    const extensionlessPreferenceInput = originalPreferenceInput.replace(
      "'./decision-input.ts'",
      "'./decision-input'",
    );
    expect(extensionlessPreferenceInput).not.toBe(originalPreferenceInput);

    const overrideHost = ts.createCompilerHost(parsed.options);
    const originalGetSourceFile = overrideHost.getSourceFile.bind(overrideHost);
    overrideHost.getSourceFile = (
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    ) => {
      if (fileName.replaceAll('\\', '/') === preferenceInputPath) {
        return ts.createSourceFile(
          fileName,
          extensionlessPreferenceInput,
          languageVersionOrOptions,
          true,
        );
      }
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

    const overrideProgram = ts.createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      host: overrideHost,
    });
    const overrideSourceFile =
      overrideProgram.getSourceFile(preferenceInputPath);
    expect(overrideSourceFile).toBeDefined();
    const overrideDiagnostics = ts.getPreEmitDiagnostics(
      overrideProgram,
      overrideSourceFile,
    );
    expect(overrideDiagnostics.map((diag) => diag.code)).toContain(2835);

    const collectSourceFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectSourceFiles(fullPath));
        } else if (
          /\.(?:ts|js|mjs)$/.test(entry.name) &&
          !/\.(?:test|spec)\.(?:ts|js|mjs)$/.test(entry.name)
        ) {
          results.push(fullPath);
        }
      }
      return results;
    };

    const missingExtensions: string[] = [];
    const scannedFiles = [
      ...collectSourceFiles(path.join(repoRoot, 'scripts')),
      ...collectSourceFiles(path.join(repoRoot, 'src/lib/server')),
    ];
    for (const filePath of scannedFiles) {
      const relPath = path.relative(repoRoot, filePath).replaceAll('\\', '/');
      const sourceText = readFileSync(filePath, 'utf8');
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node: ts.Node): void => {
        let specifier: ts.StringLiteral | null = null;
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          specifier = node.moduleSpecifier;
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          specifier = node.arguments[0];
        }
        if (specifier) {
          const text = specifier.text;
          if (
            (text.startsWith('./') ||
              text.startsWith('../') ||
              text.startsWith('#lib/')) &&
            !/\.(?:ts|mts|js|mjs|cjs|json)$/.test(text)
          ) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(
              specifier.getStart(sourceFile),
            );
            missingExtensions.push(`${relPath}:${line + 1} -> ${text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    expect(missingExtensions).toEqual([]);

    const cliProbeOutput = execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        [
          "const auditProd = await import('./scripts/audit-prod.ts');",
          "const bundledPackages = await import('./scripts/bundled-packages.ts');",
          "const checkDeclarations = await import('./scripts/check-declarations.ts');",
          "const checkWatch = await import('./scripts/check-watch.ts');",
          'console.log(JSON.stringify({',
          "  auditProd: typeof auditProd.buildProductionAuditSet === 'function',",
          "  bundledPackages: typeof bundledPackages.resolveLockfilePackagePath === 'function',",
          "  checkDeclarations: typeof checkDeclarations.checkDeclarations === 'function',",
          "  checkWatch: typeof checkWatch.runCheckWatch === 'function',",
          '}));',
        ].join('\n'),
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
      },
    );
    expect(JSON.parse(cliProbeOutput.trim())).toEqual({
      auditProd: true,
      bundledPackages: true,
      checkDeclarations: true,
      checkWatch: true,
    });
  }, 30_000);
});

describe('declaration checks and worker export parity', () => {
  const originalWorkerJs = readFileSync(
    path.join(repoRoot, 'reddit-proxy/index.js'),
    'utf8',
  );
  const originalWorkerDts = readFileSync(
    path.join(repoRoot, 'reddit-proxy/index.d.ts'),
    'utf8',
  );

  it('passes on repository declarations and allows src/app.d.ts Drizzle ORM schema imports without leaking node_modules errors', () => {
    const baseline = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
    });
    expect(baseline.ok).toBe(true);
    expect(baseline.issues).toEqual([]);
    expect(baseline.declarationFiles).toEqual([
      'reddit-proxy/index.d.ts',
      'src/app.d.ts',
    ]);

    const withDrizzleImports = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'src/app.d.ts': [
          '/// <reference types="@sveltejs/kit" />',
          "import type { SavedSearch } from '#lib/server/saved-searches.ts';",
          "import type { feeds, sessions } from '#lib/server/db/schema.ts';",
          'declare global {',
          '  namespace App {',
          '    interface Locals {',
          '      sessionId?: string;',
          '      userId?: string;',
          '      savedSearches?: SavedSearch[];',
          '      pinnedSearches?: SavedSearch[];',
          '      activeFeed?: typeof feeds.$inferSelect;',
          '      activeSession?: typeof sessions.$inferSelect;',
          '    }',
          '  }',
          '}',
          'export {};',
          '',
        ].join('\n'),
      },
    });
    expect(withDrizzleImports.ok).toBe(true);
    expect(withDrizzleImports.issues).toEqual([]);
  }, 30_000);

  it('fails on broken src/app.d.ts, scripts/*.d.ts, and reddit-proxy/index.d.ts types without exposing node_modules diagnostics', () => {
    const brokenAppDts = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'src/app.d.ts': [
          '/// <reference types="@sveltejs/kit" />',
          'declare global {',
          '  namespace App {',
          '    interface Locals {',
          '      broken: MissingLocalsType;',
          '    }',
          '  }',
          '}',
          'export {};',
          '',
        ].join('\n'),
      },
    });
    expect(brokenAppDts.ok).toBe(false);
    expect(brokenAppDts.issues.map((issue) => issue.file)).toEqual([
      'src/app.d.ts',
    ]);
    expect(brokenAppDts.formattedOutput).toContain('MissingLocalsType');
    expect(brokenAppDts.formattedOutput).not.toContain('node_modules/');

    const brokenScriptsDts = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'scripts/custom-env.d.ts':
          'export type BrokenCliType = UnknownCliType;\n',
      },
    });
    expect(brokenScriptsDts.ok).toBe(false);
    expect(brokenScriptsDts.declarationFiles).toContain(
      'scripts/custom-env.d.ts',
    );
    expect(brokenScriptsDts.issues.map((issue) => issue.file)).toEqual([
      'scripts/custom-env.d.ts',
    ]);
    expect(brokenScriptsDts.formattedOutput).toContain('UnknownCliType');

    const brokenWorkerDts = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'reddit-proxy/index.d.ts': [
          'export function isSafeTargetUrl(value: MissingWorkerType): boolean;',
          'declare const worker: { fetch(request: Request): Promise<Response> };',
          'export default worker;',
          '',
        ].join('\n'),
      },
    });
    expect(brokenWorkerDts.ok).toBe(false);
    expect(
      brokenWorkerDts.issues.every(
        (issue) => issue.file === 'reddit-proxy/index.d.ts',
      ),
    ).toBe(true);
    expect(brokenWorkerDts.formattedOutput).toContain('MissingWorkerType');

    const mismatchedSignature = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'reddit-proxy/index.d.ts': [
          'export function isSafeTargetUrl(value: number): number;',
          'declare const worker: { fetch(request: Request): Promise<Response> };',
          'export default worker;',
          '',
        ].join('\n'),
      },
    });
    expect(mismatchedSignature.ok).toBe(false);
    expect(mismatchedSignature.formattedOutput).toContain('isSafeTargetUrl');
    expect(mismatchedSignature.formattedOutput).toContain(
      'is not assignable to its declaration in reddit-proxy/index.d.ts',
    );
  }, 30_000);

  it('enforces two-way value export parity between reddit-proxy/index.js and reddit-proxy/index.d.ts while ignoring pure type exports', () => {
    const pureTypeExports = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'reddit-proxy/index.d.ts': [
          originalWorkerDts.trimEnd(),
          'export type ProxyRouteKind = "explicit" | "legacy";',
          'export interface ProxyDiagnostics { readonly redirected: boolean; }',
          '',
        ].join('\n'),
      },
    });
    expect(pureTypeExports.ok).toBe(true);
    expect(pureTypeExports.issues).toEqual([]);

    const phantomDtsExport = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'reddit-proxy/index.d.ts': [
          originalWorkerDts.trimEnd(),
          'export function nonexistentWorkerHelper(url: string): boolean;',
          '',
        ].join('\n'),
      },
    });
    expect(phantomDtsExport.ok).toBe(false);
    expect(phantomDtsExport.issues).toEqual([
      expect.objectContaining({
        file: 'reddit-proxy/index.d.ts',
        message:
          'Export "nonexistentWorkerHelper" is declared in reddit-proxy/index.d.ts but not exported by reddit-proxy/index.js.',
      }),
    ]);

    const workerConfigPath = path.join(repoRoot, 'tsconfig.worker.json');
    const workerConfigRead = ts.readConfigFile(
      workerConfigPath,
      ts.sys.readFile,
    );
    const workerParsed = ts.parseJsonConfigFileContent(
      workerConfigRead.config,
      ts.sys,
      repoRoot,
      undefined,
      workerConfigPath,
    );
    const workerDtsAbs = path.join(repoRoot, 'reddit-proxy/index.d.ts');
    const workerHost = ts.createCompilerHost(workerParsed.options);
    const origWorkerGetSf = workerHost.getSourceFile.bind(workerHost);
    workerHost.getSourceFile = (fileName, langVer, onError, shouldCreate) => {
      if (path.resolve(fileName) === workerDtsAbs) {
        return ts.createSourceFile(
          fileName,
          `${originalWorkerDts.trimEnd()}\nexport function nonexistentWorkerHelper(url: string): boolean;\n`,
          langVer,
        );
      }
      return origWorkerGetSf(fileName, langVer, onError, shouldCreate);
    };
    const workerProg = ts.createProgram({
      rootNames: workerParsed.fileNames,
      options: workerParsed.options,
      host: workerHost,
    });
    const workerDiagnosticMessages = ts
      .getPreEmitDiagnostics(workerProg)
      .map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, '\n'))
      .join('\n');
    expect(workerDiagnosticMessages).toContain('nonexistentWorkerHelper');

    const undeclaredJsExport = checkDeclarations({
      cwd: repoRoot,
      pretty: false,
      sourceFileCache,
      fileOverrides: {
        'reddit-proxy/index.js': [
          originalWorkerJs.trimEnd(),
          'export const undeclaredWorkerHelper = () => true;',
          '',
        ].join('\n'),
      },
    });
    expect(undeclaredJsExport.ok).toBe(false);
    expect(undeclaredJsExport.issues).toEqual([
      expect.objectContaining({
        file: 'reddit-proxy/index.js',
        message:
          'Export "undeclaredWorkerHelper" is exported by reddit-proxy/index.js but not declared in reddit-proxy/index.d.ts.',
      }),
    ]);
  }, 30_000);

  it('re-runs declaration checks on watched directory changes and closes watchers on SIGINT', async () => {
    const signalBus = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const watchedCallbacks: Array<{
      dirPath: string;
      callback: ts.DirectoryWatcherCallback;
      closed: boolean;
    }> = [];
    const results: boolean[] = [];

    const watchPromise = watchDeclarations({
      cwd: repoRoot,
      pretty: false,
      debounceMs: 10,
      stdout,
      stderr,
      signalSource: signalBus as unknown as SignalSource,
      watchDirectory: (dirPath, callback) => {
        const record = { dirPath, callback, closed: false };
        watchedCallbacks.push(record);
        return {
          close() {
            record.closed = true;
          },
        };
      },
      watchFile: () => ({ close() {} }),
      onCheckComplete: (result) => {
        results.push(result.ok);
      },
    });

    expect(results).toEqual([true]);
    expect(
      watchedCallbacks.some((entry) =>
        entry.dirPath.replaceAll('\\', '/').endsWith('/reddit-proxy'),
      ),
    ).toBe(true);

    const workerWatcher = watchedCallbacks.find((entry) =>
      entry.dirPath.replaceAll('\\', '/').endsWith('/reddit-proxy'),
    )!;
    workerWatcher.callback(path.join(repoRoot, 'reddit-proxy/index.d.ts'));

    const deadline = Date.now() + 5_000;
    while (results.length < 2) {
      if (Date.now() > deadline) {
        throw new Error('Timed out waiting for watchDeclarations rebuild');
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    expect(results).toEqual([true, true]);

    signalBus.emit('SIGINT', 'SIGINT');
    const exitCode = await watchPromise;
    expect(exitCode).toBe(0);
    expect(watchedCallbacks.every((entry) => entry.closed)).toBe(true);
  }, 30_000);
});

describe('check-watch orchestration', () => {
  it('configures svelte-kit sync, declaration checks, and concurrent watchers for declarations and all four tsconfig files', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.check).toMatch(
      /^svelte-kit sync && node scripts\/check-declarations\.ts && /,
    );
    expect(pkg.scripts?.['check:watch']).toBe('node scripts/check-watch.ts');

    const plan = createDefaultCheckWatchPlan({ color: false });
    expect(plan.syncCommand.args.at(-1)).toBe('sync');
    expect(plan.watchers.map((watcher) => watcher.label)).toEqual([
      'declarations',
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
