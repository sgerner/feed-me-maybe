import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectOfflinePrecacheAllowlist,
  normalizeSvelteKitPrecacheUrl,
  transformOfflinePrecacheManifest,
  type ViteManifestChunk,
} from '../../../vite.config.ts';

const root = process.cwd();

describe('offline PWA contract', () => {
  it('publishes safe icons and authenticated entry-point shortcuts', () => {
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'static/manifest.json'), 'utf8'),
    ) as {
      shortcuts?: Array<{ url?: string }>;
      icons?: Array<{ purpose?: string; src?: string }>;
    };

    expect(manifest.shortcuts?.map((shortcut) => shortcut.url)).toEqual([
      '/',
      '/search',
      '/digest',
      '/saved',
    ]);
    expect(manifest.icons?.map((icon) => icon.purpose)).toEqual([
      'any',
      'maskable',
      'any',
      'maskable',
    ]);
    expect(
      manifest.icons
        ?.filter((icon) => icon.purpose === 'maskable')
        .map((icon) => icon.src),
    ).toEqual([
      '/android-chrome-maskable-192x192.png',
      '/android-chrome-maskable-512x512.png',
    ]);

    const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain("purpose: 'maskable'");
    expect(viteConfig).not.toContain("purpose: 'any maskable'");
  });

  it('keeps the custom worker authenticated-navigation safe', () => {
    const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
    const serviceWorker = readFileSync(resolve(root, 'src/sw.ts'), 'utf8');
    const layoutSvelte = readFileSync(
      resolve(root, 'src/routes/+layout.svelte'),
      'utf8',
    );

    expect(viteConfig).toContain("strategies: 'buildSW'");
    expect(viteConfig).toContain("swSrc: 'src/sw.ts'");
    expect(viteConfig).toContain("filename: 'service-worker.js'");
    expect(viteConfig).toContain("base: '/'");
    expect(viteConfig).toContain("scope: '/'");
    expect(viteConfig).toContain('injectRegister: null');
    expect(viteConfig).toContain('manifestTransforms:');
    expect(serviceWorker).toContain('precacheAndRoute(self.__WB_MANIFEST)');
    expect(serviceWorker).toContain(
      "url.pathname.startsWith('/_app/immutable/')",
    );
    expect(serviceWorker).toContain('!getCacheKeyForURL(url.href)');
    expect(serviceWorker).toContain(
      "cacheName: 'feed-me-maybe-immutable-chunks-v1'",
    );
    expect(serviceWorker).toContain("request.destination === 'image'");
    expect(serviceWorker).toContain('FEED_ME_MAYBE_CLEAR_PRIVATE_DATA');
    expect(serviceWorker).toContain("'sync'");
    expect(serviceWorker).toContain("request.mode === 'navigate'");
    expect(serviceWorker).toContain("matchPrecache('/offline')");
    expect(serviceWorker).toContain('return await fetch(request)');
    expect(serviceWorker).toContain(
      "const PRIVATE_CACHE_NAMES = ['feed-me-maybe-article-images-v1'];",
    );
    expect(serviceWorker).toContain('PRIVATE_CACHE_NAMES.includes(name)');
    expect(serviceWorker).not.toContain('startsWith(PRIVATE_CACHE_PREFIX)');
    expect(serviceWorker).toContain(
      "routePath !== '/' && routePath !== '/inbox' && routePath !== '/saved'",
    );

    expect(layoutSvelte).toContain(
      "if (typeof window === 'undefined' || !sessionId) return;",
    );
    expect(layoutSvelte).toContain(".register('/service-worker.js'");
    expect(layoutSvelte).toContain("scope: '/'");
  });

  it('filters precache entries to the offline shell, /offline fallback, and header icons', () => {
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
  "/inbox": [~8],
  "/login": [~9],
  "/saved": [~12],
  "/search": [13],
  "/settings": [~14,[2]]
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
          '.svelte-kit/generated/build/client-optimized/nodes/8.js',
          '.svelte-kit/generated/build/client-optimized/nodes/9.js',
          '.svelte-kit/generated/build/client-optimized/nodes/12.js',
          '.svelte-kit/generated/build/client-optimized/nodes/13.js',
          '.svelte-kit/generated/build/client-optimized/nodes/14.js',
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
      '.svelte-kit/generated/build/client-optimized/nodes/8.js': {
        file: '_app/immutable/nodes/8.abc.js',
        isEntry: true,
        imports: ['_stream.js'],
      },
      '.svelte-kit/generated/build/client-optimized/nodes/9.js': {
        file: '_app/immutable/nodes/9.abc.js',
        isEntry: true,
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
        { url: 'client/_app/immutable/nodes/3.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/8.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/12.abc.js', revision: null },
        { url: 'client/_app/immutable/chunks/shared.abc.js', revision: null },
        { url: 'client/_app/immutable/chunks/stream.abc.js', revision: null },
        {
          url: 'client/_app/immutable/assets/StreamHeader.abc.css',
          revision: null,
        },
        { url: 'client/_app/immutable/nodes/4.abc.js', revision: null },
        { url: 'client/_app/immutable/assets/4.abc.css', revision: null },
        { url: 'client/_app/immutable/nodes/9.abc.js', revision: null },
        { url: 'client/_app/immutable/nodes/13.abc.js', revision: null },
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
      '_app/immutable/nodes/8.abc.js',
      '_app/immutable/nodes/12.abc.js',
      '_app/immutable/chunks/shared.abc.js',
      '_app/immutable/chunks/stream.abc.js',
      '_app/immutable/assets/StreamHeader.abc.css',
      'offline',
      'offline.js',
      'brand-mark.svg',
      'favicon-32x32.png',
      'favicon-16x16.png',
      'favicon.ico',
    ]);
  });

  it('isolates browser sync listeners from worker-imported offline modules', () => {
    const outbox = readFileSync(
      resolve(root, 'src/lib/offline/outbox.ts'),
      'utf8',
    );
    const sync = readFileSync(resolve(root, 'src/lib/offline/sync.ts'), 'utf8');
    const index = readFileSync(
      resolve(root, 'src/lib/offline/index.ts'),
      'utf8',
    );

    expect(outbox).not.toMatch(/\b(window|document)\b/);
    expect(outbox).not.toContain('installOfflineSync');
    expect(sync).toContain('export function installOfflineSync');
    expect(index).toContain("export { installOfflineSync } from './sync'");
  });

  it('uses a static fallback that reads only the active account from IndexedDB', () => {
    const offlinePage = readFileSync(
      resolve(root, 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(root, 'static/offline.js'),
      'utf8',
    );
    const hooksServer = readFileSync(
      resolve(root, 'src/hooks.server.ts'),
      'utf8',
    );
    const tsconfig = JSON.parse(
      readFileSync(resolve(root, 'tsconfig.json'), 'utf8'),
    ) as { include?: string[] };
    const appHtml = readFileSync(resolve(root, 'src/app.html'), 'utf8');

    expect(existsSync(resolve(root, 'static/favicon.png'))).toBe(false);
    expect(appHtml).not.toContain('registerSW.js');
    expect(appHtml).not.toContain('favicon.png');
    expect(appHtml).toContain('%sveltekit.assets%/brand-mark.svg');
    expect(appHtml).toContain('%sveltekit.assets%/favicon-32x32.png');
    expect(appHtml).toContain('%sveltekit.assets%/favicon-16x16.png');
    expect(appHtml).toContain('%sveltekit.assets%/favicon.ico');
    expect(appHtml).toContain('/apple-touch-icon.png');
    expect(appHtml).toContain('/manifest.json');
    expect(offlinePage).toContain('<script src="/offline.js"></script>');
    expect(offlinePage).not.toContain('openDatabase');
    expect(offlinePage).toContain('<a href="/">All</a>');
    expect(offlinePage).toContain('<a href="/inbox">Unread</a>');
    expect(offlinePage).toContain('<a href="/search">Search</a>');
    expect(offlinePage).toContain('<a href="/saved">Saved</a>');
    expect(offlinePage).toContain('<a href="/digest">Briefing</a>');

    expect(hooksServer).toContain("pathname === '/offline.js'");
    expect(tsconfig.include).toContain('static/**/*.js');

    expect(offlineScript).toContain("'feed-me-maybe-offline'");
    expect(offlineScript).toContain("get('active-scope')");
    expect(offlineScript).toContain('item.scope === scope');
    expect(offlineScript).toContain('heading.textContent = article.title');
    expect(offlineScript).toContain('queueOfflineAction');
  });

  it('renders the cached AI briefing in static/offline.html even after 8 fallback or empty responses', async () => {
    const { parseHTML } = await import('linkedom');
    const offlineHtml = readFileSync(
      resolve(root, 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(root, 'static/offline.js'),
      'utf8',
    );
    expect(offlineHtml).toContain('<script src="/offline.js"></script>');

    const {
      document,
      Element,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Node,
      DOMParser,
    } = parseHTML(offlineHtml);
    const heading = document.getElementById('heading')!;
    const results = document.getElementById('results')!;

    // Simulate IndexedDB records produced by cacheDigest: 1 earlier AI briefing + 7 newer fallback records
    const digests = [
      ...Array.from({ length: 7 }, (_, i) => ({
        key: `admin\u0000fb-${i + 1}`,
        scope: 'admin',
        cacheVersion: 'v1',
        updatedAt: 999 - i,
        payload: {
          headline: `Fallback ${i + 1}`,
          summary: 'Heuristic fallback',
          aiGenerated: false,
          synthesisStatus: 'fallback',
          topStories: [
            {
              article: {
                id: `fb-art-${i + 1}`,
                title: `Fallback Story ${i + 1}`,
              },
            },
          ],
        },
      })),
      {
        key: 'admin\u0000ai-1',
        scope: 'admin',
        cacheVersion: 'v1',
        updatedAt: 1000,
        payload: {
          headline: 'Protected AI Briefing',
          summary: 'Calm AI summary kept offline.',
          aiGenerated: true,
          synthesisStatus: 'ai',
          briefing: {
            headline: 'Protected AI Briefing',
            summary: 'Calm AI summary kept offline.',
          },
          topStories: [{ article: { id: 'ai-art-1', title: 'AI Lead Story' } }],
        },
      },
    ];

    const fakeIndexedDB = {
      open: () => {
        const req: Record<string, unknown> = {
          result: {
            objectStoreNames: { contains: () => true },
            transaction: () => {
              const tx: Record<string, unknown> = {
                objectStore: (name: string) => ({
                  get: () => ({ result: { value: 'admin' } }),
                  getAll: () => ({
                    result: name === 'digests' ? digests : [],
                  }),
                }),
              };
              queueMicrotask(() => {
                if (typeof tx.oncomplete === 'function') tx.oncomplete();
              });
              return tx;
            },
          },
        };
        queueMicrotask(() => {
          if (typeof req.onsuccess === 'function') req.onsuccess();
        });
        return req;
      },
    };

    const runScript = new Function(
      'window',
      'document',
      'location',
      'navigator',
      'indexedDB',
      'Element',
      'HTMLElement',
      'HTMLAnchorElement',
      'HTMLInputElement',
      'Node',
      'DOMParser',
      'URL',
      'URLSearchParams',
      offlineScript,
    );
    const fakeLocation = {
      pathname: '/digest',
      search: '',
      origin: 'http://localhost:4173',
      reload: () => undefined,
    };
    const SafeURL = class extends URL {
      constructor(input: string | URL, base?: string | URL) {
        super(input, base ?? 'http://localhost:4173');
      }
    };
    const fakeWindow = {
      location: fakeLocation,
      addEventListener: () => undefined,
    };
    runScript(
      fakeWindow,
      document,
      fakeLocation,
      { onLine: false },
      fakeIndexedDB,
      Element,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Node,
      DOMParser,
      SafeURL,
      URLSearchParams,
    );

    await new Promise((r) => setTimeout(r, 25));

    expect(heading.textContent).toBe('Protected AI Briefing');
    expect(results.textContent).toContain('Calm AI summary kept offline.');
    expect(results.textContent).toContain('AI Lead Story');
    expect(results.textContent).not.toContain('Fallback Story');
  });
});
