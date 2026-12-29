import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Plugin, PluginOption } from 'vite';
import { describe, expect, it } from 'vitest';
import { OFFLINE_CAPABLE_STATIC_PATHS } from '../src/lib/offline/data-envelope.ts';
import viteConfig, {
  collectBuildImmutableUrls,
  collectOfflinePrecacheAllowlist,
  MINIFY_OFFLINE_SCRIPT_PLUGIN_NAME,
  minifyBuiltOfflineScript,
  minifyOfflineScriptSource,
  normalizeSvelteKitPrecacheUrl,
  OFFLINE_SHELL_ROUTES,
  transformOfflinePrecacheManifest,
  type ViteManifestChunk,
} from '../vite.config.ts';

describe('PWA selective precache manifest transforms', () => {
  it('filters precache entries to the offline shell, /offline fallback, and header icons', () => {
    expect(OFFLINE_SHELL_ROUTES).toEqual([
      '/',
      '/saved',
      '/search',
      '/history',
      '/digest',
      '/recovery',
      '/feeds',
      '/feeds/[id]',
      '/articles/[id]',
      '/highlights',
      '/snoozed',
    ]);
    expect(normalizeSvelteKitPrecacheUrl('client/offline.html')).toBe(
      'offline',
    );
    expect(normalizeSvelteKitPrecacheUrl('client/offline.js')).toBe(
      'offline.js',
    );
    expect(normalizeSvelteKitPrecacheUrl('client/index.html')).toBe('/');
    expect(normalizeSvelteKitPrecacheUrl('prerendered/fallback.html')).toBe(
      null,
    );

    const sampleAppJs = `
export const server_loads = [0];

export const dictionary = {
  "/": [~3],
  "/articles/[id]": [~4],
  "/digest": [~5],
  "/feeds": [~6],
  "/feeds/[id]": [~7],
  "/highlights": [~16],
  "/history": [~11],
  "/login": [~9],
  "/onboarding": [~10],
  "/recovery": [15],
  "/saved": [~12],
  "/search": [~13],
  "/settings": [~14,[2]],
  "/snoozed": [~17]
};
`;

    const sampleManifest: Record<string, ViteManifestChunk> = {
      'node_modules/@sveltejs/kit/src/runtime/client/entry.js': {
        file: '_app/immutable/entry/start.abc.js',
        isEntry: true,
        imports: ['node_modules/@sveltejs/kit/src/runtime/client/payload.js'],
        dynamicImports: [
          'node_modules/@sveltejs/kit/src/runtime/client/client-entry.js',
        ],
      },
      'node_modules/@sveltejs/kit/src/runtime/client/payload.js': {
        file: '_app/immutable/entry/payload.abc.js',
        isEntry: true,
      },
      'node_modules/@sveltejs/kit/src/runtime/client/client-entry.js': {
        file: '_app/immutable/chunks/client-entry.abc.js',
        isDynamicEntry: true,
        imports: ['_shared.js'],
      },
      '.svelte-kit/generated/build/client-optimized/app.js': {
        file: '_app/immutable/entry/app.abc.js',
        isEntry: true,
        dynamicImports: [
          '.svelte-kit/generated/build/client-optimized/nodes/0.js',
          '.svelte-kit/generated/build/client-optimized/nodes/1.js',
          '.svelte-kit/generated/build/client-optimized/nodes/2.js',
          '.svelte-kit/generated/build/client-optimized/nodes/3.js',
          '.svelte-kit/generated/build/client-optimized/nodes/4.js',
          '.svelte-kit/generated/build/client-optimized/nodes/5.js',
          '.svelte-kit/generated/build/client-optimized/nodes/6.js',
          '.svelte-kit/generated/build/client-optimized/nodes/7.js',
          '.svelte-kit/generated/build/client-optimized/nodes/8.js',
          '.svelte-kit/generated/build/client-optimized/nodes/9.js',
          '.svelte-kit/generated/build/client-optimized/nodes/10.js',
          '.svelte-kit/generated/build/client-optimized/nodes/11.js',
          '.svelte-kit/generated/build/client-optimized/nodes/12.js',
          '.svelte-kit/generated/build/client-optimized/nodes/13.js',
          '.svelte-kit/generated/build/client-optimized/nodes/14.js',
          '.svelte-kit/generated/build/client-optimized/nodes/15.js',
          '.svelte-kit/generated/build/client-optimized/nodes/16.js',
          '.svelte-kit/generated/build/client-optimized/nodes/17.js',
          '.svelte-kit/generated/build/shared/error-template.js',
        ],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/0.js': {
        file: '_app/immutable/nodes/0.abc.js',
        isEntry: true,
        imports: ['_shared.js'],
        css: ['_app/immutable/assets/0.abc.css'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/1.js': {
        file: '_app/immutable/nodes/1.abc.js',
        isEntry: true,
        imports: ['_shared.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/2.js': {
        file: '_app/immutable/nodes/2.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/3.js': {
        file: '_app/immutable/nodes/3.abc.js',
        isEntry: true,
        imports: ['_stream.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/4.js': {
        file: '_app/immutable/nodes/4.abc.js',
        isEntry: true,
        css: ['_app/immutable/assets/4.abc.css'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/5.js': {
        file: '_app/immutable/nodes/5.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/6.js': {
        file: '_app/immutable/nodes/6.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/7.js': {
        file: '_app/immutable/nodes/7.abc.js',
        isEntry: true,
        imports: ['_stream.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/8.js': {
        file: '_app/immutable/nodes/8.abc.js',
        isEntry: true,
        imports: ['_stream.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/9.js': {
        file: '_app/immutable/nodes/9.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/10.js': {
        file: '_app/immutable/nodes/10.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/11.js': {
        file: '_app/immutable/nodes/11.abc.js',
        isEntry: true,
        imports: ['_stream.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/12.js': {
        file: '_app/immutable/nodes/12.abc.js',
        isEntry: true,
        imports: ['_stream.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/13.js': {
        file: '_app/immutable/nodes/13.abc.js',
        isEntry: true,
        imports: ['_search-only.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/14.js': {
        file: '_app/immutable/nodes/14.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/15.js': {
        file: '_app/immutable/nodes/15.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/16.js': {
        file: '_app/immutable/nodes/16.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/client-optimized/nodes/17.js': {
        file: '_app/immutable/nodes/17.abc.js',
        isEntry: true,
      },
      '.svelte-kit/generated/build/shared/error-template.js': {
        file: '_app/immutable/chunks/error-template.abc.js',
        isDynamicEntry: true,
      },
      '_shared.js': {
        file: '_app/immutable/chunks/shared.abc.js',
      },
      '_stream.js': {
        file: '_app/immutable/chunks/stream.abc.js',
        css: ['_app/immutable/assets/StreamHeader.abc.css'],
      },
      '_search-only.js': {
        file: '_app/immutable/chunks/search-only.abc.js',
      },
    };

    const allowlist = collectOfflinePrecacheAllowlist(
      sampleAppJs,
      sampleManifest,
    );
    const transformed = transformOfflinePrecacheManifest(
      [
        { url: 'client/_app/immutable/entry/start.abc.js', revision: null },
        { url: 'client/_app/immutable/entry/payload.abc.js', revision: null },
        {
          url: 'client/_app/immutable/chunks/client-entry.abc.js',
          revision: null,
        },
        { url: 'client/_app/immutable/entry/app.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/0.abc.js', revision: null },
        { url: 'client/_app/immutable/assets/0.abc.css', revision: null },
        { url: 'client/_app/immutable/nodes/1.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/2.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/3.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/4.abc.js', revision: null },
        { url: 'client/_app/immutable/assets/4.abc.css', revision: null },
        { url: 'client/_app/immutable/nodes/5.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/6.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/7.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/8.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/9.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/10.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/11.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/12.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/13.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/14.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/15.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/16.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/17.abc.js', revision: null },
        { url: 'client/_app/immutable/chunks/shared.abc.js', revision: null },
        { url: 'client/_app/immutable/chunks/stream.abc.js', revision: null },
        {
          url: 'client/_app/immutable/assets/StreamHeader.abc.css',
          revision: null,
        },
        {
          url: 'client/_app/immutable/chunks/search-only.abc.js',
          revision: null,
        },
        {
          url: 'client/_app/immutable/chunks/error-template.abc.js',
          revision: null,
        },
        { url: 'client/offline.html', revision: 'rev-offline' },
        { url: 'client/offline.js', revision: 'rev-offline-js' },
        { url: 'client/brand-mark.svg', revision: 'rev-svg' },
        { url: 'client/favicon-32x32.png', revision: 'rev-32' },
        { url: 'client/favicon-16x16.png', revision: 'rev-16' },
        { url: 'client/favicon.ico', revision: 'rev-ico' },
        { url: 'client/apple-touch-icon.png', revision: 'rev-apple' },
        { url: 'client/android-chrome-192x192.png', revision: 'rev-192' },
        { url: 'client/android-chrome-512x512.png', revision: 'rev-512' },
        { url: 'client/manifest.webmanifest', revision: 'rev-manifest' },
        { url: 'client/registerSW.js', revision: 'rev-reg' },
      ],
      allowlist,
    );

    expect(transformed.map((entry) => entry.url)).toEqual([
      '_app/immutable/entry/start.abc.js',
      '_app/immutable/entry/payload.abc.js',
      '_app/immutable/chunks/client-entry.abc.js',
      '_app/immutable/entry/app.abc.js',
      '_app/immutable/nodes/0.abc.js',
      '_app/immutable/assets/0.abc.css',
      '_app/immutable/nodes/1.abc.js',
      '_app/immutable/nodes/3.abc.js',
      '_app/immutable/nodes/4.abc.js',
      '_app/immutable/assets/4.abc.css',
      '_app/immutable/nodes/5.abc.js',
      '_app/immutable/nodes/6.abc.js',
      '_app/immutable/nodes/7.abc.js',
      '_app/immutable/nodes/11.abc.js',
      '_app/immutable/nodes/12.abc.js',
      '_app/immutable/nodes/13.abc.js',
      '_app/immutable/nodes/15.abc.js',
      '_app/immutable/nodes/16.abc.js',
      '_app/immutable/nodes/17.abc.js',
      '_app/immutable/chunks/shared.abc.js',
      '_app/immutable/chunks/stream.abc.js',
      '_app/immutable/assets/StreamHeader.abc.css',
      '_app/immutable/chunks/search-only.abc.js',
      'offline',
      'offline.js',
      'brand-mark.svg',
      'favicon-32x32.png',
      'favicon-16x16.png',
      'favicon.ico',
    ]);
  });

  it('precaches every static route declared in OFFLINE_CAPABLE_STATIC_PATHS', () => {
    const precachedRoutes = new Set<string>(OFFLINE_SHELL_ROUTES);
    for (const staticPath of OFFLINE_CAPABLE_STATIC_PATHS) {
      expect(precachedRoutes.has(staticPath)).toBe(true);
    }
  });

  it('collects sorted current-build immutable URLs across JS, CSS, and static assets', () => {
    const buildBManifest: Record<string, ViteManifestChunk> = {
      entryStart: {
        file: '_app/immutable/entry/start.buildB.js',
        css: ['_app/immutable/assets/0.buildB.css'],
      },
      nodeSearch: {
        file: '_app/immutable/nodes/13.buildB.js',
        assets: ['_app/immutable/assets/search.buildB.woff2', 'brand-mark.svg'],
      },
    };

    expect(collectBuildImmutableUrls(buildBManifest, '/')).toEqual([
      '/_app/immutable/assets/0.buildB.css',
      '/_app/immutable/assets/search.buildB.woff2',
      '/_app/immutable/entry/start.buildB.js',
      '/_app/immutable/nodes/13.buildB.js',
    ]);
  });
});

function flattenPlugins(options: PluginOption[] | undefined): Plugin[] {
  const plugins: Plugin[] = [];
  const visit = (option: PluginOption): void => {
    if (!option) return;
    if (Array.isArray(option)) {
      for (const nested of option) visit(nested);
      return;
    }
    if (typeof option === 'object' && 'name' in option) {
      plugins.push(option);
    }
  };
  for (const option of options ?? []) visit(option);
  return plugins;
}

describe('offline.js production minification plugin', () => {
  it('registers a build-only client plugin in vite.config.ts that minifies static/offline.js below size budgets without JSDoc or sourcemaps', async () => {
    const plugins = flattenPlugins(viteConfig.plugins);
    const minifyPlugin = plugins.find(
      (plugin) => plugin.name === MINIFY_OFFLINE_SCRIPT_PLUGIN_NAME,
    );

    expect(minifyPlugin).toBeDefined();
    expect(minifyPlugin?.apply).toBe('build');
    expect(typeof minifyPlugin?.applyToEnvironment).toBe('function');
    expect(
      minifyPlugin?.applyToEnvironment?.({
        name: 'client',
        config: { consumer: 'client' },
      } as Parameters<NonNullable<Plugin['applyToEnvironment']>>[0]),
    ).toBe(true);
    expect(
      minifyPlugin?.applyToEnvironment?.({
        name: 'ssr',
        config: { consumer: 'server' },
      } as Parameters<NonNullable<Plugin['applyToEnvironment']>>[0]),
    ).toBe(false);

    const tempDir = mkdtempSync(
      path.join(os.tmpdir(), 'fmm-offline-minify-test-'),
    );
    try {
      const sourcePath = path.resolve(process.cwd(), 'static/offline.js');
      const targetPath = path.join(tempDir, 'offline.js');
      copyFileSync(sourcePath, targetPath);

      const rawSource = readFileSync(sourcePath, 'utf8');
      const rawBytes = Buffer.byteLength(rawSource, 'utf8');
      expect(rawSource).toContain('/** @typedef');

      const writeBundleHook = minifyPlugin?.writeBundle;
      const writeBundleFn =
        typeof writeBundleHook === 'function'
          ? writeBundleHook
          : writeBundleHook?.handler;
      expect(typeof writeBundleFn).toBe('function');

      await writeBundleFn?.call(
        {
          environment: {
            name: 'client',
            config: {
              consumer: 'client',
              root: tempDir,
              build: { outDir: tempDir },
            },
          },
        } as never,
        { dir: tempDir } as never,
        {} as never,
      );

      const minified = readFileSync(targetPath, 'utf8');
      const minifiedBytes = Buffer.byteLength(minified, 'utf8');
      const gzippedBytes = gzipSync(Buffer.from(minified, 'utf8')).byteLength;

      expect(minifiedBytes).toBeGreaterThan(0);
      expect(minifiedBytes).toBeLessThan(120 * 1024);
      expect(minifiedBytes).toBeLessThan(rawBytes * 0.5);
      expect(gzippedBytes).toBeLessThan(40 * 1024);

      expect(minified).not.toContain('/**');
      expect(minified).not.toContain('@typedef');
      expect(minified).not.toContain('@param');
      expect(minified).not.toContain('sourceMappingURL');
      expect(minified).not.toMatch(/^\s*import\s+/m);
      expect(minified).not.toMatch(/^\s*export\s+/m);
      expect(readdirSync(tempDir)).toEqual(['offline.js']);

      expect(() => new Function(minified)).not.toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fails the build when offline.js is missing, invalid JavaScript, or produces empty output', () => {
    const tempDir = mkdtempSync(
      path.join(os.tmpdir(), 'fmm-offline-minify-err-'),
    );
    try {
      expect(() => minifyBuiltOfflineScript(tempDir)).toThrow(
        /Expected built offline script/,
      );

      writeFileSync(
        path.join(tempDir, 'offline.js'),
        'function broken( { return 1; }',
        'utf8',
      );
      expect(() => minifyBuiltOfflineScript(tempDir)).toThrow(
        /Failed to minify offline\.js/,
      );

      expect(() =>
        minifyOfflineScriptSource('/* only a comment */\n', 'offline.js'),
      ).toThrow(/Minified output for offline\.js is empty/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
