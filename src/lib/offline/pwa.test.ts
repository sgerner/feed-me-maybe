import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectBuildImmutableUrls,
  collectOfflinePrecacheAllowlist,
  normalizeSvelteKitPrecacheUrl,
  transformOfflinePrecacheManifest,
  type ViteManifestChunk,
} from '../../../vite.config.ts';
import {
  collectCurrentDocumentImmutablePaths,
  isServiceWorkerRegistrationAllowed,
  registerAuthenticatedServiceWorker,
} from '../client/pwa.ts';
import {
  IMMUTABLE_CHUNKS_CACHE_NAME,
  pruneImmutableChunkCache,
  shouldSkipWaitingForUpgradedClients,
} from './store.ts';

const root = process.cwd();

describe('offline PWA contract', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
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
    const clientPwa = readFileSync(
      resolve(root, 'src/lib/client/pwa.ts'),
      'utf8',
    );
    const layoutSvelte = readFileSync(
      resolve(root, 'src/routes/+layout.svelte'),
      'utf8',
    );
    const appHtml = readFileSync(resolve(root, 'src/app.html'), 'utf8');

    expect(viteConfig).toContain("strategies: 'buildSW'");
    expect(viteConfig).toContain("swSrc: 'src/sw.ts'");
    expect(viteConfig).toContain("filename: 'service-worker.js'");
    expect(viteConfig).toContain("base: '/'");
    expect(viteConfig).toContain("scope: '/'");
    expect(viteConfig).toContain('injectRegister: null');
    expect(viteConfig).toContain('manifestTransforms:');
    expect(viteConfig).toContain('self.__FMM_BUILD_IMMUTABLE_URLS__');
    expect(appHtml).not.toContain('registerSW.js');
    expect(serviceWorker).toContain('precacheAndRoute(self.__WB_MANIFEST)');
    expect(serviceWorker).toContain(
      "url.pathname.startsWith('/_app/immutable/')",
    );
    expect(serviceWorker).toContain('!getCacheKeyForURL(url.href)');
    expect(serviceWorker).toContain(
      "cacheName: 'feed-me-maybe-immutable-chunks-v1'",
    );
    expect(serviceWorker).toContain('pruneImmutableChunkCache');
    expect(serviceWorker).toContain('shouldSkipWaitingForUpgradedClients');
    expect(serviceWorker).toContain('FEED_ME_MAYBE_ACTIVATE_IF_CLIENTS_MATCH');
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

    expect(layoutSvelte).toContain('registerAuthenticatedServiceWorker({');
    expect(layoutSvelte).toContain(
      "if (typeof window === 'undefined' || !sessionId) return;",
    );
    expect(clientPwa).toContain(".register('/service-worker.js'");
    expect(clientPwa).toContain("scope: '/'");
    expect(clientPwa).toContain("updateViaCache: 'none'");
    expect(clientPwa).toContain('requestIdleCallback');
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

  it('retains user-content-* IDs, rewrites same-article #fragment links, and scrolls .article-body locally in offline.html + offline.js', async () => {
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
      window,
      document,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Element,
      Node,
    } = parseHTML(offlineHtml);
    const scrolledTargets: string[] = [];
    (
      HTMLElement.prototype as unknown as Record<string, unknown>
    ).scrollIntoView = function (this: HTMLElement) {
      scrolledTargets.push(this.id);
    };
    (HTMLElement.prototype as unknown as Record<string, unknown>).focus =
      vi.fn();

    const articleRecord = {
      id: 'art-offline-1',
      scope: 'admin',
      cacheVersion: 'v1',
      url: 'https://publisher.example.com/essays/deep-dive',
      title: 'Offline Footnotes',
      read: true,
      saved: false,
      hidden: false,
      thumbs_down: false,
      content: [
        '<h2 id="heading">Clobber Attempt</h2>',
        '<h2>Benchmarks</h2>',
        '<p>Claim <sup id="fnref1"><a id="cite-1" href="/essays/deep-dive#fn1">[1]</a></sup> and <a id="cite-2" href="http://www.publisher.example.com/essays/deep-dive/?utm_source=rss#fn2">[2]</a> and <a id="ext-link" href="https://other.example.org/ref#fn1">ext</a> and <a id="encoded-slash-link" href="https://publisher.example.com/essays%2Fdeep-dive#fn1">encoded slash</a>.</p>',
        '<details><summary>Notes</summary><ol><li id="fn1">Note 1 <a id="back-1" href="#fnref1">↩</a></li><li id="fn2">Note 2</li></ol></details>',
      ].join(''),
    };

    const fakeIndexedDb = {
      open: () => {
        const req: Record<string, unknown> = {
          result: {
            objectStoreNames: {
              contains: (name: string) =>
                name === 'meta' || name === 'articles' || name === 'digests',
            },
            transaction: () => {
              const tx: Record<string, unknown> = {
                objectStore: (storeName: string) => {
                  if (storeName === 'meta') {
                    return {
                      get: () => ({ result: { value: 'admin' } }),
                    };
                  }
                  if (storeName === 'articles') {
                    return {
                      getAll: () => ({ result: [articleRecord] }),
                    };
                  }
                  return {
                    getAll: () => ({ result: [] }),
                  };
                },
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

    class DomParserShim {
      parseFromString(markup: string) {
        return parseHTML(`<!doctype html><html><body>${markup}</body></html>`)
          .document;
      }
    }

    const fakeLocation = {
      origin: 'http://localhost:4173',
      pathname: '/articles/art-offline-1',
      search: '',
      hash: '#benchmarks',
      reload: vi.fn(),
    };

    const fakeNavigator = { onLine: false };
    const fakeCss = {
      escape: (val: string) => val.replace(/[^a-zA-Z0-9_-]/g, '\\$&'),
    };
    const windowGlobal = new Proxy(
      window as unknown as Record<string, unknown>,
      {
        get(target, prop) {
          if (prop === 'location') return fakeLocation;
          if (prop === 'navigator') return fakeNavigator;
          if (prop === 'indexedDB') return fakeIndexedDb;
          if (prop === 'DOMParser') return DomParserShim;
          if (prop === 'CSS') return fakeCss;
          if (prop === 'matchMedia') return () => ({ matches: true });
          const val = target[prop as string];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      },
    );

    vm.runInNewContext(offlineScript, {
      window: windowGlobal,
      document,
      location: fakeLocation,
      navigator: fakeNavigator,
      indexedDB: fakeIndexedDb,
      DOMParser: DomParserShim,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Element,
      Node,
      CSS: fakeCss,
      URL,
      URLSearchParams,
      Promise,
      Set,
      Math,
      Number,
      String,
      Boolean,
      Date,
    });

    await new Promise((r) => setTimeout(r, 20));

    const body = document.querySelector('.article-body')!;
    expect(body).toBeTruthy();
    expect(document.getElementById('heading')?.textContent).toBe(
      'Offline Footnotes',
    );
    expect(body.querySelector('#user-content-heading')?.textContent).toBe(
      'Clobber Attempt',
    );
    expect(body.querySelector('#user-content-benchmarks')?.textContent).toBe(
      'Benchmarks',
    );
    expect(body.querySelector('#user-content-fnref1')?.tagName).toBe('SUP');
    expect(body.querySelector('#user-content-fn1')?.tagName).toBe('LI');

    const cite1 = body.querySelector('#user-content-cite-1')!;
    const cite2 = body.querySelector('#user-content-cite-2')!;
    const extLink = body.querySelector('#user-content-ext-link')!;
    const encodedSlashLink = body.querySelector(
      '#user-content-encoded-slash-link',
    )!;
    expect(cite1.getAttribute('href')).toBe('#user-content-fn1');
    expect(cite1.getAttribute('target')).toBeNull();
    expect(cite2.getAttribute('href')).toBe('#user-content-fn2');
    expect(cite2.getAttribute('target')).toBeNull();
    expect(extLink.getAttribute('href')).toBe(
      'https://other.example.org/ref#fn1',
    );
    expect(extLink.getAttribute('target')).toBe('_blank');
    expect(encodedSlashLink.getAttribute('href')).toBe(
      'https://publisher.example.com/essays%2Fdeep-dive#fn1',
    );
    expect(encodedSlashLink.getAttribute('target')).toBe('_blank');

    // Initial #benchmarks hash scrolled on render
    expect(scrolledTargets).toContain('user-content-benchmarks');

    // Clicking #user-content-fn1 opens <details>, prevents navigation, and scrolls locally
    const clickEvent = new window.Event('click', {
      bubbles: true,
      cancelable: true,
    }) as Event & { button: number };
    Object.defineProperty(clickEvent, 'button', { value: 0 });
    cite1.dispatchEvent(clickEvent);

    expect(clickEvent.defaultPrevented).toBe(true);
    expect(body.querySelector('details')?.hasAttribute('open')).toBe(true);
    expect(scrolledTargets.at(-1)).toBe('user-content-fn1');
  });

  describe('offline hidden controls and focus management', () => {
    interface TestOfflineEnvOptions {
      pathname?: string;
      search?: string;
      hash?: string;
      origin?: string;
      onLine?: boolean;
      scope?: string | null;
      articles?: Array<Record<string, unknown>>;
    }

    async function bootOfflinePage(options: TestOfflineEnvOptions = {}) {
      const { parseHTML } = await import('linkedom');
      const offlineHtml = readFileSync(
        resolve(root, 'static/offline.html'),
        'utf8',
      );
      const offlineScript = readFileSync(
        resolve(root, 'static/offline.js'),
        'utf8',
      );
      const parsed = parseHTML(offlineHtml);
      const {
        document,
        Event: LinkedomEvent,
        Element,
        HTMLElement,
        HTMLAnchorElement,
        HTMLInputElement,
        Node,
      } = parsed;

      class DomParserShim {
        parseFromString(markup: string) {
          return parseHTML(`<!doctype html><html><body>${markup}</body></html>`)
            .document;
        }
      }

      let focusedElement: Element | null = null;
      let lastFocusOptions: FocusOptions | undefined;
      const setFocusedElement = (
        element: Element | null,
        focusOptions?: FocusOptions,
      ) => {
        focusedElement = element;
        if (element) {
          lastFocusOptions = focusOptions;
        }
      };
      const htmlProto = (
        HTMLElement as unknown as {
          prototype: {
            focus?: (focusOptions?: FocusOptions) => void;
            blur?: () => void;
          };
        }
      ).prototype;
      const scrolledIds: string[] = [];
      (htmlProto as Record<string, unknown>).scrollIntoView = function (
        this: HTMLElement,
      ) {
        scrolledIds.push(this.id);
      };
      htmlProto.focus = function (this: Element, focusOptions?: FocusOptions) {
        if (!document.contains(this)) return;
        if ((this as HTMLElement).hidden) return;
        if ((this as HTMLButtonElement).disabled) return;
        setFocusedElement(this, focusOptions);
      };
      htmlProto.blur = function (this: Element) {
        if (focusedElement === this) {
          setFocusedElement(null);
        }
      };
      Object.defineProperty(document, 'activeElement', {
        configurable: true,
        get() {
          if (
            focusedElement &&
            document.contains(focusedElement) &&
            !(focusedElement as HTMLElement).hidden
          ) {
            return focusedElement;
          }
          return document.body;
        },
      });

      const metaStore = new Map<string, Record<string, unknown>>();
      if (options.scope !== null) {
        metaStore.set('active-scope', {
          key: 'active-scope',
          value: options.scope ?? 'admin',
        });
      }
      const articleStore = new Map<string, Record<string, unknown>>();
      for (const raw of options.articles ?? []) {
        const scope = String(raw.scope ?? options.scope ?? 'admin');
        const id = String(raw.id);
        const record = {
          key: `${scope}\u0000${id}`,
          scope,
          cacheVersion: 'v1',
          cachedAt: 1000,
          updatedAt: 1000,
          url: `https://example.com/${encodeURIComponent(id)}`,
          title: `Title ${id}`,
          summary: `Summary for ${id}`,
          content: `<p>Content for ${id} <a href="https://example.com/ref">Reference</a></p>`,
          read: false,
          saved: false,
          hidden: false,
          thumbs_down: false,
          ...raw,
        };
        articleStore.set(record.key, record);
      }
      const digestStore = new Map<string, Record<string, unknown>>();
      const outboxStore = new Map<string, Record<string, unknown>>();

      const stores: Record<string, Map<string, Record<string, unknown>>> = {
        meta: metaStore,
        articles: articleStore,
        digests: digestStore,
        outbox: outboxStore,
      };
      const keyPaths: Record<string, string> = {
        meta: 'key',
        articles: 'key',
        digests: 'key',
        outbox: 'id',
      };

      function makeIdbRequest<T>(
        computeResult: () => T,
        trackPending: () => () => void,
      ) {
        const done = trackPending();
        let onsuccessHandler: (() => void) | undefined;
        const result = computeResult();
        const req = {
          result,
          get onsuccess() {
            return onsuccessHandler;
          },
          set onsuccess(fn: (() => void) | undefined) {
            onsuccessHandler = fn;
            if (typeof fn === 'function') {
              queueMicrotask(() => {
                fn();
                done();
              });
            } else {
              done();
            }
          },
        };
        queueMicrotask(() => {
          if (!onsuccessHandler) {
            done();
          }
        });
        return req;
      }

      const fakeIndexedDB = {
        open: () => {
          const req: Record<string, unknown> = {
            result: {
              objectStoreNames: { contains: () => true },
              transaction: () => {
                let pending = 0;
                let finished = false;
                const tx: Record<string, unknown> = {};
                const maybeComplete = () => {
                  if (finished || pending > 0) return;
                  finished = true;
                  queueMicrotask(() => {
                    if (typeof tx.oncomplete === 'function') {
                      tx.oncomplete();
                    }
                  });
                };
                const trackPending = () => {
                  pending += 1;
                  let released = false;
                  return () => {
                    if (released) return;
                    released = true;
                    pending -= 1;
                    maybeComplete();
                  };
                };
                tx.objectStore = (name: string) => {
                  const store = stores[name];
                  const keyPath = keyPaths[name];
                  return {
                    get: (key: string) =>
                      makeIdbRequest(() => store.get(key), trackPending),
                    getAll: () =>
                      makeIdbRequest(
                        () => Array.from(store.values()),
                        trackPending,
                      ),
                    put: (value: Record<string, unknown>) => {
                      store.set(String(value[keyPath]), value);
                      return makeIdbRequest(() => value[keyPath], trackPending);
                    },
                    delete: (key: string) => {
                      store.delete(key);
                      return makeIdbRequest(() => undefined, trackPending);
                    },
                  };
                };
                queueMicrotask(maybeComplete);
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

      const listeners = new Map<string, Array<() => void>>();
      const fakeNavigator = { onLine: options.onLine ?? false };
      const baseOrigin = options.origin ?? 'http://localhost:4173';
      const fakeLocation = {
        pathname: options.pathname ?? '/',
        search: options.search ?? '',
        hash: options.hash ?? '',
        origin: baseOrigin,
        reload: () => undefined,
      };
      const SafeURL = class extends URL {
        constructor(input: string | URL, base?: string | URL) {
          super(input, base ?? baseOrigin);
        }
      };
      const fakeWindow = {
        location: fakeLocation,
        addEventListener: (type: string, cb: () => void) => {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) {
            cb();
          }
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

      runScript(
        fakeWindow,
        document,
        fakeLocation,
        fakeNavigator,
        fakeIndexedDB,
        Element,
        HTMLElement,
        HTMLAnchorElement,
        HTMLInputElement,
        Node,
        DomParserShim,
        SafeURL,
        URLSearchParams,
      );

      const flush = () => new Promise((r) => setTimeout(r, 15));
      await flush();

      return {
        offlineHtml,
        document,
        LinkedomEvent,
        heading: document.getElementById('heading') as HTMLElement,
        reconnect: document.getElementById('reconnect') as HTMLButtonElement,
        searchLabel: document.getElementById('search-label') as HTMLElement,
        query: document.getElementById('query') as HTMLInputElement,
        results: document.getElementById('results') as HTMLElement,
        fakeNavigator,
        fakeWindow,
        scrolledIds,
        articleStore,
        outboxStore,
        flush,
        getLastFocusOptions: () => lastFocusOptions,
      };
    }

    it('enforces [hidden], :focus-visible styles, #reconnect visibility, and reconnect-to-heading focus handoff', async () => {
      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        articles: [{ id: 'a1', title: 'Offline Story' }],
      });

      expect(env.offlineHtml).toMatch(
        /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/,
      );
      expect(env.offlineHtml).toMatch(
        /:where\(a,\s*button,\s*input,\s*\[tabindex\]\):focus-visible\s*\{[^}]*outline:/,
      );
      expect(env.heading.getAttribute('tabindex')).toBe('-1');
      expect(env.reconnect.hidden).toBe(true);
      expect(env.searchLabel.hidden).toBe(true);
      expect(env.document.activeElement).toBe(env.document.body);

      // Going online reveals #reconnect; going offline while #reconnect holds focus moves focus to #heading
      env.fakeNavigator.onLine = true;
      env.fakeWindow.dispatch('online');
      expect(env.reconnect.hidden).toBe(false);

      env.reconnect.focus();
      expect(env.document.activeElement).toBe(env.reconnect);

      env.fakeNavigator.onLine = false;
      env.fakeWindow.dispatch('offline');
      expect(env.reconnect.hidden).toBe(true);
      expect(env.document.activeElement).toBe(env.heading);
      expect(env.getLastFocusOptions()).toEqual({ preventScroll: true });

      // Going offline when focus is on another control does not steal focus
      env.fakeNavigator.onLine = true;
      env.fakeWindow.dispatch('online');
      const navLink = env.document.querySelector('nav a') as HTMLElement;
      navLink.focus();
      expect(env.document.activeElement).toBe(navLink);

      env.fakeNavigator.onLine = false;
      env.fakeWindow.dispatch('offline');
      expect(env.reconnect.hidden).toBe(true);
      expect(env.document.activeElement).toBe(navLink);
    });

    it('keeps focus on the matching data-action button for kept cards and ignores #query input on /search', async () => {
      const specialId = 'art-"1":special?[id]';
      const env = await bootOfflinePage({
        pathname: '/search',
        articles: [
          {
            id: specialId,
            title: 'Rust Async Runtime',
            offline_rank_score: 10,
          },
          {
            id: 'art-2',
            title: 'SQLite WAL Notes',
            offline_rank_score: 5,
          },
        ],
      });

      expect(env.searchLabel.hidden).toBe(false);

      // Typing in #query triggers renderArticles without stealing focus from #query
      env.query.focus();
      expect(env.document.activeElement).toBe(env.query);

      env.query.value = 'nomatch';
      env.query.dispatchEvent(new env.LinkedomEvent('input'));
      expect(env.results.querySelector('p')?.textContent).toBe(
        'No cached stories in this view.',
      );
      expect(env.document.activeElement).toBe(env.query);

      env.query.value = 'rust';
      env.query.dispatchEvent(new env.LinkedomEvent('input'));
      expect(env.document.activeElement).toBe(env.query);

      const initialCard = env.results.querySelector('article')!;
      expect(initialCard.getAttribute('data-article-id')).toBe(specialId);

      // Clicking Mark read keeps card in /search and restores focus to [data-action="read"]
      const readBtn = initialCard.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      readBtn.focus();
      readBtn.click();
      await env.flush();

      const updatedCardAfterRead = env.results.querySelector('article')!;
      const nextReadBtn = updatedCardAfterRead.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(nextReadBtn).not.toBe(readBtn);
      expect(nextReadBtn.textContent).toBe('Mark unread');
      expect(env.document.activeElement).toBe(nextReadBtn);
      expect(env.getLastFocusOptions()).toEqual({ preventScroll: true });

      // Clicking Save keeps card in /search and restores focus to [data-action="save"]
      const saveBtn = updatedCardAfterRead.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveBtn.focus();
      saveBtn.click();
      await env.flush();

      const updatedCardAfterSave = env.results.querySelector('article')!;
      const nextSaveBtn = updatedCardAfterSave.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(nextSaveBtn.textContent).toBe('Unsave');
      expect(env.document.activeElement).toBe(nextSaveBtn);
      expect(env.getLastFocusOptions()).toEqual({ preventScroll: true });
    });

    it('restores neighbor link or empty-state focus when filtering removes stories on /inbox, /saved, and /recovery', async () => {
      // 1. /inbox: first-card removal -> next card link, last-card removal -> preceding card link, final card -> empty <p tabindex="-1">
      const inboxEnv = await bootOfflinePage({
        pathname: '/inbox',
        articles: [
          { id: 'in-1', title: 'Inbox First', offline_rank_score: 30 },
          { id: 'in-2', title: 'Inbox Middle', offline_rank_score: 20 },
          { id: 'in-3', title: 'Inbox Last', offline_rank_score: 10 },
        ],
      });

      const firstInboxRead = inboxEnv.results
        .querySelectorAll('article')[0]
        .querySelector('button[data-action="read"]') as HTMLButtonElement;
      firstInboxRead.focus();
      firstInboxRead.click();
      await inboxEnv.flush();

      const remainingAfterFirst = inboxEnv.results.querySelectorAll('article');
      expect(remainingAfterFirst.length).toBe(2);
      expect(inboxEnv.document.activeElement).toBe(
        remainingAfterFirst[0].querySelector('a'),
      );
      expect(inboxEnv.document.activeElement?.textContent).toBe('Inbox Middle');

      const lastInboxHide = remainingAfterFirst[1].querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      lastInboxHide.focus();
      lastInboxHide.click();
      await inboxEnv.flush();

      const remainingAfterLast = inboxEnv.results.querySelectorAll('article');
      expect(remainingAfterLast.length).toBe(1);
      expect(inboxEnv.document.activeElement).toBe(
        remainingAfterLast[0].querySelector('a'),
      );
      expect(inboxEnv.document.activeElement?.textContent).toBe('Inbox Middle');

      const finalInboxRead = remainingAfterLast[0].querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      finalInboxRead.focus();
      finalInboxRead.click();
      await inboxEnv.flush();

      const inboxEmpty = inboxEnv.results.querySelector('p') as HTMLElement;
      expect(inboxEmpty.textContent).toBe('No cached stories in this view.');
      expect(inboxEmpty.getAttribute('tabindex')).toBe('-1');
      expect(inboxEnv.document.activeElement).toBe(inboxEmpty);

      // 2. /saved: Hide keeps card & focuses Restore button; Unsave removes card -> neighbor link -> empty <p tabindex="-1">
      const savedEnv = await bootOfflinePage({
        pathname: '/saved',
        articles: [
          {
            id: 'sv-1',
            title: 'Saved One',
            saved: true,
            offline_rank_score: 20,
          },
          {
            id: 'sv-2',
            title: 'Saved Two',
            saved: true,
            offline_rank_score: 10,
          },
        ],
      });

      const savedHideBtn = savedEnv.results
        .querySelectorAll('article')[0]
        .querySelector('button[data-action="hide"]') as HTMLButtonElement;
      savedHideBtn.focus();
      savedHideBtn.click();
      await savedEnv.flush();

      const keptSavedCard = savedEnv.results.querySelectorAll('article')[0];
      const restoreOnSaved = keptSavedCard.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(restoreOnSaved.textContent).toBe('Restore');
      expect(savedEnv.document.activeElement).toBe(restoreOnSaved);

      const unsaveFirstBtn = keptSavedCard.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      unsaveFirstBtn.focus();
      unsaveFirstBtn.click();
      await savedEnv.flush();

      const savedRemaining = savedEnv.results.querySelectorAll('article');
      expect(savedRemaining.length).toBe(1);
      expect(savedEnv.document.activeElement).toBe(
        savedRemaining[0].querySelector('a'),
      );
      expect(savedEnv.document.activeElement?.textContent).toBe('Saved Two');

      const unsaveFinalBtn = savedRemaining[0].querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      unsaveFinalBtn.focus();
      unsaveFinalBtn.click();
      await savedEnv.flush();

      const savedEmpty = savedEnv.results.querySelector('p') as HTMLElement;
      expect(savedEmpty.getAttribute('tabindex')).toBe('-1');
      expect(savedEnv.document.activeElement).toBe(savedEmpty);

      // 3. /recovery: Restore removes card -> preceding neighbor link -> empty <p tabindex="-1">
      const recoveryEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: [
          {
            id: 'rec-1',
            title: 'Hidden Alpha',
            hidden: true,
            offline_rank_score: 20,
          },
          {
            id: 'rec-2',
            title: 'Disliked Beta',
            thumbs_down: true,
            offline_rank_score: 10,
          },
        ],
      });

      const restoreSecond = recoveryEnv.results
        .querySelectorAll('article')[1]
        .querySelector('button[data-action="hide"]') as HTMLButtonElement;
      expect(restoreSecond.textContent).toBe('Restore');
      restoreSecond.focus();
      restoreSecond.click();
      await recoveryEnv.flush();

      const recoveryRemaining = recoveryEnv.results.querySelectorAll('article');
      expect(recoveryRemaining.length).toBe(1);
      expect(recoveryEnv.document.activeElement).toBe(
        recoveryRemaining[0].querySelector('a'),
      );
      expect(recoveryEnv.document.activeElement?.textContent).toBe(
        'Hidden Alpha',
      );

      const restoreFinal = recoveryRemaining[0].querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      restoreFinal.focus();
      restoreFinal.click();
      await recoveryEnv.flush();

      const recoveryEmpty = recoveryEnv.results.querySelector(
        'p',
      ) as HTMLElement;
      expect(recoveryEmpty.getAttribute('tabindex')).toBe('-1');
      expect(recoveryEnv.document.activeElement).toBe(recoveryEmpty);
    });

    it('restores reader focus without overwriting an explicit Mark unread action and falls back to #heading', async () => {
      const env = await bootOfflinePage({
        pathname: '/articles/reader-1',
        articles: [
          {
            id: 'reader-1',
            title: 'Deep Dive Into Offline Readers',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      });

      expect(env.heading.textContent).toBe('Deep Dive Into Offline Readers');
      expect(env.document.activeElement).toBe(env.document.body);

      // Opening the unread article auto-queued 'read' once and shows 'Mark unread'
      const initialReadBtn = env.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(initialReadBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(env.outboxStore.values()).map((item) => item.type),
      ).toEqual(['read']);

      // Explicit 'Mark unread' must persist as 'unread' and keep focus on [data-action="read"]
      initialReadBtn.focus();
      initialReadBtn.click();
      await env.flush();

      const unreadBtnAfterClick = env.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(unreadBtnAfterClick.textContent).toBe('Mark read');
      expect(env.document.activeElement).toBe(unreadBtnAfterClick);
      expect(env.getLastFocusOptions()).toEqual({ preventScroll: true });
      expect(
        Array.from(env.outboxStore.values()).map((item) => item.type),
      ).toEqual(['unread']);

      // Subsequent reader Save re-render must NOT auto-read over the explicit unread state
      const saveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveBtn.focus();
      saveBtn.click();
      await env.flush();

      const nextSaveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(nextSaveBtn.textContent).toBe('Unsave');
      expect(env.document.activeElement).toBe(nextSaveBtn);
      expect(
        env.results.querySelector('button[data-action="read"]')?.textContent,
      ).toBe('Mark read');
      expect(
        Array.from(env.outboxStore.values())
          .map((item) => item.type)
          .sort(),
      ).toEqual(['save', 'unread']);

      // If focus sits on a non-action element inside #results when reader re-renders, fallback focuses #heading
      const hideBtn = env.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      const articleBody = env.results.querySelector(
        '.article-body',
      ) as HTMLElement;
      const inlineLink = env.document.createElement('a');
      inlineLink.href = 'https://example.com/ref';
      inlineLink.textContent = 'Reference';
      articleBody.append(inlineLink);
      hideBtn.click();
      inlineLink.focus();
      expect(env.document.activeElement).toBe(inlineLink);
      await env.flush();

      expect(env.document.activeElement).toBe(env.heading);
      expect(env.getLastFocusOptions()).toEqual({ preventScroll: true });
    });

    it('resolves legacy <a name> focus without removing <a href> from Tab order and skips initial hash scroll on triage rerender', async () => {
      const env = await bootOfflinePage({
        pathname: '/articles/art-hash-focus',
        hash: '#benchmarks',
        articles: [
          {
            id: 'art-hash-focus',
            url: 'https://publisher.example.com/posts/anchors',
            read: true,
            saved: false,
            content: [
              '<h2>Benchmarks</h2>',
              '<p>Claim <a name="fnref1"></a><a id="cite-1" href="#fn1">[1]</a></p>',
              '<p><a name="fn1"></a><a id="back-1" href="#fnref1">↩</a> Note 1</p>',
            ].join(''),
          },
        ],
      });

      // Initial render honors location.hash (#benchmarks -> #user-content-benchmarks)
      expect(env.scrolledIds).toEqual(['user-content-benchmarks']);
      const benchmarksHeading = env.results.querySelector(
        '#user-content-benchmarks',
      ) as HTMLElement;
      expect(env.document.activeElement).toBe(benchmarksHeading);
      expect(benchmarksHeading.getAttribute('tabindex')).toBe('-1');

      // Clicking #fn1 resolves legacy empty <a id="user-content-fn1"></a> to sibling <a href="#user-content-fnref1"> without setting tabindex="-1"
      const citeLink = env.results.querySelector(
        '#user-content-cite-1',
      ) as HTMLAnchorElement;
      const clickEvt = new env.LinkedomEvent('click', {
        bubbles: true,
        cancelable: true,
      }) as Event & { button: number };
      Object.defineProperty(clickEvt, 'button', { value: 0 });
      citeLink.dispatchEvent(clickEvt);

      const backLink = env.results.querySelector(
        '#user-content-back-1',
      ) as HTMLAnchorElement;
      expect(clickEvt.defaultPrevented).toBe(true);
      expect(env.scrolledIds.at(-1)).toBe('user-content-back-1');
      expect(env.document.activeElement).toBe(backLink);
      expect(backLink.hasAttribute('tabindex')).toBe(false);

      // Subsequent triage action ('Save') preserves focus on [data-action="save"] without re-running initial #benchmarks hash scroll
      env.scrolledIds.length = 0;
      const saveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveBtn.focus();
      saveBtn.click();
      await env.flush();

      const unsaveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(unsaveBtn.textContent).toBe('Unsave');
      expect(env.document.activeElement).toBe(unsaveBtn);
      expect(env.scrolledIds).toEqual([]);
    });

    it('queues offline actions with distinct UUIDs when crypto.randomUUID is available', async () => {
      const env = await bootOfflinePage({
        pathname: '/',
        articles: [{ id: 'art-1', title: 'Offline Action Story' }],
      });

      const saveButton = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(saveButton).toBeDefined();
      saveButton.click();
      await env.flush();

      const queuedOutbox = Array.from(env.outboxStore.values());
      expect(queuedOutbox).toHaveLength(1);
      const queued = queuedOutbox[0]!;
      expect(queued).toMatchObject({
        scope: 'admin',
        articleId: 'art-1',
        type: 'save',
        sequence: 1,
        attempts: 0,
        state: 'pending',
      });
      expect(queued.id).toMatch(
        /^offline-mutation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(queued.idempotencyKey).toMatch(
        /^offline-idempotency-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(String(queued.id).slice('offline-mutation-'.length)).not.toBe(
        String(queued.idempotencyKey).slice('offline-idempotency-'.length),
      );
      expect(typeof queued.queuedAt).toBe('number');
      expect(queued.nextAttemptAt).toBe(queued.queuedAt);
    });

    it('falls back to timestamp-random IDs in static/offline.js when crypto.randomUUID is unavailable over plain HTTP LAN', async () => {
      const insecureCrypto = {
        getRandomValues: globalThis.crypto.getRandomValues.bind(
          globalThis.crypto,
        ),
      };
      vi.stubGlobal('crypto', insecureCrypto);

      const listEnv = await bootOfflinePage({
        pathname: '/',
        origin: 'http://192.168.1.50:3000',
        articles: [{ id: 'art-lan-1', title: 'LAN Offline Story' }],
      });

      const listSaveBtn = listEnv.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      listSaveBtn.focus();
      listSaveBtn.click();
      await listEnv.flush();

      const listQueued = Array.from(listEnv.outboxStore.values());
      expect(listQueued).toHaveLength(1);
      expect(listQueued[0]).toMatchObject({
        scope: 'admin',
        articleId: 'art-lan-1',
        type: 'save',
        sequence: 1,
        state: 'pending',
      });
      expect(listQueued[0]!.id).toMatch(/^offline-mutation-\d+-[a-z0-9]+$/);
      expect(listQueued[0]!.idempotencyKey).toMatch(
        /^offline-idempotency-\d+-[a-z0-9]+$/,
      );
      expect(
        String(listQueued[0]!.id).slice('offline-mutation-'.length),
      ).not.toBe(
        String(listQueued[0]!.idempotencyKey).slice(
          'offline-idempotency-'.length,
        ),
      );

      // Also verify reader auto-read + explicit triage when globalThis.crypto is undefined
      vi.stubGlobal('crypto', undefined);
      const readerEnv = await bootOfflinePage({
        pathname: '/articles/reader-lan-1',
        origin: 'http://192.168.1.50:3000',
        articles: [
          {
            id: 'reader-lan-1',
            title: 'LAN Reader Story',
            read: false,
            saved: false,
          },
        ],
      });

      const readBtn = readerEnv.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(readBtn.textContent).toBe('Mark unread');
      readBtn.focus();
      readBtn.click();
      await readerEnv.flush();

      const saveBtn = readerEnv.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveBtn.focus();
      saveBtn.click();
      await readerEnv.flush();

      expect(readerEnv.document.activeElement?.textContent).toBe('Unsave');
      const readerQueued = Array.from(readerEnv.outboxStore.values());
      expect(readerQueued.map((item) => item.type).sort()).toEqual([
        'save',
        'unread',
      ]);
      for (const item of readerQueued) {
        expect(item.id).toMatch(/^offline-mutation-\d+-[a-z0-9]+$/);
        expect(item.idempotencyKey).toMatch(
          /^offline-idempotency-\d+-[a-z0-9]+$/,
        );
      }
    });
  });

  describe('build upgrade chunk pruning and activation coordination', () => {
    it('collects current-build immutable URLs and prunes stale or duplicate runtime chunks', async () => {
      const buildBManifest: Record<string, ViteManifestChunk> = {
        entryStart: {
          file: '_app/immutable/entry/start.buildB.js',
          css: ['_app/immutable/assets/0.buildB.css'],
        },
        nodeSearch: {
          file: '_app/immutable/nodes/13.buildB.js',
          assets: ['_app/immutable/assets/search.buildB.woff2'],
        },
      };

      const buildBUrls = collectBuildImmutableUrls(buildBManifest, '/');
      expect(buildBUrls).toEqual([
        '/_app/immutable/assets/0.buildB.css',
        '/_app/immutable/assets/search.buildB.woff2',
        '/_app/immutable/entry/start.buildB.js',
        '/_app/immutable/nodes/13.buildB.js',
      ]);

      const storedEntries = new Map<string, Request>([
        [
          'https://reader.example/_app/immutable/nodes/13.buildA.js',
          new Request(
            'https://reader.example/_app/immutable/nodes/13.buildA.js',
          ),
        ],
        [
          'https://reader.example/_app/immutable/entry/start.buildB.js',
          new Request(
            'https://reader.example/_app/immutable/entry/start.buildB.js',
          ),
        ],
        [
          'https://reader.example/_app/immutable/nodes/13.buildB.js',
          new Request(
            'https://reader.example/_app/immutable/nodes/13.buildB.js',
          ),
        ],
      ]);

      const deletedCaches: string[] = [];
      const fakeCache = {
        async keys() {
          return [...storedEntries.values()];
        },
        async delete(request: Request | string) {
          const url = typeof request === 'string' ? request : request.url;
          return storedEntries.delete(url);
        },
      } as unknown as Cache;

      const fakeStorage = {
        async keys() {
          return storedEntries.size > 0 ? [IMMUTABLE_CHUNKS_CACHE_NAME] : [];
        },
        async open(name: string) {
          expect(name).toBe(IMMUTABLE_CHUNKS_CACHE_NAME);
          return fakeCache;
        },
        async delete(name: string) {
          deletedCaches.push(name);
          storedEntries.clear();
          return true;
        },
      } as unknown as CacheStorage;

      const deletedCount = await pruneImmutableChunkCache({
        cacheStorage: fakeStorage,
        isPrecachedUrl: (url) =>
          url.endsWith('/_app/immutable/entry/start.buildB.js'),
        currentBuildUrls: buildBUrls,
      });

      expect(deletedCount).toBe(2);
      expect([...storedEntries.keys()]).toEqual([
        'https://reader.example/_app/immutable/nodes/13.buildB.js',
      ]);
      expect(deletedCaches).toEqual([]);

      // When only stale/precached entries remain, the empty runtime chunk cache is removed cleanly.
      storedEntries.set(
        'https://reader.example/_app/immutable/nodes/13.buildA.js',
        new Request('https://reader.example/_app/immutable/nodes/13.buildA.js'),
      );
      storedEntries.delete(
        'https://reader.example/_app/immutable/nodes/13.buildB.js',
      );
      const secondDeleted = await pruneImmutableChunkCache({
        cacheStorage: fakeStorage,
        isPrecachedUrl: () => false,
        currentBuildUrls: buildBUrls,
      });
      expect(secondDeleted).toBe(1);
      expect(deletedCaches).toEqual([IMMUTABLE_CHUNKS_CACHE_NAME]);
    });

    it('skips waiting only when every open window client matches the new build', () => {
      const currentBuildUrls = [
        '/_app/immutable/entry/start.buildB.js',
        '/_app/immutable/entry/app.buildB.js',
        '/_app/immutable/assets/0.buildB.css',
      ];
      const verifiedClientIds = new Set<string>();

      // Single reloaded tab running Build B -> safe to activate immediately
      expect(
        shouldSkipWaitingForUpgradedClients({
          sourceClientId: 'client-1',
          reportedAssetPaths: [
            '/_app/immutable/entry/start.buildB.js',
            '/_app/immutable/assets/0.buildB.css',
          ],
          currentBuildUrls,
          verifiedClientIds,
          openWindowClientIds: ['client-1'],
        }),
      ).toBe(true);

      // Second tab still open on Build A -> keep waiting so Build A lazy chunks remain available
      expect(
        shouldSkipWaitingForUpgradedClients({
          sourceClientId: 'client-1',
          reportedAssetPaths: ['/_app/immutable/entry/start.buildB.js'],
          currentBuildUrls,
          verifiedClientIds,
          openWindowClientIds: ['client-1', 'client-2'],
        }),
      ).toBe(false);

      // Un-reloaded Build A tab reporting Build A assets -> rejected and stays waiting
      expect(
        shouldSkipWaitingForUpgradedClients({
          sourceClientId: 'client-2',
          reportedAssetPaths: ['/_app/immutable/entry/start.buildA.js'],
          currentBuildUrls,
          verifiedClientIds,
          openWindowClientIds: ['client-1', 'client-2'],
        }),
      ).toBe(false);

      // Once Tab 2 reloads onto Build B as well -> all open clients verified -> activate!
      expect(
        shouldSkipWaitingForUpgradedClients({
          sourceClientId: 'client-2',
          reportedAssetPaths: ['/_app/immutable/entry/app.buildB.js'],
          currentBuildUrls,
          verifiedClientIds,
          openWindowClientIds: ['client-1', 'client-2'],
        }),
      ).toBe(true);
    });
  });

  describe('late authenticated service worker registration', () => {
    it('suppresses registration on /login, unauthenticated, and synthetic offline sessions', () => {
      expect(isServiceWorkerRegistrationAllowed(null, '/')).toBe(false);
      expect(isServiceWorkerRegistrationAllowed(undefined, '/saved')).toBe(
        false,
      );
      expect(isServiceWorkerRegistrationAllowed('offline', '/saved')).toBe(
        false,
      );
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/login')).toBe(
        false,
      );
      expect(
        isServiceWorkerRegistrationAllowed('sess-1', '/login/callback'),
      ).toBe(false);
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/')).toBe(true);
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/saved')).toBe(true);
    });

    it('collects same-origin /_app/immutable/ paths from the document and module URL', () => {
      const fakeDoc = {
        querySelectorAll() {
          return [
            {
              getAttribute: (attr: string) =>
                attr === 'href' ? '/_app/immutable/assets/0.hash1.css' : null,
            },
            {
              getAttribute: (attr: string) =>
                attr === 'src'
                  ? 'https://reader.example/_app/immutable/entry/start.hash1.js'
                  : null,
            },
            {
              getAttribute: (attr: string) =>
                attr === 'src'
                  ? 'https://cdn.other.example/_app/immutable/foreign.js'
                  : null,
            },
          ] as unknown as NodeListOf<Element>;
        },
      };

      expect(
        collectCurrentDocumentImmutablePaths(
          fakeDoc,
          'https://reader.example',
          'https://reader.example/_app/immutable/chunks/pwa.hash1.js',
        ),
      ).toEqual([
        '/_app/immutable/assets/0.hash1.css',
        '/_app/immutable/chunks/pwa.hash1.js',
        '/_app/immutable/entry/start.hash1.js',
      ]);
    });

    it('defers registration until after load + idle, cancels on early disposal, and notifies waiting workers', async () => {
      let loadListener: (() => void) | null = null;
      let focusListener: (() => void) | null = null;
      let swMessageListener: ((event: MessageEvent) => void) | null = null;
      let visibilityListener: (() => void) | null = null;
      const idleCallbacks = new Map<number, () => void>();
      let nextIdleId = 1;
      let docReadyState = 'loading';
      let docVisibility = 'visible';

      const waitingMessages: unknown[] = [];
      const waitingWorker = {
        state: 'installed',
        postMessage: vi.fn((msg: unknown) => {
          waitingMessages.push(msg);
        }),
      } as unknown as ServiceWorker;

      let updateFoundHandler: (() => void) | null = null;
      let installingStateChangeHandler: (() => void) | null = null;
      const installingWorker = {
        state: 'installing',
        postMessage: vi.fn((msg: unknown) => {
          waitingMessages.push(msg);
        }),
        addEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === 'statechange') installingStateChangeHandler = cb;
        }),
        removeEventListener: vi.fn(),
      } as unknown as ServiceWorker;

      const updateSpy = vi.fn(async () => undefined);
      const fakeRegistration = {
        waiting: waitingWorker,
        installing: null as ServiceWorker | null,
        update: updateSpy,
        addEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === 'updatefound') updateFoundHandler = cb;
        }),
        removeEventListener: vi.fn(),
      } as unknown as ServiceWorkerRegistration;

      const registerSpy = vi.fn(async () => fakeRegistration);

      vi.stubGlobal('window', {
        location: { origin: 'https://reader.example' },
        addEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === 'load') loadListener = cb;
          if (type === 'focus') focusListener = cb;
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === 'load' && loadListener === cb) loadListener = null;
          if (type === 'focus' && focusListener === cb) focusListener = null;
        }),
        requestIdleCallback: vi.fn((cb: () => void) => {
          const id = nextIdleId++;
          idleCallbacks.set(id, cb);
          return id;
        }),
        cancelIdleCallback: vi.fn((id: number) => {
          idleCallbacks.delete(id);
        }),
      });

      vi.stubGlobal('document', {
        get readyState() {
          return docReadyState;
        },
        get visibilityState() {
          return docVisibility;
        },
        querySelectorAll() {
          return [
            {
              getAttribute: (attr: string) =>
                attr === 'href' ? '/_app/immutable/entry/start.hashB.js' : null,
            },
          ];
        },
        addEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === 'visibilitychange') visibilityListener = cb;
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          if (type === 'visibilitychange' && visibilityListener === cb) {
            visibilityListener = null;
          }
        }),
      });

      vi.stubGlobal('navigator', {
        onLine: true,
        serviceWorker: {
          register: registerSpy,
          addEventListener: vi.fn(
            (type: string, cb: (event: MessageEvent) => void) => {
              if (type === 'message') swMessageListener = cb;
            },
          ),
          removeEventListener: vi.fn(
            (type: string, cb: (event: MessageEvent) => void) => {
              if (type === 'message' && swMessageListener === cb) {
                swMessageListener = null;
              }
            },
          ),
        },
      });

      // 1. Disposal before idle callback cancels registration completely (e.g., quick logout)
      const cancelEarly = registerAuthenticatedServiceWorker({
        enabled: true,
        sessionId: 'sess-1',
        pathname: '/',
      });
      expect(registerSpy).not.toHaveBeenCalled();
      expect(loadListener).toBeTypeOf('function');
      loadListener!();
      expect(idleCallbacks.size).toBe(1);
      cancelEarly();
      expect(idleCallbacks.size).toBe(0);
      expect(registerSpy).not.toHaveBeenCalled();

      // 2. Normal authenticated load + idle registers with updateViaCache: 'none' and notifies waiting worker
      docReadyState = 'complete';
      let nowMs = 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

      const cleanup = registerAuthenticatedServiceWorker({
        enabled: true,
        sessionId: 'sess-1',
        pathname: '/saved',
        updateIntervalMs: 60_000,
      });
      expect(registerSpy).not.toHaveBeenCalled();
      expect(idleCallbacks.size).toBe(1);

      const [, runIdle] = [...idleCallbacks.entries()][0]!;
      runIdle();
      await Promise.resolve();
      await Promise.resolve();

      expect(registerSpy).toHaveBeenCalledWith('/service-worker.js', {
        scope: '/',
        type: 'classic',
        updateViaCache: 'none',
      });
      expect(waitingMessages).toEqual([
        {
          type: 'FEED_ME_MAYBE_ACTIVATE_IF_CLIENTS_MATCH',
          assetPaths: ['/_app/immutable/entry/start.hashB.js'],
        },
      ]);

      // 3. Throttled visibilitychange update checks + immediate waiting-worker notification on focus/visibility/SW query
      expect(visibilityListener).toBeTypeOf('function');
      expect(focusListener).toBeTypeOf('function');
      expect(swMessageListener).toBeTypeOf('function');

      nowMs = 10_000;
      visibilityListener!();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(waitingMessages).toHaveLength(2);

      focusListener!();
      expect(waitingMessages).toHaveLength(3);

      swMessageListener!({
        data: { type: 'FEED_ME_MAYBE_REPORT_BUILD_ASSETS' },
      } as MessageEvent);
      expect(waitingMessages).toHaveLength(4);

      (fakeRegistration as { waiting: ServiceWorker | null }).waiting = null;
      nowMs = 70_000;
      docVisibility = 'hidden';
      visibilityListener!();
      expect(updateSpy).not.toHaveBeenCalled();

      docVisibility = 'visible';
      visibilityListener!();
      expect(updateSpy).toHaveBeenCalledTimes(1);

      // 4. updatefound -> installed notifies newly waiting worker
      (fakeRegistration as { installing: ServiceWorker | null }).installing =
        installingWorker;
      expect(updateFoundHandler).toBeTypeOf('function');
      updateFoundHandler!();
      expect(installingStateChangeHandler).toBeTypeOf('function');
      (installingWorker as { state: string }).state = 'installed';
      (fakeRegistration as { waiting: ServiceWorker | null }).waiting =
        installingWorker;
      installingStateChangeHandler!();
      expect(waitingMessages).toHaveLength(5);

      cleanup();
    });
  });
});
