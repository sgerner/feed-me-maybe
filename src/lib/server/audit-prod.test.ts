import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildProductionAuditSet,
  loadBundledPackagesManifest,
  parseBundledPackagesManifest,
  type PackageJsonManifest,
  type PackageLockManifest,
} from '../../../scripts/audit-prod.ts';
import {
  BUNDLED_PACKAGES_MANIFEST_REL_PATH,
  resolveLockfilePackagePath,
  type BundledPackagesManifest,
} from '../../../scripts/bundled-packages.ts';

const repoRoot = path.resolve(import.meta.dirname, '../../..');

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
