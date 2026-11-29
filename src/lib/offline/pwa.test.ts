import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';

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

    expect(viteConfig).toContain("strategies: 'buildSW'");
    expect(viteConfig).toContain("swSrc: 'src/sw.ts'");
    expect(viteConfig).toContain("filename: 'service-worker.js'");
    expect(viteConfig).toContain("base: '/'");
    expect(viteConfig).toContain("scope: '/'");
    expect(serviceWorker).toContain('precacheAndRoute(self.__WB_MANIFEST)');
    expect(serviceWorker).toContain("request.destination === 'image'");
    expect(serviceWorker).toContain('FEED_ME_MAYBE_CLEAR_PRIVATE_DATA');
    expect(serviceWorker).toContain("'sync'");
    expect(serviceWorker).toContain("request.mode === 'navigate'");
    expect(serviceWorker).toContain("matchPrecache('/offline')");
    expect(serviceWorker).toContain('return await fetch(request)');
    expect(serviceWorker).toContain('PRIVATE_CACHE_NAMES.includes(name)');
    expect(serviceWorker).not.toContain('startsWith(PRIVATE_CACHE_PREFIX)');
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

    expect(appHtml).toContain('%sveltekit.assets%/registerSW.js');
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
        '<p>Claim <sup id="fnref1"><a id="cite-1" href="/essays/deep-dive#fn1">[1]</a></sup> and <a id="cite-2" href="https://publisher.example.com/essays/deep-dive#fn2">[2]</a> and <a id="ext-link" href="https://other.example.org/ref#fn1">ext</a>.</p>',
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
    expect(cite1.getAttribute('href')).toBe('#user-content-fn1');
    expect(cite1.getAttribute('target')).toBeNull();
    expect(cite2.getAttribute('href')).toBe('#user-content-fn2');
    expect(extLink.getAttribute('href')).toBe(
      'https://other.example.org/ref#fn1',
    );
    expect(extLink.getAttribute('target')).toBe('_blank');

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
});
