import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { minifySync } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectCurrentDocumentImmutablePaths,
  isServiceWorkerRegistrationAllowed,
  registerAuthenticatedServiceWorker,
} from '../client/pwa.ts';
import { buildOfflineDataEnvelope } from './data-envelope.ts';
import {
  IMMUTABLE_CHUNKS_CACHE_NAME,
  pruneImmutableChunkCache,
  shouldSkipWaitingForUpgradedClients,
} from './store.ts';
import type { CachedArticle } from './types.ts';
import { projectOfflineRecovery } from '../client/recovery.ts';
import {
  searchCachedArticles,
  type SearchFeedMetadata,
} from '../search-query.ts';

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
      protocol_handlers?: Array<{ protocol?: string; url?: string }>;
      share_target?: {
        action?: string;
        method?: string;
        params?: { title?: string; text?: string; url?: string };
      };
      shortcuts?: Array<{ url?: string }>;
      icons?: Array<{ purpose?: string; src?: string }>;
    };

    expect(manifest.protocol_handlers).toEqual([
      {
        protocol: 'web+feed',
        url: '/feeds?subscribe=%s',
      },
    ]);
    expect(manifest.share_target).toEqual({
      action: '/feeds',
      method: 'GET',
      params: {
        title: 'share_title',
        text: 'share_text',
        url: 'share_url',
      },
    });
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
    expect(viteConfig).toContain('protocol_handlers:');
    expect(viteConfig).toContain("protocol: 'web+feed'");
    expect(viteConfig).toContain("url: '/feeds?subscribe=%s'");
    expect(viteConfig).toContain('share_target:');
    expect(viteConfig).toContain("action: '/feeds'");
    expect(viteConfig).toContain("method: 'GET'");
    expect(viteConfig).toContain("title: 'share_title'");
    expect(viteConfig).toContain("text: 'share_text'");
    expect(viteConfig).toContain("url: 'share_url'");
    expect(viteConfig).toContain("purpose: 'maskable'");
    expect(viteConfig).not.toContain("purpose: 'any maskable'");
  });

  it('keeps the custom worker authenticated-navigation safe', () => {
    const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
    const serviceWorker = readFileSync(resolve(root, 'src/sw.ts'), 'utf8');
    const dataEnvelope = readFileSync(
      resolve(root, 'src/lib/offline/data-envelope.ts'),
      'utf8',
    );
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
    expect(serviceWorker).toContain('FEED_ME_MAYBE_SKIP_WAITING');
    expect(serviceWorker).toContain('self.skipWaiting()');
    expect(serviceWorker).toContain("request.destination === 'image'");
    expect(serviceWorker).toContain('FEED_ME_MAYBE_CLEAR_PRIVATE_DATA');
    expect(serviceWorker).toContain("'sync'");
    expect(serviceWorker).toContain("request.mode === 'navigate'");
    expect(serviceWorker).toContain("matchPrecache('/offline')");
    expect(serviceWorker).toContain('buildOfflineDataEnvelope');
    expect(dataEnvelope).toContain("routePath === '/history'");
    expect(dataEnvelope).toContain("routePath === '/search'");
    expect(dataEnvelope).toContain('savedSearches: 1');
    expect(serviceWorker).toContain('fetch(request)');
    expect(serviceWorker).toContain('NAVIGATE_NETWORK_TIMEOUT_MS');
    expect(serviceWorker).toContain('isOfflineCapableRoutePath');
    expect(serviceWorker).toContain(
      "const PRIVATE_CACHE_NAMES = ['feed-me-maybe-article-images-v1'];",
    );
    expect(serviceWorker).toContain('PRIVATE_CACHE_NAMES.includes(name)');
    expect(serviceWorker).not.toContain('startsWith(PRIVATE_CACHE_PREFIX)');

    expect(layoutSvelte).toContain('registerAuthenticatedServiceWorker({');
    expect(layoutSvelte).toContain('sessionId: effectiveSessionId');
    expect(clientPwa).toContain(".register('/service-worker.js'");
    expect(clientPwa).toContain("scope: '/'");
    expect(clientPwa).toContain("updateViaCache: 'none'");
    expect(clientPwa).toContain('requestIdleCallback');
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

    expect(appHtml).not.toContain('%sveltekit.assets%/registerSW.js');
    expect(offlinePage).toContain('<script src="/offline.js"></script>');
    expect(offlinePage).not.toContain('openDatabase');
    expect(offlinePage).toContain('<a href="/">All</a>');
    expect(offlinePage).not.toContain('<a href="/inbox">Unread</a>');
    expect(offlinePage).toContain('<a href="/history">History</a>');
    expect(offlinePage).toContain('<a href="/search">Search</a>');
    expect(offlinePage).toContain('<a href="/saved">Saved</a>');
    expect(offlinePage).toContain('<a href="/digest">Briefing</a>');

    expect(hooksServer).toContain("pathname === '/offline.js'");
    expect(tsconfig.include).toContain('static/**/*.js');

    expect(offlineScript).toContain("'feed-me-maybe-offline'");
    expect(offlineScript).toContain("get('active-scope')");
    expect(offlineScript).toContain('item.scope === scope');
    expect(offlineScript).toContain("'/history': 'Reading history'");
    expect(offlineScript).toContain("path === '/history'");
    expect(offlineScript).toContain('heading.textContent = article.title');
    expect(offlineScript).toContain('queueOfflineAction');
    expect(offlineScript).toContain("entry.id === 'briefing-' + requestedDays");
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

  it('caches briefings per window/scope slot and passes projected 300-character summaries to the offline reader modal', () => {
    const digestPage = readFileSync(
      resolve(root, 'src/routes/digest/+page.svelte'),
      'utf8',
    );
    const layoutPage = readFileSync(
      resolve(root, 'src/routes/+layout.svelte'),
      'utf8',
    );

    expect(digestPage).toContain('id: `briefing-${nextDays}`');
    expect(digestPage).not.toContain(
      'id: `briefing-${nextDays}-${data.generatedAt}`',
    );
    expect(digestPage).toContain(
      "inferDigestSynthesisStatus(payload) !== 'fallback'",
    );
    expect(digestPage).toContain('summary: article.summary ?? null');
    expect(layoutPage).toContain(
      'summary: matched.summary || article.summary || null',
    );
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
        '<p>Claim <sup id="fnref1"><a id="cite-1" href="/essays/deep-dive#fn1">[1]</a></sup> and <a id="cite-2" href="http://www.publisher.example.com/essays/deep-dive/?utm_source=rss#fn2">[2]</a> and <a id="ext-link" href="https://other.example.org/ref#fn1">ext</a> and <a id="encoded-slash-link" href="https://publisher.example.com/essays%2Fdeep-dive#fn1">encoded slash</a> and <a id="tracked-link" href="https://other.example.org/story?utm_source=rss&utm_medium=feed&fbclid=fb1&gclid=g1&dclid=d1&msclkid=m1&mc_cid=c1&mc_eid=e1&id=123&ref=main&source=docs#top">tracked</a>.</p>',
        '<img id="px-1" src="https://tracker.example.net/p1.gif" width="1" height="1" alt="" />',
        '<img id="px-1px" src="https://tracker.example.net/p1px.gif" width="1px" height="1px" alt="" />',
        '<img id="px-0" src="https://tracker.example.net/p0.gif" width="0" height="0" alt="" />',
        '<img id="px-0px" src="https://tracker.example.net/p0px.gif" width="0px" height="0px" alt="" />',
        '<img id="normal-img" src="https://cdn.example.net/photo.jpg" width="640" height="480" alt="Photo" />',
        '<img id="nodims-img" src="https://cdn.example.net/nodims.jpg" alt="No dims" />',
        '<img id="lazy-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" data-src="https://cdn.example.net/lazy.jpg" alt="Lazy" />',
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
    const trackedLink = body.querySelector('#user-content-tracked-link')!;
    expect(cite1.getAttribute('href')).toBe('#user-content-fn1');
    expect(cite1.getAttribute('target')).toBeNull();
    expect(cite1.getAttribute('referrerpolicy')).toBeNull();
    expect(cite2.getAttribute('href')).toBe('#user-content-fn2');
    expect(cite2.getAttribute('target')).toBeNull();
    expect(cite2.getAttribute('referrerpolicy')).toBeNull();
    expect(extLink.getAttribute('href')).toBe(
      'https://other.example.org/ref#fn1',
    );
    expect(extLink.getAttribute('target')).toBe('_blank');
    expect(extLink.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(encodedSlashLink.getAttribute('href')).toBe(
      'https://publisher.example.com/essays%2Fdeep-dive#fn1',
    );
    expect(encodedSlashLink.getAttribute('target')).toBe('_blank');
    expect(encodedSlashLink.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(trackedLink.getAttribute('href')).toBe(
      'https://other.example.org/story?id=123&ref=main&source=docs#top',
    );
    expect(trackedLink.getAttribute('referrerpolicy')).toBe('no-referrer');

    // 1x1 and 0x0 tracking pixels dropped; normal and lazy-promoted images kept with referrerpolicy="no-referrer"
    expect(body.querySelector('#user-content-px-1')).toBeNull();
    expect(body.querySelector('#user-content-px-1px')).toBeNull();
    expect(body.querySelector('#user-content-px-0')).toBeNull();
    expect(body.querySelector('#user-content-px-0px')).toBeNull();
    expect(
      body.querySelector('#user-content-normal-img')?.getAttribute('src'),
    ).toBe('https://cdn.example.net/photo.jpg');
    expect(
      body
        .querySelector('#user-content-normal-img')
        ?.getAttribute('referrerpolicy'),
    ).toBe('no-referrer');
    expect(
      body.querySelector('#user-content-nodims-img')?.getAttribute('src'),
    ).toBe('https://cdn.example.net/nodims.jpg');
    expect(
      body
        .querySelector('#user-content-nodims-img')
        ?.getAttribute('referrerpolicy'),
    ).toBe('no-referrer');
    expect(
      body.querySelector('#user-content-lazy-img')?.getAttribute('src'),
    ).toBe('https://cdn.example.net/lazy.jpg');
    expect(
      body
        .querySelector('#user-content-lazy-img')
        ?.getAttribute('referrerpolicy'),
    ).toBe('no-referrer');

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
      cookie?: string;
      withServiceWorker?: boolean;
      articles?: Array<Record<string, unknown>>;
      fetchImpl?: typeof fetch;
      digests?: Array<Record<string, unknown>>;
      metaEntries?: Array<{ key: string; value: unknown }>;
      outbox?: Array<Record<string, unknown>>;
      windowExtras?: Record<string, unknown>;
      navigatorExtras?: Record<string, unknown>;
      offlineScript?: string;
      onTransaction?: (
        storeNames: string | string[],
        mode: string | undefined,
      ) => {
        hold?: Promise<void>;
        error?: Error;
      } | void;
    }

    async function bootOfflinePage(options: TestOfflineEnvOptions = {}) {
      const { parseHTML } = await import('linkedom');
      const offlineHtml = readFileSync(
        resolve(root, 'static/offline.html'),
        'utf8',
      );
      const offlineScript =
        options.offlineScript ??
        readFileSync(resolve(root, 'static/offline.js'), 'utf8');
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

      let cookieJar = options.cookie ?? '';
      let visibilityState: 'visible' | 'hidden' = 'visible';
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: () => cookieJar,
        set: (value: string) => {
          cookieJar = value;
        },
      });
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => visibilityState,
      });

      const metaStore = new Map<string, Record<string, unknown>>();
      if (options.scope !== null) {
        metaStore.set('active-scope', {
          key: 'active-scope',
          value: options.scope ?? 'admin',
        });
      }
      for (const metaEntry of options.metaEntries ?? []) {
        metaStore.set(metaEntry.key, {
          key: metaEntry.key,
          value: metaEntry.value,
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
      for (const raw of options.digests ?? []) {
        const scope = String(raw.scope ?? options.scope ?? 'admin');
        const id = String(raw.id ?? 'latest');
        const record = {
          key: `${scope}\u0000${id}`,
          id,
          scope,
          cacheVersion: 'v1',
          cachedAt: 1000,
          updatedAt: 1000,
          payload: {},
          ...raw,
        };
        digestStore.set(record.key, record);
      }
      const outboxStore = new Map<string, Record<string, unknown>>();
      for (const raw of options.outbox ?? []) {
        const id = String(raw.id ?? `mut-${outboxStore.size + 1}`);
        outboxStore.set(id, { id, scope: options.scope ?? 'admin', ...raw });
      }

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
              transaction: (storeNames?: string | string[], mode?: string) => {
                let pending = 0;
                let finished = false;
                const tx: Record<string, unknown> = {};
                const txHook = options.onTransaction?.(storeNames ?? [], mode);
                if (txHook?.error) {
                  tx.error = txHook.error;
                }
                const finishTx = () => {
                  const emitOutcome = () => {
                    if (txHook?.error) {
                      if (typeof tx.onerror === 'function') {
                        tx.onerror();
                      }
                      return;
                    }
                    if (typeof tx.oncomplete === 'function') {
                      tx.oncomplete();
                    }
                  };
                  if (txHook?.hold) {
                    void txHook.hold.then(() => {
                      queueMicrotask(emitOutcome);
                    });
                  } else {
                    queueMicrotask(emitOutcome);
                  }
                };
                const maybeComplete = () => {
                  if (finished || pending > 0) return;
                  finished = true;
                  finishTx();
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
                      if (!txHook?.error) {
                        store.set(String(value[keyPath]), value);
                      }
                      return makeIdbRequest(() => value[keyPath], trackPending);
                    },
                    delete: (key: string) => {
                      if (!txHook?.error) {
                        store.delete(key);
                      }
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

      const listeners = new Map<string, Array<(event?: unknown) => void>>();
      const registeredSyncTags: string[] = [];
      const swPostedMessages: unknown[] = [];
      const swMessageListeners: Array<(event: { data: unknown }) => void> = [];
      const fakeWorker = {
        postMessage: (msg: unknown) => {
          swPostedMessages.push(msg);
        },
      };
      const fakeRegistration = {
        active: fakeWorker,
        sync: {
          register: async (tag: string) => {
            registeredSyncTags.push(tag);
          },
        },
      };
      const fakeNavigator: Record<string, unknown> & { onLine: boolean } = {
        onLine: options.onLine ?? false,
        ...(options.navigatorExtras ?? {}),
        ...(options.withServiceWorker
          ? {
              serviceWorker: {
                controller: fakeWorker,
                ready: Promise.resolve(fakeRegistration),
                getRegistration: async () => fakeRegistration,
                addEventListener: (
                  type: string,
                  cb: (event: { data: unknown }) => void,
                ) => {
                  if (type === 'message') swMessageListeners.push(cb);
                },
              },
            }
          : {}),
      };
      const baseOrigin = options.origin ?? 'http://localhost:4173';
      let locationPathname = options.pathname ?? '/';
      const locationNavigations: string[] = [];
      const fakeLocation = {
        get pathname() {
          return locationPathname;
        },
        set pathname(next: string) {
          locationNavigations.push(next);
          throw new Error(
            `Unexpected location.pathname navigation to ${next}; use history.replaceState instead`,
          );
        },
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
      const historyCalls: string[] = [];
      const fakeHistory = {
        replaceState: (
          _state: unknown,
          _unused: string,
          url?: string | URL | null,
        ) => {
          if (!url) return;
          const next = String(url);
          historyCalls.push(next);
          const parsedUrl = new URL(next, baseOrigin);
          locationPathname = parsedUrl.pathname;
          fakeLocation.search = parsedUrl.search;
          fakeLocation.hash = parsedUrl.hash;
        },
      };
      const fakeWindow = {
        location: fakeLocation,
        history: fakeHistory,
        ...(options.windowExtras ?? {}),
        addEventListener: (type: string, cb: (event?: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        removeEventListener: (type: string, cb: (event?: unknown) => void) => {
          const list = listeners.get(type);
          if (!list) return;
          const idx = list.indexOf(cb);
          if (idx >= 0) list.splice(idx, 1);
        },
        dispatch(type: string, event?: unknown) {
          for (const cb of [...(listeners.get(type) ?? [])]) {
            cb(event);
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
        'fetch',
        'AbortSignal',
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
        options.fetchImpl ??
          (async () => new Response(JSON.stringify({ success: true }))),
        AbortSignal,
      );

      const flush = () => new Promise((r) => setTimeout(r, 15));
      await flush();

      return {
        offlineHtml,
        document,
        LinkedomEvent,
        heading: document.getElementById('heading') as HTMLElement,
        status: document.getElementById('status') as HTMLElement,
        reconnect: document.getElementById('reconnect') as HTMLButtonElement,
        searchLabel: document.getElementById('search-label') as HTMLElement,
        query: document.getElementById('query') as HTMLInputElement,
        results: document.getElementById('results') as HTMLElement,
        fakeNavigator,
        fakeWindow,
        fakeLocation,
        locationNavigations,
        historyCalls,
        scrolledIds,
        metaStore,
        articleStore,
        outboxStore,
        flush,
        setOnline: (online: boolean) => {
          fakeNavigator.onLine = online;
          fakeWindow.dispatch(online ? 'online' : 'offline');
        },
        setCookie: (next: string) => {
          cookieJar = next;
        },
        setVisibilityState: (next: 'visible' | 'hidden') => {
          visibilityState = next;
          document.dispatchEvent(new LinkedomEvent('visibilitychange'));
        },
        registeredSyncTags,
        swPostedMessages,
        emitSwMessage: (data: unknown) => {
          for (const cb of swMessageListeners) {
            cb({ data });
          }
        },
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

      // Typing in #query triggers debounced renderArticles without stealing focus from #query
      env.query.focus();
      expect(env.document.activeElement).toBe(env.query);

      vi.useFakeTimers();
      try {
        env.query.value = 'nomatch';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
        expect(env.results.querySelector('p')?.textContent).toBe(
          'No cached stories in this view.',
        );
        expect(env.document.activeElement).toBe(env.query);

        env.query.value = 'rust';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
        expect(env.document.activeElement).toBe(env.query);
      } finally {
        vi.useRealTimers();
      }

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

    it('restores neighbor link or empty-state focus when filtering removes stories on /feeds/[id]?unread=1, /saved, and /recovery', async () => {
      // 1. /feeds/feed-1?unread=1: first-card removal -> next card link, last-card removal -> preceding card link, final card -> empty <p tabindex="-1">
      const inboxEnv = await bootOfflinePage({
        pathname: '/feeds/feed-1',
        search: '?unread=1',
        articles: [
          {
            id: 'in-1',
            feed_id: 'feed-1',
            title: 'Inbox First',
            offline_rank_score: 30,
          },
          {
            id: 'in-2',
            feed_id: 'feed-1',
            title: 'Inbox Middle',
            offline_rank_score: 20,
          },
          {
            id: 'in-3',
            feed_id: 'feed-1',
            title: 'Inbox Last',
            offline_rank_score: 10,
          },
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
            saved_at: 2_000,
            offline_rank_score: 20,
          },
          {
            id: 'sv-2',
            title: 'Saved Two',
            saved: true,
            saved_at: 1_000,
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
            state_changed_at: 2000,
            offline_rank_score: 20,
          },
          {
            id: 'rec-2',
            title: 'Disliked Beta',
            thumbs_down: true,
            state_changed_at: 1000,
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

      // hide_reason is cleared on offline restore and set to manual_hide on offline hide
      const reasonEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: [
          {
            id: 'pm-offline-1',
            title: 'Auto Hidden Offline',
            hidden: true,
            hide_reason: 'preference_model',
          },
          {
            id: 'vis-offline-1',
            title: 'Visible Offline',
            hidden: false,
            hide_reason: null,
          },
        ],
      });
      const pmRestoreBtn = reasonEnv.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      pmRestoreBtn.click();
      await reasonEnv.flush();
      expect(
        reasonEnv.articleStore.get('admin\u0000pm-offline-1')?.hide_reason,
      ).toBeNull();

      const inboxReasonEnv = await bootOfflinePage({
        pathname: '/inbox',
        articles: [
          {
            id: 'vis-offline-2',
            title: 'Visible Inbox Story',
            read: false,
            hidden: false,
            hide_reason: null,
          },
        ],
      });
      const inboxHideBtn = inboxReasonEnv.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      inboxHideBtn.click();
      await inboxReasonEnv.flush();
      expect(
        inboxReasonEnv.articleStore.get('admin\u0000vis-offline-2')
          ?.hide_reason,
      ).toBe('manual_hide');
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

      // Opening the unread article auto-queued 'open' once and shows 'Mark unread'
      const initialReadBtn = env.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(initialReadBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(env.outboxStore.values()).map((item) => item.type),
      ).toEqual(['open']);

      // Explicit 'Mark unread' must persist as 'unread' and keep focus on [data-action="read"]
      initialReadBtn.focus();
      initialReadBtn.click();
      await env.flush();

      const unreadBtnAfterClick = env.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(unreadBtnAfterClick).toBe(initialReadBtn);
      expect(unreadBtnAfterClick.textContent).toBe('Mark read');
      expect(env.document.activeElement).toBe(unreadBtnAfterClick);
      expect(
        Array.from(env.outboxStore.values()).map((item) => item.type),
      ).toEqual(['unread']);

      // Subsequent reader Save updates in place and must NOT auto-read over the explicit unread state
      const saveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveBtn.focus();
      saveBtn.click();
      await env.flush();

      const nextSaveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(nextSaveBtn).toBe(saveBtn);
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

      // Focus sitting on an inline link inside .article-body stays intact because reader actions update in place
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

      expect(hideBtn.textContent).toBe('Restore');
      expect(env.document.activeElement).toBe(inlineLink);

      // Opening a hidden/rejected cached article in the offline reader must not auto-queue 'read'
      const hiddenReaderEnv = await bootOfflinePage({
        pathname: '/articles/reader-rejected',
        articles: [
          {
            id: 'reader-rejected',
            title: 'Rejected Cached Story',
            read: false,
            saved: true,
            hidden: true,
            thumbs_down: true,
            rejected: true,
          },
        ],
      });
      expect(
        hiddenReaderEnv.results.querySelector('button[data-action="read"]')
          ?.textContent,
      ).toBe('Mark read');
      expect(Array.from(hiddenReaderEnv.outboxStore.values())).toEqual([]);
    });

    it('offers Hide on hide_on_open offline reader items, switches to Restore with preserved focus, and clears open-hide on Mark unread', async () => {
      const openHiddenEnv = await bootOfflinePage({
        pathname: '/articles/open-hidden-1',
        articles: [
          {
            id: 'open-hidden-1',
            title: 'Open Hidden Offline Story',
            read: true,
            saved: false,
            hidden: true,
            hide_reason: 'hide_on_open',
          },
        ],
      });

      const initialHideBtn = openHiddenEnv.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(initialHideBtn.textContent).toBe('Hide');

      // Explicit Mark unread clears hide_on_open while keeping keyboard focus on [data-action="read"]
      const initialReadBtn = openHiddenEnv.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      initialReadBtn.focus();
      initialReadBtn.click();
      await openHiddenEnv.flush();

      const readBtnAfterUnread = openHiddenEnv.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(readBtnAfterUnread.textContent).toBe('Mark read');
      expect(openHiddenEnv.document.activeElement).toBe(readBtnAfterUnread);
      const recordAfterUnread = Array.from(
        openHiddenEnv.articleStore.values(),
      ).find((item) => item.id === 'open-hidden-1');
      expect(recordAfterUnread?.hidden).toBe(false);
      expect(recordAfterUnread?.hide_reason).toBeNull();

      // Explicit Hide on an open-hidden story queues 'hide', switches button to 'Restore', and keeps focus on [data-action="hide"]
      const explicitHideEnv = await bootOfflinePage({
        pathname: '/articles/open-hidden-2',
        articles: [
          {
            id: 'open-hidden-2',
            title: 'Explicitly Hidden From Open Hide',
            read: true,
            saved: false,
            hidden: true,
            hide_reason: 'hide_on_open',
          },
        ],
      });

      const hideBtn = explicitHideEnv.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(hideBtn.textContent).toBe('Hide');
      hideBtn.focus();
      hideBtn.click();
      await explicitHideEnv.flush();

      const restoreBtn = explicitHideEnv.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(restoreBtn.textContent).toBe('Restore');
      expect(explicitHideEnv.document.activeElement).toBe(restoreBtn);
      expect(
        Array.from(explicitHideEnv.outboxStore.values()).map(
          (item) => item.type,
        ),
      ).toEqual(['hide']);
      expect(
        Array.from(explicitHideEnv.articleStore.values()).find(
          (item) => item.id === 'open-hidden-2',
        )?.hide_reason,
      ).toBe('manual_hide');
    });

    it('guards concurrent action bar taps with aria-disabled and reports false queue results and rejected writes in #status', async () => {
      const holdState: { release: (() => void) | null } = { release: null };
      let holdNextWrite = false;
      let nextWriteError: Error | null = null;

      const env = await bootOfflinePage({
        pathname: '/inbox',
        articles: [
          {
            id: 'guard-1',
            title: 'Guarded Action Story',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
        onTransaction: (_storeNames, mode) => {
          if (mode !== 'readwrite') return;
          if (nextWriteError) {
            const err = nextWriteError;
            nextWriteError = null;
            return { error: err };
          }
          if (holdNextWrite) {
            holdNextWrite = false;
            return {
              hold: new Promise<void>((resolve) => {
                holdState.release = resolve;
              }),
            };
          }
        },
      });

      const card = env.results.querySelector('article')!;
      const readBtn = card.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      const saveBtn = card.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      const hideBtn = card.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;

      expect(readBtn.getAttribute('aria-disabled')).toBe('false');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('false');
      expect(hideBtn.getAttribute('aria-disabled')).toBe('false');

      // 1. Hold IndexedDB write pending -> all buttons become aria-disabled="true" and block double-taps & keyboard activation
      holdNextWrite = true;
      saveBtn.focus();
      saveBtn.click();

      expect(readBtn.getAttribute('aria-disabled')).toBe('true');
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');
      expect(hideBtn.getAttribute('aria-disabled')).toBe('true');
      expect(env.document.activeElement).toBe(saveBtn);

      // Rapid double-tap on Save and concurrent tap on Mark read must be ignored
      saveBtn.click();
      readBtn.click();
      const enterEvent = new env.LinkedomEvent('keydown', {
        bubbles: true,
        cancelable: true,
      }) as Event & { key: string };
      Object.defineProperty(enterEvent, 'key', { value: 'Enter' });
      saveBtn.dispatchEvent(enterEvent);
      expect(enterEvent.defaultPrevented).toBe(true);

      const spaceEvent = new env.LinkedomEvent('keydown', {
        bubbles: true,
        cancelable: true,
      }) as Event & { key: string };
      Object.defineProperty(spaceEvent, 'key', { value: ' ' });
      hideBtn.dispatchEvent(spaceEvent);
      expect(spaceEvent.defaultPrevented).toBe(true);

      await env.flush();
      expect(holdState.release).not.toBeNull();
      expect(saveBtn.getAttribute('aria-disabled')).toBe('true');

      holdState.release?.();
      await env.flush();

      expect(
        Array.from(env.outboxStore.values()).map((item) => item.type),
      ).toEqual(['save']);
      const rerenderedCard = env.results.querySelector('article')!;
      const nextSaveBtn = rerenderedCard.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      const nextReadBtn = rerenderedCard.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      const nextHideBtn = rerenderedCard.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(nextSaveBtn.textContent).toBe('Unsave');
      expect(nextSaveBtn.getAttribute('aria-disabled')).toBe('false');
      expect(nextReadBtn.getAttribute('aria-disabled')).toBe('false');
      expect(nextHideBtn.getAttribute('aria-disabled')).toBe('false');

      // 2. Rejected IndexedDB transaction -> logs console.error, updates #status, skips rerender, keeps focus, re-enables buttons
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      try {
        nextWriteError = new Error('QuotaExceededError');
        nextReadBtn.focus();
        nextReadBtn.click();
        await env.flush();

        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Failed to queue offline action',
          expect.any(Error),
        );
        expect(env.status.textContent).toBe(
          'Could not queue the article action.',
        );
        expect(env.results.querySelector('article')).toBe(rerenderedCard);
        expect(nextReadBtn.textContent).toBe('Mark read');
        expect(env.document.activeElement).toBe(nextReadBtn);
        expect(nextReadBtn.getAttribute('aria-disabled')).toBe('false');
        expect(nextSaveBtn.getAttribute('aria-disabled')).toBe('false');
        expect(nextHideBtn.getAttribute('aria-disabled')).toBe('false');
      } finally {
        consoleErrorSpy.mockRestore();
      }

      // 3. queueOfflineAction resolving to false (active-scope mismatch) -> updates #status, skips rerender, keeps focus, re-enables buttons
      env.metaStore.set('active-scope', {
        key: 'active-scope',
        value: 'other-user',
      });
      nextHideBtn.focus();
      nextHideBtn.click();
      await env.flush();

      expect(env.status.textContent).toBe(
        'Could not queue the article action.',
      );
      expect(env.results.querySelector('article')).toBe(rerenderedCard);
      expect(nextHideBtn.textContent).toBe('Hide');
      expect(env.document.activeElement).toBe(nextHideBtn);
      expect(nextReadBtn.getAttribute('aria-disabled')).toBe('false');
      expect(nextSaveBtn.getAttribute('aria-disabled')).toBe('false');
      expect(nextHideBtn.getAttribute('aria-disabled')).toBe('false');
    });

    it('renders deduplicated article.image_url heroes in offline.js, removes broken heroes, and previews a[data-image-link="true"] images with fallbackSrc retry guard and Escape dismissal', async () => {
      const env = await bootOfflinePage({
        pathname: '/articles/offline-diagrams-1',
        articles: [
          {
            id: 'offline-diagrams-1',
            title: 'Offline Mesh Diagrams',
            url: 'https://example.com/posts/mesh',
            image_url: 'https://cdn.example.com/mesh-hero.jpg?w=1200',
            content: [
              '<figure><a id="mesh-zoom" href="https://cdn.example.com/mesh-full.png"><img src="https://cdn.example.com/mesh-cached.png" alt="Mesh topology"></a><figcaption>Mesh topology caption</figcaption></figure>',
              '<p><a id="mesh-dashboard" href="https://example.com/live-mesh"><img src="https://cdn.example.com/mesh-dash.png" alt="Live mesh"></a></p>',
              '<p><a id="mesh-spec" href="https://example.com/mesh-spec">Read mesh spec</a></p>',
            ].join(''),
            read: true,
            saved: true,
          },
        ],
      });

      // 1. Distinct article.image_url renders .article-hero before .article-body and removes cleanly on error
      const heroContainer = env.results.querySelector(
        '.article-hero',
      ) as HTMLElement;
      expect(heroContainer).not.toBeNull();
      expect(env.results.firstElementChild).toBe(heroContainer);
      const heroImg = heroContainer.querySelector('img') as HTMLElement;
      expect(heroImg.getAttribute('src')).toBe(
        'https://cdn.example.com/mesh-hero.jpg?w=1200',
      );

      heroImg.dispatchEvent(new env.LinkedomEvent('error'));
      expect(env.results.querySelector('.article-hero')).toBeNull();

      const zoomAnchor = env.results.querySelector(
        '#user-content-mesh-zoom',
      ) as HTMLAnchorElement;
      const dashAnchor = env.results.querySelector(
        '#user-content-mesh-dashboard',
      ) as HTMLAnchorElement;
      const specAnchor = env.results.querySelector(
        '#user-content-mesh-spec',
      ) as HTMLAnchorElement;
      const previewDialog = env.document.getElementById(
        'image-preview',
      ) as HTMLElement;

      expect(zoomAnchor.getAttribute('data-image-link')).toBe('true');
      expect(dashAnchor.getAttribute('data-image-link')).toBe('true');
      expect(specAnchor.getAttribute('data-image-link')).toBeNull();
      expect(previewDialog.hidden).toBe(true);

      // 2. Modified clicks on data-image-link and primary clicks on standard external links are preserved
      const metaClick = Object.assign(
        new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
        {
          button: 0,
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      );
      zoomAnchor.dispatchEvent(metaClick);
      expect(metaClick.defaultPrevented).toBe(false);
      expect(previewDialog.hidden).toBe(true);

      const standardClick = Object.assign(
        new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
        {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      );
      specAnchor.dispatchEvent(standardClick);
      expect(standardClick.defaultPrevented).toBe(false);
      expect(previewDialog.hidden).toBe(true);

      // 3. Primary click on a[data-image-link="true"] opens #image-preview in place, falls back to inline src on error, and guards against retry loops
      zoomAnchor.focus();
      const openClick = Object.assign(
        new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
        {
          button: 0,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
        },
      );
      zoomAnchor.dispatchEvent(openClick);

      expect(openClick.defaultPrevented).toBe(true);
      expect(previewDialog.hidden).toBe(false);
      expect(
        previewDialog.querySelector('.image-preview-caption')?.textContent,
      ).toBe('Mesh topology caption');

      const previewImg = previewDialog.querySelector(
        '.image-preview-stage img',
      ) as HTMLElement;
      expect(previewImg.getAttribute('src')).toBe(
        'https://cdn.example.com/mesh-full.png',
      );

      previewImg.dispatchEvent(new env.LinkedomEvent('error'));
      expect(previewImg.getAttribute('src')).toBe(
        'https://cdn.example.com/mesh-cached.png',
      );

      // Second error when offline fallback also fails must not loop
      previewImg.dispatchEvent(new env.LinkedomEvent('error'));
      expect(previewImg.getAttribute('src')).toBe(
        'https://cdn.example.com/mesh-cached.png',
      );

      // 4. Escape dismisses #image-preview without removing reader content and restores focus to zoomAnchor
      const escapeEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Escape' },
      );
      env.document.dispatchEvent(escapeEv);

      expect(escapeEv.defaultPrevented).toBe(true);
      expect(previewDialog.hidden).toBe(true);
      expect(env.results.querySelector('.article-body')).not.toBeNull();
      expect(env.document.activeElement).toBe(zoomAnchor);

      // 5. Image anchor linking to a non-image page previews inline image and renders Open link external anchor
      dashAnchor.focus();
      dashAnchor.dispatchEvent(
        Object.assign(
          new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
          {
            button: 0,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
          },
        ),
      );
      expect(previewDialog.hidden).toBe(false);
      expect(
        previewDialog
          .querySelector('.image-preview-stage img')
          ?.getAttribute('src'),
      ).toBe('https://cdn.example.com/mesh-dash.png');
      const extAction = previewDialog.querySelector(
        '.image-preview-link',
      ) as HTMLAnchorElement;
      expect(extAction.getAttribute('href')).toBe(
        'https://example.com/live-mesh',
      );
      expect(extAction.getAttribute('target')).toBe('_blank');

      const closeBtn = previewDialog.querySelector(
        '.image-preview-close',
      ) as HTMLButtonElement;
      closeBtn.click();
      expect(previewDialog.hidden).toBe(true);
      expect(env.document.activeElement).toBe(dashAnchor);

      // 6. Deduplicates article.image_url when first content image shares canonical key across CDN sizing params / <picture>
      const dedupedEnv = await bootOfflinePage({
        pathname: '/articles/offline-deduped-hero',
        articles: [
          {
            id: 'offline-deduped-hero',
            title: 'Deduplicated Offline Hero',
            url: 'https://example.com/posts/deduped',
            image_url:
              'https://cdn.example.com/lead-diagram.jpg?w=640&fit=crop',
            content:
              '<picture><source srcset="https://cdn.example.com/lead-diagram.webp 1600w" type="image/webp"><img src="https://cdn.example.com/lead-diagram.jpg?w=1280" alt="Lead diagram"></picture>',
            read: true,
          },
        ],
      });
      expect(dedupedEnv.results.querySelector('.article-hero')).toBeNull();
      expect(
        dedupedEnv.results.querySelector('img[alt="Lead diagram"]'),
      ).not.toBeNull();
    });

    it('traps Tab/Shift+Tab inside #image-preview, toggles inert on background siblings, and suppresses reader outline and speech shortcuts while open', async () => {
      const spokenTexts: string[] = [];
      const synth = {
        speaking: false,
        paused: false,
        speak: vi.fn((utterance: { text: string }) => {
          synth.speaking = true;
          synth.paused = false;
          spokenTexts.push(utterance.text);
        }),
        pause: vi.fn(() => {
          synth.paused = true;
        }),
        resume: vi.fn(() => {
          synth.paused = false;
        }),
        cancel: vi.fn(() => {
          synth.speaking = false;
          synth.paused = false;
        }),
        getVoices: vi.fn(() => []),
      };
      class MockUtterance {
        text: string;
        rate = 1;
        lang = '';
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text = '') {
          this.text = text;
        }
      }

      const env = await bootOfflinePage({
        pathname: '/articles/offline-preview-trap-1',
        windowExtras: {
          speechSynthesis: synth,
          SpeechSynthesisUtterance: MockUtterance,
        },
        articles: [
          {
            id: 'offline-preview-trap-1',
            title: 'Offline Focus Trap Diagrams',
            url: 'https://example.com/posts/trap',
            content: [
              '<h2>Topology Overview</h2>',
              '<figure><a id="trap-zoom" href="https://cdn.example.com/trap-full.png"><img src="https://cdn.example.com/trap-cached.png" alt="Trap topology"></a><figcaption>Trap caption</figcaption></figure>',
              '<h2>Live Telemetry</h2>',
              '<p><a id="trap-dashboard" href="https://example.com/live-trap"><img src="https://cdn.example.com/trap-dash.png" alt="Live trap"></a></p>',
              '<p><a id="trap-spec" href="https://example.com/trap-spec">Read trap spec</a></p>',
            ].join(''),
            read: true,
            saved: true,
          },
        ],
      });

      const zoomAnchor = env.results.querySelector(
        '#user-content-trap-zoom',
      ) as HTMLAnchorElement;
      const dashAnchor = env.results.querySelector(
        '#user-content-trap-dashboard',
      ) as HTMLAnchorElement;
      const specAnchor = env.results.querySelector(
        '#user-content-trap-spec',
      ) as HTMLAnchorElement;
      const previewDialog = env.document.getElementById(
        'image-preview',
      ) as HTMLElement;
      const primaryNav = env.document.querySelector(
        'main > nav',
      ) as HTMLElement;
      const reconnectBtn = env.document.getElementById(
        'reconnect',
      ) as HTMLElement;
      reconnectBtn.setAttribute('inert', '');

      // 1. Opening single-control preview sets inert on background siblings, traps Tab/Shift+Tab, and blocks reader shortcuts
      zoomAnchor.focus();
      zoomAnchor.dispatchEvent(
        Object.assign(
          new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
          {
            button: 0,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
          },
        ),
      );

      expect(previewDialog.hidden).toBe(false);
      expect(previewDialog.hasAttribute('inert')).toBe(false);
      expect(primaryNav.hasAttribute('inert')).toBe(true);
      expect(env.results.hasAttribute('inert')).toBe(true);
      expect(reconnectBtn.hasAttribute('inert')).toBe(true);

      const zoomCloseBtn = previewDialog.querySelector(
        '.image-preview-close',
      ) as HTMLButtonElement;
      expect(env.document.activeElement).toBe(zoomCloseBtn);

      const singleTab = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Tab', shiftKey: false },
      );
      env.document.dispatchEvent(singleTab);
      expect(singleTab.defaultPrevented).toBe(true);
      expect(env.document.activeElement).toBe(zoomCloseBtn);

      const singleShiftTab = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Tab', shiftKey: true },
      );
      env.document.dispatchEvent(singleShiftTab);
      expect(singleShiftTab.defaultPrevented).toBe(true);
      expect(env.document.activeElement).toBe(zoomCloseBtn);

      const outlineToggleBtn = env.results.querySelector(
        'nav[aria-label="Table of contents"] button',
      ) as HTMLButtonElement;
      expect(outlineToggleBtn.getAttribute('aria-expanded')).toBe('false');
      for (const shortcut of [
        { key: '[', shiftKey: false },
        { key: 'p', shiftKey: false },
        { key: 'P', shiftKey: true },
        { key: ',', shiftKey: false },
        { key: '.', shiftKey: false },
        { key: 'ArrowLeft', shiftKey: false },
        { key: 'ArrowRight', shiftKey: false },
      ]) {
        const shortcutEv = Object.assign(
          new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
          shortcut,
        );
        env.document.dispatchEvent(shortcutEv);
        expect(shortcutEv.defaultPrevented).toBe(false);
      }
      expect(outlineToggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(synth.speak).not.toHaveBeenCalled();
      expect(env.document.activeElement).toBe(zoomCloseBtn);

      // 2. Escape restores prior inert states and focus to opener
      const escapeEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Escape' },
      );
      env.document.dispatchEvent(escapeEv);
      expect(escapeEv.defaultPrevented).toBe(true);
      expect(previewDialog.hidden).toBe(true);
      expect(primaryNav.hasAttribute('inert')).toBe(false);
      expect(env.results.hasAttribute('inert')).toBe(false);
      expect(reconnectBtn.hasAttribute('inert')).toBe(true);
      expect(env.document.activeElement).toBe(zoomAnchor);

      // 3. Two-control preview wraps Tab/Shift+Tab between Close and Open link and recovers escaped focus
      dashAnchor.focus();
      dashAnchor.dispatchEvent(
        Object.assign(
          new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
          {
            button: 0,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
          },
        ),
      );
      expect(previewDialog.hidden).toBe(false);
      expect(primaryNav.hasAttribute('inert')).toBe(true);
      expect(env.results.hasAttribute('inert')).toBe(true);

      const closeBtn = previewDialog.querySelector(
        '.image-preview-close',
      ) as HTMLButtonElement;
      const extAction = previewDialog.querySelector(
        '.image-preview-link',
      ) as HTMLAnchorElement;
      expect(env.document.activeElement).toBe(closeBtn);

      const wrapBackEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Tab', shiftKey: true },
      );
      env.document.dispatchEvent(wrapBackEv);
      expect(wrapBackEv.defaultPrevented).toBe(true);
      expect(env.document.activeElement).toBe(extAction);

      const wrapForwardEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Tab', shiftKey: false },
      );
      env.document.dispatchEvent(wrapForwardEv);
      expect(wrapForwardEv.defaultPrevented).toBe(true);
      expect(env.document.activeElement).toBe(closeBtn);

      specAnchor.focus();
      const recoverFocusEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'Tab', shiftKey: false },
      );
      env.document.dispatchEvent(recoverFocusEv);
      expect(recoverFocusEv.defaultPrevented).toBe(true);
      expect(env.document.activeElement).toBe(closeBtn);

      closeBtn.click();
      expect(previewDialog.hidden).toBe(true);
      expect(primaryNav.hasAttribute('inert')).toBe(false);
      expect(env.results.hasAttribute('inert')).toBe(false);
      expect(reconnectBtn.hasAttribute('inert')).toBe(true);
      expect(env.document.activeElement).toBe(dashAnchor);

      // 4. Reader outline and speech shortcuts resume once #image-preview closes
      const outlineAfterCloseEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: '[', shiftKey: false },
      );
      env.document.dispatchEvent(outlineAfterCloseEv);
      expect(outlineAfterCloseEv.defaultPrevented).toBe(true);
      expect(outlineToggleBtn.getAttribute('aria-expanded')).toBe('true');

      const speechAfterCloseEv = Object.assign(
        new env.LinkedomEvent('keydown', { bubbles: true, cancelable: true }),
        { key: 'p', shiftKey: false },
      );
      env.document.dispatchEvent(speechAfterCloseEv);
      expect(speechAfterCloseEv.defaultPrevented).toBe(true);
      expect(synth.speak).toHaveBeenCalledTimes(1);
      expect(spokenTexts.length).toBe(1);
    });

    it('surfaces non-duplicate img[title] captions inline and in #image-preview in static/offline.js', async () => {
      const env = await bootOfflinePage({
        pathname: '/articles/offline-comic-title',
        articles: [
          {
            id: 'offline-comic-title',
            title: 'Standards',
            url: 'https://xkcd.com/927/',
            content: [
              '<p><a href="https://imgs.xkcd.com/comics/standards_2x.png"><img src="https://imgs.xkcd.com/comics/standards.png" alt="Standards" title="Fortunately, the charging one has been solved."></a></p>',
              '<figure><img src="https://example.com/dup.png" alt="Dup" title="Same caption"><figcaption>Same caption</figcaption></figure>',
              '<figure><a href="https://example.com/full.png"><img src="https://example.com/thumb.png" alt="Thumb" title="Bonus note"></a><figcaption>Panel 2</figcaption></figure>',
            ].join(''),
          },
        ],
      });

      const captions = Array.from(
        env.results.querySelectorAll<HTMLElement>(
          '[data-image-title-caption="true"]',
        ),
      );
      expect(captions.map((el) => el.textContent)).toEqual([
        'Fortunately, the charging one has been solved.',
        'Bonus note',
      ]);
      for (const captionEl of captions) {
        expect(captionEl.hasAttribute('data-tts-ignore')).toBe(true);
      }

      const anchors = Array.from(
        env.results.querySelectorAll<HTMLAnchorElement>(
          'a[data-image-link="true"]',
        ),
      );
      expect(anchors).toHaveLength(2);

      // Clicking the comic link prefers title over alt and sets title on preview img
      anchors[0].dispatchEvent(
        Object.assign(
          new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
          {
            button: 0,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
          },
        ),
      );
      const previewDialog = env.document.getElementById(
        'image-preview',
      ) as HTMLElement;
      expect(previewDialog.hidden).toBe(false);
      expect(
        previewDialog.querySelector('.image-preview-caption')?.textContent,
      ).toBe('Fortunately, the charging one has been solved.');
      expect(
        previewDialog
          .querySelector('.image-preview-stage img')
          ?.getAttribute('title'),
      ).toBe('Fortunately, the charging one has been solved.');

      // Clicking the figure image link combines figcaption and distinct title
      anchors[1].dispatchEvent(
        Object.assign(
          new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
          {
            button: 0,
            metaKey: false,
            ctrlKey: false,
            shiftKey: false,
            altKey: false,
          },
        ),
      );
      expect(
        previewDialog.querySelector('.image-preview-caption')?.textContent,
      ).toBe('Panel 2 — Bonus note');
    });

    it('renders non-empty cached article.note safely as read-only text in static/offline.js and omits empty notes', async () => {
      const withNoteEnv = await bootOfflinePage({
        pathname: '/articles/offline-note-article',
        articles: [
          {
            id: 'offline-note-article',
            title: 'Offline Note Story',
            url: 'https://example.com/offline-note',
            content: '<p>Cached article body.</p>',
            note: 'Line 1\n<img src=x onerror=alert(1)>',
            note_updated_at: '2026-05-10T12:00:00.000Z',
          },
        ],
      });

      const noteSection = withNoteEnv.results.querySelector<HTMLElement>(
        '[data-offline-article-note="true"]',
      );
      expect(noteSection).not.toBeNull();
      expect(noteSection?.getAttribute('aria-label')).toBe('Article note');
      expect(noteSection?.querySelector('img')).toBeNull();
      expect(noteSection?.querySelector('p')?.textContent).toBe(
        'Line 1\n<img src=x onerror=alert(1)>',
      );

      const withoutNoteEnv = await bootOfflinePage({
        pathname: '/articles/offline-empty-note',
        articles: [
          {
            id: 'offline-empty-note',
            title: 'Offline Empty Note Story',
            url: 'https://example.com/offline-empty-note',
            content: '<p>Cached article body.</p>',
            note: '   ',
          },
        ],
      });

      expect(
        withoutNoteEnv.results.querySelector(
          '[data-offline-article-note="true"]',
        ),
      ).toBeNull();
    });

    it('prefers cached AI digest records over newer non-AI fallback digests', async () => {
      const env = await bootOfflinePage({
        pathname: '/digest',
        digests: [
          {
            id: 'fallback-newer',
            updatedAt: 5000,
            payload: {
              aiGenerated: false,
              synthesisStatus: 'fallback',
              headline: 'Fallback Deterministic Digest',
              summary: 'Fallback summary',
            },
          },
          {
            id: 'ai-older',
            updatedAt: 2000,
            payload: {
              aiGenerated: true,
              synthesisStatus: 'ai',
              briefing: {
                headline: 'Synthesized AI Briefing',
                summary: 'Rich offline AI briefing summary',
              },
            },
          },
        ],
      });

      expect(env.heading.textContent).toBe('Synthesized AI Briefing');
      expect(env.results.textContent).toContain(
        'Rich offline AI briefing summary',
      );
    });

    it('matches category: and is:unread saved-search operators on /search in static/offline.js', async () => {
      const env = await bootOfflinePage({
        pathname: '/search',
        search: '?q=category%3A%22Engineering+%26+Infra%22+is%3Aunread',
        articles: [
          {
            id: 'eng-unread',
            title: 'Distributed Consensus Notes',
            feed_category: 'Engineering & Infra',
            read: false,
            offline_rank_score: 20,
          },
          {
            id: 'eng-read',
            title: 'Already Read Infra Post',
            feed_category: 'Engineering & Infra',
            read: true,
            offline_rank_score: 15,
          },
          {
            id: 'design-unread',
            title: 'Typography Systems',
            feed_category: 'Design',
            read: false,
            offline_rank_score: 10,
          },
        ],
      });

      const cards = env.results.querySelectorAll('article');
      expect(cards.length).toBe(1);
      expect(cards[0].getAttribute('data-article-id')).toBe('eng-unread');
    });

    it('enforces strict is: validation, last-recognized-state-wins, pure hide_on_open read visibility, and read-order sorting on /search in static/offline.js', async () => {
      const env = await bootOfflinePage({
        pathname: '/search',
        search: '?q=is%3Aunread+is%3Aread',
        articles: [
          {
            id: 'unread-1',
            title: 'Unread Systems Story',
            read: false,
            offline_rank_score: 50,
          },
          {
            id: 'read-older',
            title: 'Older Read Story',
            read: true,
            read_at: 1_000,
            offline_rank_score: 90,
          },
          {
            id: 'read-hide-on-open',
            title: 'Newer Hide On Open Read Story',
            read: true,
            read_at: 5_000,
            hidden: true,
            hide_on_open: true,
            hide_reason: 'hide_on_open',
            offline_rank_score: 10,
          },
          {
            id: 'saved-paused',
            title: 'Saved Paused Feed Story',
            read: false,
            saved: true,
            feed_enabled: 0,
            offline_rank_score: 30,
          },
          {
            id: 'manual-hidden',
            title: 'Manually Hidden Story',
            read: true,
            read_at: 9_000,
            hidden: true,
            hide_reason: 'manual_hide',
            offline_rank_score: 40,
          },
          {
            id: 'rejected-item',
            title: 'Rejected Story',
            read: false,
            rejected: true,
            offline_rank_score: 20,
          },
        ],
      });

      // Last recognized state wins (`is:unread is:read` -> `read`), includes pure hide_on_open reads,
      // excludes manual_hide, and orders by read_at DESC rather than offline_rank_score
      expect(
        Array.from(env.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['read-hide-on-open', 'read-older']);
      expect(env.status.textContent).toBe('2 cached matches');

      vi.useFakeTimers();
      try {
        // Comma-joined `is:unread,saved` resolves to last recognized state (`saved`), including paused feeds
        env.query.value = 'is:unread,saved';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['saved-paused']);

        // `-is:hidden` excludes pure hide_on_open hidden stories as well (filter-only defaults to recent)
        env.query.value = '-is:hidden';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['unread-1', 'read-older']);

        // `is:hidden` and `is:rejected` target recovery scopes explicitly (filter-only defaults to recent)
        env.query.value = 'is:hidden';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['read-hide-on-open', 'manual-hidden']);

        env.query.value = 'is:rejected';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['rejected-item']);

        // Strict unsupported or empty `is:` / `-is:` / `NOT is:` tokens surface errors instead of matching or dropping
        for (const [invalidQuery, expectedMessage] of [
          ['is:starred', 'Unsupported is:starred filter'],
          ['is:unread,unknown', 'Unsupported is:unknown filter'],
          ['is:', 'is requires a value'],
          ['-is:saved', 'Unsupported -is:saved filter'],
          ['NOT is:saved', 'Unsupported -is:saved filter'],
        ] as const) {
          env.query.value = invalidQuery;
          env.query.dispatchEvent(new env.LinkedomEvent('input'));
          vi.advanceTimersByTime(150);
          expect(env.results.querySelectorAll('article').length).toBe(0);
          expect(env.status.textContent).toBe(expectedMessage);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('matches has:, -has:, NOT has:, and minutes: filters and surfaces validation errors on /search in static/offline.js', async () => {
      const now = 1_750_000_000_000;
      const env = await bootOfflinePage({
        pathname: '/search',
        search: '?q=has%3Aaudio+minutes%3A%3C10',
        articles: [
          {
            id: 'pod-short',
            url: 'https://example.com/pod-short',
            title: 'Short podcast episode',
            enclosure_kind: 'audio',
            comments_url: 'https://news.ycombinator.com/item?id=1',
            note: 'Great guest interview',
            reading_time_minutes: 5,
            published_at: now - 1_000,
          },
          {
            id: 'vid-medium',
            url: 'https://example.com/vid-medium',
            title: 'Medium video talk',
            enclosure_kind: 'video',
            comments_url: '   ',
            note: '',
            reading_time_minutes: 10,
            published_at: now - 2_000,
          },
          {
            id: 'long-essay',
            url: 'https://example.com/long-essay',
            title: 'Deep dive essay',
            enclosure_kind: null,
            comments_url: null,
            note: '   ',
            reading_time_minutes: 35,
            published_at: now - 3_000,
          },
          {
            id: 'no-rt',
            url: 'https://example.com/no-rt',
            title: 'Link post without reading time',
            enclosure_kind: null,
            comments_url: 'https://example.com/discuss',
            note: null,
            reading_time_minutes: null,
            published_at: now - 4_000,
          },
          {
            id: 'zero-rt',
            url: 'https://example.com/zero-rt',
            title: 'Zero reading time post',
            enclosure_kind: null,
            comments_url: null,
            note: null,
            reading_time_minutes: 0,
            published_at: now - 5_000,
          },
          {
            id: 'frac-rt',
            url: 'https://example.com/frac-rt',
            title: 'Fractional reading time post',
            enclosure_kind: null,
            comments_url: null,
            note: null,
            reading_time_minutes: 4.5,
            published_at: now - 6_000,
          },
        ],
      });

      const getMatchedIds = () =>
        Array.from(env.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        );

      expect(getMatchedIds()).toEqual(['pod-short']);
      expect(env.status.textContent).toBe('1 cached match');

      vi.useFakeTimers();
      try {
        const runQuery = (q: string) => {
          env.query.value = q;
          env.query.dispatchEvent(new env.LinkedomEvent('input'));
          vi.advanceTimersByTime(150);
        };

        for (const [queryText, expectedIds] of [
          ['has:audio', ['pod-short']],
          ['has:AUDIO has:audio', ['pod-short']],
          ['has:video', ['vid-medium']],
          [
            '-has:video',
            ['pod-short', 'long-essay', 'no-rt', 'zero-rt', 'frac-rt'],
          ],
          [
            'NOT has:audio',
            ['vid-medium', 'long-essay', 'no-rt', 'zero-rt', 'frac-rt'],
          ],
          ['has:comments', ['pod-short', 'no-rt']],
          ['-has:comments', ['vid-medium', 'long-essay', 'zero-rt', 'frac-rt']],
          ['has:notes', ['pod-short']],
          [
            '-has:notes',
            ['vid-medium', 'long-essay', 'no-rt', 'zero-rt', 'frac-rt'],
          ],
          // Highlights are not cached in IndexedDB: exclude conservatively for both positive and negative queries
          ['has:highlights', []],
          ['-has:highlights', []],
          ['NOT has:highlights', []],
          // minutes: comparators and ranges exclude null, 0, and non-integer reading_time_minutes
          ['minutes:<10', ['pod-short']],
          ['minutes:<=10', ['pod-short', 'vid-medium']],
          ['minutes:10', ['vid-medium']],
          ['minutes:5..15', ['pod-short', 'vid-medium']],
          ['minutes:>10', ['long-essay']],
          ['minutes:>=10', ['vid-medium', 'long-essay']],
          ['minutes:>=5 minutes:<=10', ['pod-short', 'vid-medium']],
        ] as const) {
          runQuery(queryText);
          expect(getMatchedIds(), queryText).toEqual([...expectedIds]);
          expect(env.status.textContent, queryText).toBe(
            `${expectedIds.length} cached ${expectedIds.length === 1 ? 'match' : 'matches'}`,
          );
        }

        for (const [invalidQuery, expectedMessage] of [
          ['has:', 'has requires a value'],
          ['has:"   "', 'has requires a value'],
          ['has:images', 'Unsupported has:images filter'],
          ['-has:images', 'Unsupported -has:images filter'],
          ['NOT has:images', 'Unsupported -has:images filter'],
          ['minutes:', 'minutes requires a value'],
          ['minutes:"   "', 'minutes requires a value'],
          ['-minutes:5', 'minutes filter does not support negation'],
          ['NOT minutes:5', 'minutes filter does not support negation'],
          ['minutes:0', 'minutes must be a positive integer greater than 0'],
          ['minutes:<0', 'minutes must be a positive integer greater than 0'],
          ['minutes:0..5', 'minutes must be a positive integer greater than 0'],
          [
            'minutes:abc',
            'minutes must be a positive integer, comparison (<, <=, >, >=), or range (N..M)',
          ],
          [
            'minutes:10..5',
            'minutes range 10..5 is inverted; minimum must be <= maximum',
          ],
        ] as const) {
          runQuery(invalidQuery);
          expect(
            env.results.querySelectorAll('article').length,
            invalidQuery,
          ).toBe(0);
          expect(env.status.textContent, invalidQuery).toBe(expectedMessage);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('handles standalone rejected articles and preserves/clears hide_reason in static/offline.js', async () => {
      // Standalone rejected=true, thumbs_down=false, hidden=false must be excluded from / and shown on /recovery with Restore
      const feedEnv = await bootOfflinePage({
        pathname: '/',
        articles: [
          {
            id: 'rej-only',
            title: 'Standalone Rejected Story',
            hidden: false,
            thumbs_down: false,
            rejected: true,
            hide_reason: 'rejected',
            offline_rank_score: 50,
          },
          {
            id: 'visible-ok',
            title: 'Visible Feed Story',
            hidden: false,
            thumbs_down: false,
            rejected: false,
            offline_rank_score: 10,
          },
        ],
      });

      const feedCards = feedEnv.results.querySelectorAll('article');
      expect(feedCards.length).toBe(1);
      expect(feedCards[0].getAttribute('data-article-id')).toBe('visible-ok');

      // Hiding visible-ok sets hide_reason = 'manual_hide'
      const hideVisibleBtn = feedCards[0].querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(hideVisibleBtn.textContent).toBe('Hide');
      hideVisibleBtn.click();
      await feedEnv.flush();
      expect(feedEnv.articleStore.get('admin\u0000visible-ok')).toMatchObject({
        hidden: true,
        hide_reason: 'manual_hide',
      });

      // On /recovery, standalone rejected=true appears with Restore and clears rejected + hide_reason when restored
      const recEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: [
          {
            id: 'rej-only',
            title: 'Standalone Rejected Story',
            hidden: false,
            thumbs_down: false,
            rejected: true,
            hide_reason: 'rejected',
            offline_rank_score: 50,
          },
        ],
      });

      const recCards = recEnv.results.querySelectorAll('article');
      expect(recCards.length).toBe(1);
      const restoreBtn = recCards[0].querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;
      expect(restoreBtn.textContent).toBe('Restore');
      restoreBtn.click();
      await recEnv.flush();

      expect(recEnv.articleStore.get('admin\u0000rej-only')).toMatchObject({
        hidden: false,
        thumbs_down: false,
        rejected: false,
        hide_reason: null,
      });
      expect(recEnv.results.querySelectorAll('article').length).toBe(0);
    });

    it('renders stored archive-upgraded full text at offline /articles/<id>?mode=archive and links from offline /digest without losing fragment focus', async () => {
      const archivedArticle = {
        id: 'art-offline-archive',
        title: 'Archived Offline Investigation',
        url: 'https://publisher.example.com/paywalled/story',
        read: true,
        saved: true,
        summary: 'Short paywall teaser.',
        content: [
          '<h2 id="findings">Key Findings</h2>',
          '<p>Archived full-text body with inline diagram <img src="https://publisher.example.com/chart.png" alt="Throughput chart"> and footnote <a id="cite-arch" href="#fn-arch">[1]</a>.</p>',
          '<p><a id="fn-arch"></a>Footnote body on stored archive snapshot.</p>',
        ].join(''),
      };

      const digestEnv = await bootOfflinePage({
        pathname: '/digest',
        articles: [archivedArticle],
        digests: [
          {
            id: 'digest-ai-1',
            updatedAt: 4000,
            payload: {
              aiGenerated: true,
              synthesisStatus: 'ai',
              briefing: {
                headline: 'Offline Weekly Briefing',
                summary: 'AI briefing referencing stored archive story.',
                sections: [
                  {
                    title: 'Systems',
                    items: [
                      {
                        articleId: 'art-offline-archive',
                        title: 'Archived Offline Investigation',
                        summary: 'Preserved AI summary for archived item.',
                      },
                    ],
                  },
                ],
              },
            },
          },
        ],
      });
      expect(digestEnv.heading.textContent).toBe('Offline Weekly Briefing');
      expect(digestEnv.results.textContent).toContain(
        'AI briefing referencing stored archive story.',
      );

      const readerEnv = await bootOfflinePage({
        pathname: '/articles/art-offline-archive',
        search: '?mode=archive&from=%2Fdigest',
        hash: '#findings',
        articles: [archivedArticle],
      });

      expect(readerEnv.heading.textContent).toBe(
        'Archived Offline Investigation',
      );
      expect(readerEnv.results.textContent).toContain(
        'Archived full-text body with inline diagram',
      );
      expect(readerEnv.results.textContent).not.toContain(
        'Short paywall teaser.',
      );
      expect(readerEnv.scrolledIds).toEqual(['user-content-findings']);
      const findingsHeading = readerEnv.results.querySelector(
        '#user-content-findings',
      ) as HTMLElement;
      expect(readerEnv.document.activeElement).toBe(findingsHeading);
      expect(findingsHeading.getAttribute('tabindex')).toBe('-1');

      const citeLink = readerEnv.results.querySelector(
        '#user-content-cite-arch',
      ) as HTMLAnchorElement;
      const clickEvt = new readerEnv.LinkedomEvent('click', {
        bubbles: true,
        cancelable: true,
      }) as Event & { button: number };
      Object.defineProperty(clickEvt, 'button', { value: 0 });
      citeLink.dispatchEvent(clickEvt);

      const fnAnchor = readerEnv.results.querySelector(
        '#user-content-fn-arch',
      ) as HTMLElement;
      const fnParagraph = fnAnchor.parentElement as HTMLElement;
      expect(clickEvt.defaultPrevented).toBe(true);
      expect(readerEnv.document.activeElement).toBe(fnParagraph);
      expect(fnParagraph.getAttribute('tabindex')).toBe('-1');
      expect(fnParagraph.textContent).toContain(
        'Footnote body on stored archive snapshot.',
      );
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
      expect(unsaveBtn).toBe(saveBtn);
      expect(unsaveBtn.textContent).toBe('Unsave');
      expect(env.document.activeElement).toBe(unsaveBtn);
      expect(env.scrolledIds).toEqual([]);
    });

    it('updates reader action bar in place during active speech without canceling TTS, losing highlights, or breaking Hide/Restore toggles', async () => {
      const utterances: Array<{
        text: string;
        onend: (() => void) | null;
        onerror: (() => void) | null;
      }> = [];
      let synthPaused = false;
      const synth = {
        get paused() {
          return synthPaused;
        },
        getVoices: () => [
          {
            name: 'Alex',
            voiceURI: 'alex-en-us',
            lang: 'en-US',
            localService: true,
            default: true,
          },
        ],
        cancel: vi.fn(() => {
          synthPaused = false;
        }),
        pause: vi.fn(() => {
          synthPaused = true;
        }),
        resume: vi.fn(() => {
          synthPaused = false;
        }),
        speak: vi.fn((u) => {
          synthPaused = false;
          utterances.push(u);
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      class MockUtterance {
        text: string;
        rate = 1;
        lang = '';
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text = '') {
          this.text = text;
        }
      }

      const env = await bootOfflinePage({
        pathname: '/articles/speech-triage-1',
        onLine: false,
        windowExtras: {
          speechSynthesis: synth,
          SpeechSynthesisUtterance: MockUtterance,
        },
        articles: [
          {
            id: 'speech-triage-1',
            title: 'Listening While Triaging',
            read: true,
            saved: false,
            hidden: false,
            content:
              '<p id="sp-1">First spoken paragraph stays highlighted during triage.</p><p id="sp-2">Second paragraph follows smoothly.</p>',
          },
        ],
      });

      const listenBtn = env.results.querySelector(
        '[data-offline-speech-toggle]',
      ) as HTMLButtonElement;
      expect(listenBtn).not.toBeNull();
      listenBtn.click();

      expect(synth.speak).toHaveBeenCalledTimes(1);
      // Advance past title block (index 0) to the first paragraph inside #results
      utterances[0]?.onend?.();
      expect(synth.speak).toHaveBeenCalledTimes(2);
      const highlightedParagraph = env.results.querySelector(
        '[data-tts-active="true"]',
      ) as HTMLElement;
      expect(highlightedParagraph).not.toBeNull();
      expect(highlightedParagraph.textContent).toContain(
        'First spoken paragraph',
      );
      synth.cancel.mockClear();

      const readBtn = env.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      const saveBtn = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      const hideBtn = env.results.querySelector(
        'button[data-action="hide"]',
      ) as HTMLButtonElement;

      // 1. Save updates in place without canceling speech
      saveBtn.focus();
      saveBtn.click();
      await env.flush();

      expect(synth.cancel).not.toHaveBeenCalled();
      expect(saveBtn.textContent).toBe('Unsave');
      expect(env.document.activeElement).toBe(saveBtn);
      expect(env.results.querySelector('[data-tts-active="true"]')).toBe(
        highlightedParagraph,
      );

      // 2. Mark unread updates in place without canceling speech
      readBtn.focus();
      readBtn.click();
      await env.flush();

      expect(synth.cancel).not.toHaveBeenCalled();
      expect(readBtn.textContent).toBe('Mark read');
      expect(env.document.activeElement).toBe(readBtn);

      // 3. Repeated Hide -> Restore -> Hide recomputes canRestore dynamically on the same button
      hideBtn.focus();
      hideBtn.click();
      await env.flush();
      expect(hideBtn.textContent).toBe('Restore');
      expect(env.document.activeElement).toBe(hideBtn);
      expect(
        env.articleStore.get('admin\u0000speech-triage-1')?.hide_reason,
      ).toBe('manual_hide');

      hideBtn.click();
      await env.flush();
      expect(hideBtn.textContent).toBe('Hide');
      expect(env.document.activeElement).toBe(hideBtn);
      expect(
        env.articleStore.get('admin\u0000speech-triage-1')?.hide_reason,
      ).toBeNull();

      hideBtn.click();
      await env.flush();
      expect(hideBtn.textContent).toBe('Restore');
      expect(env.document.activeElement).toBe(hideBtn);
      expect(synth.cancel).not.toHaveBeenCalled();
      expect(env.results.querySelector('[data-tts-active="true"]')).toBe(
        highlightedParagraph,
      );
      expect(
        Array.from(env.outboxStore.values())
          .map((item) => item.type)
          .sort(),
      ).toEqual(['hide', 'restore', 'save', 'unread']);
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

    it('renders crawled IndexedDB bodies in static/offline.js with the same normalization and external_url base resolution as online renderContent (#160)', async () => {
      const { renderContent } = await import('#lib/utils/format.ts');
      const { resolveArticlePrimaryExternalUrl } =
        await import('#lib/utils/article-links.ts');

      const crawledHtml = [
        '<section><h2 id="intro">Deep Dive</h2>',
        '<p>Compare <code>Vec&lt;T&gt;</code> and <a href="./appendix">Appendix</a> plus <a href="https://www.publisher.example/posts/rust-generics/?utm_source=hn#fn1">[1]</a> and <a href="mailto:author@publisher.example">Email</a>.</p>',
        '<p><a href="./chart-full.png"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="./chart.png" srcset="./chart-1x.png 1x, ./chart-2x.png 2x" alt="Throughput chart" /></a></p>',
        '<dialog open><p>Callout note</p></dialog>',
        '<svg><text>Ignored vector text</text></svg><button>Subscribe</button>',
        '<table><tr><th id="col-metric">Metric</th></tr><tr><td headers="col-metric">p99</td></tr></table>',
        '<ol><li id="fn1">Footnote one</li></ol></section>',
      ].join('');

      const articleRecord = {
        id: 'art-crawled-parity',
        url: 'https://news.ycombinator.com/item?id=777',
        external_url: 'https://publisher.example/posts/rust-generics/',
        title: 'Rust Generics Deep Dive',
        body_origin: 'crawled',
        content: crawledHtml,
        read: true,
        saved: true,
      };

      const onlineRendered = renderContent(
        articleRecord.content,
        resolveArticlePrimaryExternalUrl(articleRecord) || articleRecord.url,
      );

      const env = await bootOfflinePage({
        pathname: '/articles/art-crawled-parity',
        hash: '#fn1',
        articles: [articleRecord],
      });

      const offlineBody = env.results.querySelector('.article-body')!;
      expect(offlineBody).toBeTruthy();

      // <section> and <dialog open> unwrap, <svg> and <button> are dropped cleanly
      expect(offlineBody.querySelector('section')).toBeNull();
      expect(offlineBody.querySelector('dialog')).toBeNull();
      expect(offlineBody.querySelector('svg')).toBeNull();
      expect(offlineBody.querySelector('button')).toBeNull();
      expect(offlineBody.textContent).toContain('Callout note');
      expect(offlineBody.textContent).not.toContain('Ignored vector text');
      expect(offlineBody.textContent).not.toContain('Subscribe');

      // Code generics, external_url relative links, same-doc #fragment rewrite, mailto, lazy image + srcset, image-link aria-label, and table headers match online renderContent
      expect(offlineBody.querySelector('code')?.textContent).toBe('Vec<T>');
      expect(onlineRendered).toContain('<code>Vec&lt;T&gt;</code>');

      const links = Array.from(offlineBody.querySelectorAll('a'));
      expect(links.map((a) => a.getAttribute('href'))).toEqual([
        'https://publisher.example/posts/rust-generics/appendix',
        '#user-content-fn1',
        'mailto:author@publisher.example',
        'https://publisher.example/posts/rust-generics/chart-full.png',
      ]);
      for (const expectedHref of [
        'href="https://publisher.example/posts/rust-generics/appendix"',
        'href="#user-content-fn1"',
        'href="mailto:author@publisher.example"',
        'href="https://publisher.example/posts/rust-generics/chart-full.png"',
      ]) {
        expect(onlineRendered).toContain(expectedHref);
      }

      const imageLink = links[3]!;
      expect(imageLink.getAttribute('aria-label')).toBe('Throughput chart');
      expect(imageLink.getAttribute('data-image-link')).toBe('true');

      const img = offlineBody.querySelector('img')!;
      expect(img.getAttribute('src')).toBe(
        'https://publisher.example/posts/rust-generics/chart.png',
      );
      expect(img.getAttribute('srcset')).toBe(
        'https://publisher.example/posts/rust-generics/chart-1x.png 1x, https://publisher.example/posts/rust-generics/chart-2x.png 2x',
      );
      expect(offlineBody.querySelector('td')?.getAttribute('headers')).toBe(
        'user-content-col-metric',
      );
      expect(env.scrolledIds).toContain('user-content-fn1');

      // Plain-text / inline-code payload with angle-bracket generics preserves <T> instead of treating it as HTML
      const codeLiteralEnv = await bootOfflinePage({
        pathname: '/articles/art-code-literal',
        articles: [
          {
            id: 'art-code-literal',
            title: 'Plain Text Generics',
            content: 'Use `Vec<T>` and `Option<String>` safely.',
            summary: '',
            read: true,
          },
        ],
      });
      const literalBody =
        codeLiteralEnv.results.querySelector('.article-body')!;
      expect(literalBody.textContent).toBe(
        'Use Vec<T> and Option<String> safely.',
      );
      expect(
        Array.from(literalBody.querySelectorAll('code')).map(
          (el) => el.textContent,
        ),
      ).toEqual(['Vec<T>', 'Option<String>']);
    });

    it('reconciles renamed category digests and outbox hides on /digest and renders paused-feed archives on /feeds/<id> in static/offline.js', async () => {
      const digestEnv = await bootOfflinePage({
        pathname: '/digest',
        search: '?category=Tech',
        articles: [
          {
            id: 'art-visible',
            feed_id: 'feed-tech',
            feed_title: 'Tech Feed',
            feed_category: 'Tech',
            title: 'Visible Tech Story',
            url: 'https://tech.example/visible',
            read: false,
          },
          {
            id: 'art-outbox-hidden',
            feed_id: 'feed-tech',
            feed_title: 'Tech Feed',
            feed_category: 'Tech',
            title: 'Outbox Hidden Tech Story',
            url: 'https://tech.example/hidden',
            read: false,
          },
        ],
        outbox: [
          {
            id: 'mut-hide-1',
            scope: 'admin',
            articleId: 'art-outbox-hidden',
            dedupeKey: 'art-outbox-hidden:hide',
            type: 'hide',
            createdAt: 1000,
          },
        ],
        digests: [
          {
            id: 'briefing-cat-Tech-7',
            updatedAt: 5000,
            payload: {
              aiGenerated: true,
              synthesisStatus: 'ai',
              windowDays: 7,
              category: 'Tech',
              briefing: {
                headline: 'Tech Category Briefing',
                summary: 'Renamed folder briefing',
                topSignal: [
                  {
                    article: {
                      id: 'art-outbox-hidden',
                      title: 'Outbox Hidden Tech Story',
                      url: 'https://tech.example/hidden',
                      feed_title: 'Tech Feed',
                    },
                    reason: 'Should be filtered out by outbox hide',
                  },
                  {
                    article: {
                      id: 'art-visible',
                      title: 'Visible Tech Story',
                      url: 'https://tech.example/visible',
                      feed_title: 'Tech Feed',
                    },
                    reason: 'Stays visible',
                  },
                ],
              },
              themes: [
                {
                  name: 'Systems',
                  summary: 'Theme summary',
                  articles: [
                    {
                      id: 'art-outbox-hidden',
                      title: 'Outbox Hidden Tech Story',
                      url: 'https://tech.example/hidden',
                    },
                    {
                      id: 'art-visible',
                      title: 'Visible Tech Story',
                      url: 'https://tech.example/visible',
                    },
                  ],
                },
              ],
              allArticles: [
                {
                  id: 'art-outbox-hidden',
                  title: 'Outbox Hidden Tech Story',
                  url: 'https://tech.example/hidden',
                },
                {
                  id: 'art-visible',
                  title: 'Visible Tech Story',
                  url: 'https://tech.example/visible',
                },
              ],
            },
          },
        ],
      });

      expect(digestEnv.heading.textContent).toBe('Tech Category Briefing');
      expect(digestEnv.results.textContent).toContain('Visible Tech Story');
      // The offline briefing keeps hidden stories visible with a Hidden badge
      // and a Restore control instead of dropping them.
      expect(digestEnv.results.textContent).toContain(
        'Outbox Hidden Tech Story',
      );
      expect(digestEnv.results.textContent).toContain('Hidden');
      expect(digestEnv.results.textContent).toContain('Restore');

      const pausedFeedEnv = await bootOfflinePage({
        pathname: '/feeds/feed-paused',
        articles: [
          {
            id: 'paused-story-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Cached Paused Story',
            url: 'https://paused.example/1',
            read: false,
            hidden: false,
          },
          {
            id: 'paused-hidden-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Hidden Paused Story',
            url: 'https://paused.example/2',
            read: false,
            hidden: true,
          },
        ],
      });

      expect(
        Array.from(pausedFeedEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['paused-story-1']);

      const pausedShowHiddenEnv = await bootOfflinePage({
        pathname: '/feeds/feed-paused',
        search: '?showHidden=1',
        articles: [
          {
            id: 'paused-story-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Cached Paused Story',
            url: 'https://paused.example/1',
            read: false,
            hidden: false,
          },
          {
            id: 'paused-auto-hidden-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Auto-Hidden Paused Story',
            url: 'https://paused.example/2',
            read: false,
            hidden: true,
            hide_reason: 'preference_model',
          },
          {
            id: 'paused-manual-hidden-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Manual Hidden Paused Story',
            url: 'https://paused.example/3',
            read: false,
            hidden: true,
            hide_reason: 'manual_hide',
          },
          {
            id: 'paused-hide-on-open-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Hide On Open Paused Story',
            url: 'https://paused.example/4',
            read: false,
            hidden: true,
            hide_on_open: true,
            hide_reason: 'hide_on_open',
          },
          {
            id: 'paused-rejected-1',
            feed_id: 'feed-paused',
            feed_title: 'Paused Feed',
            feed_enabled: 0,
            title: 'Rejected Paused Story',
            url: 'https://paused.example/5',
            read: false,
            hidden: true,
            rejected: true,
            thumbs_down: true,
            hide_reason: 'preference_model',
          },
        ],
      });

      expect(
        Array.from(pausedShowHiddenEnv.results.querySelectorAll('article'))
          .map((el) => el.getAttribute('data-article-id'))
          .sort(),
      ).toEqual(['paused-auto-hidden-1']);
    });
    it('preserves keyboard focus across connection transitions while draining queued actions in FIFO order', async () => {
      const replayedOrder: string[] = [];
      const replayedPayloads: Array<Record<string, unknown>> = [];
      const env = await bootOfflinePage({
        pathname: '/search',
        onLine: false,
        articles: [
          { id: 'story-a', title: 'Alpha Systems', offline_rank_score: 20 },
          { id: 'story-b', title: 'Beta Networks', offline_rank_score: 10 },
        ],
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body || '{}')) as {
            articleId: string;
            type: string;
            hideOnOpen?: boolean;
          };
          replayedOrder.push(`${body.articleId}:${body.type}`);
          replayedPayloads.push(body);
          return Response.json({ success: true });
        },
      });

      const firstRead = env.results
        .querySelectorAll('article')[0]
        .querySelector('button[data-action="read"]') as HTMLButtonElement;
      firstRead.focus();
      firstRead.click();
      await env.flush();

      const secondSave = env.results
        .querySelectorAll('article')[1]
        .querySelector('button[data-action="save"]') as HTMLButtonElement;
      secondSave.focus();
      secondSave.click();
      await env.flush();

      // Seed a queued open mutation with hideOnOpen captured from the online shell
      env.outboxStore.set('offline-mutation-open-c', {
        id: 'offline-mutation-open-c',
        idempotencyKey: 'story-c:shared-open-uuid',
        scope: 'admin',
        articleId: 'story-c',
        type: 'open',
        hideOnOpen: true,
        dedupeKey: 'story-c:open',
        sequence: 3,
        queuedAt: Date.now(),
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      });

      const activeSaveAfterQueue = env.results
        .querySelectorAll('article')[1]
        .querySelector('button[data-action="save"]') as HTMLButtonElement;
      expect(env.document.activeElement).toBe(activeSaveAfterQueue);
      expect(env.outboxStore.size).toBe(3);

      // Reconnecting reveals #reconnect and replays the outbox in FIFO order WITHOUT destroying focus
      env.fakeNavigator.onLine = true;
      env.fakeWindow.dispatch('online');
      await env.flush();
      await env.flush();

      expect(env.reconnect.hidden).toBe(false);
      expect(replayedOrder).toEqual([
        'story-a:read',
        'story-b:save',
        'story-c:open',
      ]);
      expect(replayedPayloads[2]).toMatchObject({
        articleId: 'story-c',
        type: 'open',
        hideOnOpen: true,
      });
      expect(env.outboxStore.size).toBe(0);
      expect(env.document.activeElement).toBe(activeSaveAfterQueue);
      expect(env.document.getElementById('status')?.textContent).toContain(
        '3 offline actions synced.',
      );

      // Booting /search while online with an empty outbox keeps the match count status intact
      const idleSearchEnv = await bootOfflinePage({
        pathname: '/search',
        onLine: true,
        articles: [{ id: 'story-c', title: 'Cached Search Entry' }],
      });
      expect(idleSearchEnv.document.getElementById('status')?.textContent).toBe(
        '1 cached match',
      );
    });

    it('attaches CSRF header, retries once on 403 CSRF rotation, halts FIFO on head-of-line 401, and replays after sign-in', async () => {
      let signedIn = false;
      const seenCalls: Array<{
        articleId: string;
        type: string;
        csrfHeader: string | null;
        idempotencyKey: string | null;
      }> = [];

      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        cookie: 'feed-me-maybe-csrf=stale-csrf-token',
        articles: [
          { id: 'fifo-1', title: 'First Queued', offline_rank_score: 30 },
          { id: 'fifo-2', title: 'Second Queued', offline_rank_score: 20 },
          { id: 'fifo-3', title: 'Third Queued', offline_rank_score: 10 },
        ],
        fetchImpl: async (_input, init) => {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body || '{}')) as {
            articleId: string;
            type: string;
          };
          const csrfHeader = headers.get('x-csrf-token');
          seenCalls.push({
            articleId: body.articleId,
            type: body.type,
            csrfHeader,
            idempotencyKey: headers.get('X-Offline-Idempotency-Key'),
          });
          if (!signedIn) {
            return new Response('Unauthorized', { status: 401 });
          }
          if (csrfHeader === 'stale-csrf-token') {
            env.setCookie('feed-me-maybe-csrf=rotated-csrf-token');
            return new Response('CSRF token mismatch', { status: 403 });
          }
          return Response.json({ success: true });
        },
      });

      const cards = env.results.querySelectorAll('article');
      (
        cards[0].querySelector(
          'button[data-action="read"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();
      (
        cards[1].querySelector(
          'button[data-action="save"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();
      expect(env.outboxStore.size).toBe(2);

      // 1. Reconnect while session is expired: head-of-line 401 halts FIFO immediately without sending fifo-2
      env.fakeNavigator.onLine = true;
      env.fakeWindow.dispatch('online');
      await env.flush();
      await env.flush();

      expect(seenCalls.map((call) => call.articleId)).toEqual(['fifo-1']);
      expect(seenCalls[0]?.csrfHeader).toBe('stale-csrf-token');
      const blockedOutbox = Array.from(env.outboxStore.values()).sort(
        (a, b) => Number(a.sequence) - Number(b.sequence),
      );
      expect(blockedOutbox).toMatchObject([
        {
          articleId: 'fifo-1',
          type: 'read',
          state: 'blocked',
          blockedStatus: 401,
        },
        {
          articleId: 'fifo-2',
          type: 'save',
          state: 'pending',
        },
      ]);
      expect(env.document.getElementById('status')?.textContent).toBe(
        'Session expired — queued actions need sign-in to sync. Sign in when online to continue.',
      );
      expect(
        env.document.querySelector('#status a')?.getAttribute('href'),
      ).toBe('/login?returnTo=%2F');

      // Queuing a third action while 401-blocked does not bypass head-of-line fifo-1
      (
        cards[2].querySelector(
          'button[data-action="hide"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();
      await env.flush();
      expect(seenCalls.map((call) => call.articleId)).toEqual(['fifo-1']);
      expect(env.outboxStore.size).toBe(3);

      // 2. User signs in on another tab and returns (visibilitychange -> visible):
      // fifo-1 encounters 403 CSRF rotation, retries once with rotated token, and fifo-1..fifo-3 drain in strict FIFO order
      signedIn = true;
      env.setVisibilityState('hidden');
      env.setVisibilityState('visible');
      await env.flush();
      await env.flush();
      await env.flush();

      expect(
        seenCalls.map((call) => `${call.articleId}:${call.csrfHeader}`),
      ).toEqual([
        'fifo-1:stale-csrf-token',
        'fifo-1:stale-csrf-token',
        'fifo-1:rotated-csrf-token',
        'fifo-2:rotated-csrf-token',
        'fifo-3:rotated-csrf-token',
      ]);
      expect(seenCalls[1]?.idempotencyKey).toBe(seenCalls[0]?.idempotencyKey);
      expect(seenCalls[2]?.idempotencyKey).toBe(seenCalls[0]?.idempotencyKey);
      expect(env.outboxStore.size).toBe(0);
      expect(env.document.getElementById('status')?.textContent).toContain(
        '3 offline actions synced.',
      );
    });

    it('enforces bounded CSRF retry, transient/auth FIFO barriers, and window-focus sign-in replay across direct and service-worker paths', async () => {
      let signedIn = false;
      let rejectRotatedCsrfOnce = true;
      let failSecondTransientOnce = true;
      const seenCalls: Array<{
        articleId: string;
        type: string;
        csrfHeader: string | null;
      }> = [];

      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        cookie: 'feed-me-maybe-csrf=expired-csrf',
        articles: [
          { id: 'sw-1', title: 'SW Story 1', offline_rank_score: 30 },
          { id: 'sw-2', title: 'SW Story 2', offline_rank_score: 20 },
          { id: 'sw-3', title: 'SW Story 3', offline_rank_score: 10 },
        ],
        fetchImpl: async (_input, init) => {
          const headers = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body || '{}')) as {
            articleId: string;
            type: string;
          };
          const csrfHeader = headers.get('x-csrf-token');
          seenCalls.push({
            articleId: body.articleId,
            type: body.type,
            csrfHeader,
          });
          if (!signedIn) {
            return new Response('Unauthorized', { status: 401 });
          }
          if (csrfHeader === 'expired-csrf') {
            env.setCookie('feed-me-maybe-csrf=login-csrf-1');
            return new Response('CSRF mismatch', { status: 403 });
          }
          if (csrfHeader === 'login-csrf-1' && rejectRotatedCsrfOnce) {
            rejectRotatedCsrfOnce = false;
            env.setCookie('feed-me-maybe-csrf=login-csrf-2');
            return new Response('Still forbidden', { status: 403 });
          }
          if (body.articleId === 'sw-2' && failSecondTransientOnce) {
            failSecondTransientOnce = false;
            return new Response('Gateway timeout', { status: 503 });
          }
          return Response.json({ success: true });
        },
      });

      const cards = env.results.querySelectorAll('article');
      (
        cards[0].querySelector(
          'button[data-action="read"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();
      (
        cards[1].querySelector(
          'button[data-action="save"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();
      (
        cards[2].querySelector(
          'button[data-action="hide"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();

      // 1. Reconnect while session is expired: halts at head-of-line 401
      env.fakeNavigator.onLine = true;
      env.fakeWindow.dispatch('online');
      await env.flush();
      await env.flush();

      expect(seenCalls).toEqual([
        { articleId: 'sw-1', type: 'read', csrfHeader: 'expired-csrf' },
      ]);

      // 2. Sign in via side-by-side desktop window (window focus event without visibilitychange):
      // sw-1 retries rotated CSRF at most ONCE (2 requests max: expired-csrf -> 403, login-csrf-1 -> 403) and halts FIFO at 403!
      signedIn = true;
      env.fakeWindow.dispatch('focus');
      await env.flush();
      await env.flush();

      expect(seenCalls).toEqual([
        { articleId: 'sw-1', type: 'read', csrfHeader: 'expired-csrf' },
        { articleId: 'sw-1', type: 'read', csrfHeader: 'expired-csrf' },
        { articleId: 'sw-1', type: 'read', csrfHeader: 'login-csrf-1' },
      ]);
      expect(
        env.outboxStore.get(Array.from(env.outboxStore.keys())[0]!),
      ).toMatchObject({
        articleId: 'sw-1',
        state: 'blocked',
        blockedStatus: 403,
      });

      // Reset blockedStatus to 401 to verify transient 503 FIFO barrier + final drain on subsequent focus
      const firstKey = Array.from(env.outboxStore.keys())[0]!;
      const firstMutation = env.outboxStore.get(firstKey)!;
      env.outboxStore.set(firstKey, { ...firstMutation, blockedStatus: 401 });

      env.fakeWindow.dispatch('focus');
      await env.flush();
      await env.flush();

      // sw-1 succeeds with login-csrf-2; sw-2 hits transient 503 and halts BEFORE sw-3!
      expect(seenCalls.slice(3)).toEqual([
        { articleId: 'sw-1', type: 'read', csrfHeader: 'login-csrf-2' },
        { articleId: 'sw-2', type: 'save', csrfHeader: 'login-csrf-2' },
      ]);
      expect(env.outboxStore.size).toBe(2);
      expect(env.document.getElementById('status')?.textContent).toBe(
        'Back online — retrying queued actions…',
      );

      // Re-trigger online reconnect to reset backoff timer and drain sw-2, sw-3 in FIFO order
      env.fakeWindow.dispatch('online');
      await env.flush();
      await env.flush();

      expect(seenCalls.slice(5)).toEqual([
        { articleId: 'sw-2', type: 'save', csrfHeader: 'login-csrf-2' },
        { articleId: 'sw-3', type: 'hide', csrfHeader: 'login-csrf-2' },
      ]);
      expect(env.outboxStore.size).toBe(0);
      expect(env.document.getElementById('status')?.textContent).toContain(
        '2 offline actions synced.',
      );

      // 3. Also verify service-worker controlled offline.html unblocks 401 in FIFO order and delegates replay on window focus after sign-in
      const swEnv = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        withServiceWorker: true,
        articles: [
          { id: 'ctrl-1', title: 'Controlled 1', offline_rank_score: 20 },
          { id: 'ctrl-2', title: 'Controlled 2', offline_rank_score: 10 },
        ],
      });
      const swCards = swEnv.results.querySelectorAll('article');
      (
        swCards[0].querySelector(
          'button[data-action="read"]',
        ) as HTMLButtonElement
      ).click();
      await swEnv.flush();
      (
        swCards[1].querySelector(
          'button[data-action="save"]',
        ) as HTMLButtonElement
      ).click();
      await swEnv.flush();
      expect(swEnv.registeredSyncTags).toContain('feed-me-maybe-outbox-v1');
      expect(swEnv.swPostedMessages).toEqual([]);

      swEnv.fakeNavigator.onLine = true;
      swEnv.fakeWindow.dispatch('online');
      await swEnv.flush();
      expect(swEnv.swPostedMessages).toEqual([
        { type: 'FEED_ME_MAYBE_REPLAY_OUTBOX', scope: 'admin' },
      ]);

      // Simulate SW reporting head-of-line 401 auth failure
      const orderedKeys = Array.from(swEnv.outboxStore.entries())
        .sort(([, a], [, b]) => Number(a.sequence) - Number(b.sequence))
        .map(([k]) => k);
      swEnv.outboxStore.set(orderedKeys[0]!, {
        ...swEnv.outboxStore.get(orderedKeys[0]!)!,
        state: 'blocked',
        blockedStatus: 401,
      });
      swEnv.emitSwMessage({
        type: 'FEED_ME_MAYBE_OUTBOX_RESULT',
        scope: 'admin',
        result: {
          state: 'blocked',
          synced: 0,
          retried: 0,
          blocked: 1,
          conflicts: 0,
          remaining: 2,
          nextAttemptAt: null,
        },
      });
      expect(swEnv.document.getElementById('status')?.textContent).toBe(
        'Some offline actions need attention. Reload online to review.',
      );

      // Sign in on desktop window -> focus unblocks 401 item back to pending preserving sequence order and posts replay to SW
      swEnv.fakeWindow.dispatch('focus');
      await swEnv.flush();
      const unblocked = Array.from(swEnv.outboxStore.values()).sort(
        (a, b) => Number(a.sequence) - Number(b.sequence),
      );
      expect(unblocked).toMatchObject([
        { articleId: 'ctrl-1', sequence: 1, state: 'pending' },
        { articleId: 'ctrl-2', sequence: 2, state: 'pending' },
      ]);
      expect(swEnv.swPostedMessages).toHaveLength(2);
      expect(swEnv.swPostedMessages[1]).toEqual({
        type: 'FEED_ME_MAYBE_REPLAY_OUTBOX',
        scope: 'admin',
      });
    });

    it('replays queued actions on reconnect with CSRF retry and refuses stale writes after logout or account switch in static/offline.js', async () => {
      const currentCookie = 'feed-me-maybe-csrf=stale-csrf';
      const postedTokens: Array<string | null> = [];
      let fetchCount = 0;
      const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
        fetchCount += 1;
        const headers = new Headers(init?.headers);
        postedTokens.push(headers.get('x-csrf-token'));
        if (fetchCount === 1) {
          env.document.cookie = 'feed-me-maybe-csrf=rotated-csrf';
          return new Response('CSRF expired', { status: 403 });
        }
        return Response.json({ ok: true });
      });

      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        scope: 'alice',
        cookie: currentCookie,
        withServiceWorker: false,
        fetchImpl,
        articles: [{ id: 'alice-off-1', title: 'Alice Offline Story' }],
      });

      const saveButton = env.results.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveButton.click();
      await env.flush();
      expect(env.outboxStore.size).toBe(1);

      // Reconnect online without active SW -> direct fallback replay retries 403 once with rotated CSRF cookie and drains outbox
      env.setOnline(true);
      await vi.waitFor(() => {
        expect(env.outboxStore.size).toBe(0);
      });
      expect(postedTokens).toEqual(['stale-csrf', 'rotated-csrf']);
      expect(env.status.textContent).toContain('1 offline action synced.');

      // Simulate another tab logging out (clearing stores and writing active-scope = '')
      env.setOnline(false);
      env.articleStore.clear();
      env.outboxStore.clear();
      env.metaStore.clear();
      env.metaStore.set('active-scope', { key: 'active-scope', value: '' });

      // Stale click in the open 'alice' /offline tab must NOT recreate alice's outbox, articles, or meta keys!
      const readButton = env.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      readButton.click();
      await env.flush();

      expect(env.outboxStore.size).toBe(0);
      expect(env.articleStore.size).toBe(0);
      expect([...env.metaStore.keys()]).toEqual(['active-scope']);

      // Simulate another tab signing in as 'bob' -> reconnecting the stale 'alice' tab must NOT replay or write 'alice' metadata
      env.metaStore.set('active-scope', { key: 'active-scope', value: 'bob' });
      fetchImpl.mockClear();
      env.setOnline(true);
      await env.flush();

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(env.metaStore.has('outbox-last-synced:alice')).toBe(false);
      expect(env.metaStore.get('active-scope')).toEqual({
        key: 'active-scope',
        value: 'bob',
      });
    });

    it('serializes reading_checkpoint payloads and recovers stranded HTTP 400 checkpoints once in static/offline.js', async () => {
      const postedBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        postedBodies.push(body);
        if (body.articleId === 'art-still-invalid') {
          return Response.json(
            { error: 'headingId must be a string or null' },
            { status: 400 },
          );
        }
        if (
          body.type === 'reading_checkpoint' &&
          (typeof body.ratio !== 'number' ||
            !Number.isFinite(body.ratio) ||
            body.ratio < 0 ||
            body.ratio > 1)
        ) {
          return Response.json(
            { error: 'ratio must be a number between 0 and 1' },
            { status: 400 },
          );
        }
        return Response.json({ ok: true });
      });

      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        scope: 'alice',
        cookie: 'feed-me-maybe-csrf=valid-csrf',
        withServiceWorker: false,
        fetchImpl,
        articles: [
          { id: 'art-pending-cp', title: 'Pending Checkpoint Story' },
          { id: 'art-stranded-cp', title: 'Stranded Checkpoint Story' },
          { id: 'art-invalid-cp', title: 'Invalid Checkpoint Story' },
          { id: 'art-still-invalid', title: 'Repeat 400 Checkpoint Story' },
        ],
        outbox: [
          {
            id: 'mut-pending-cp',
            idempotencyKey: 'idem-pending-cp',
            scope: 'alice',
            articleId: 'art-pending-cp',
            type: 'reading_checkpoint',
            checkpoint: {
              ratio: 0.45,
              headingId: 'architecture',
              headingText: 'Architecture',
              updatedAt: 1700000100000,
            },
            dedupeKey: 'alice:art-pending-cp:reading_checkpoint',
            sequence: 1,
            queuedAt: 1700000100000,
            attempts: 0,
            nextAttemptAt: 0,
            state: 'pending',
          },
          {
            id: 'mut-stranded-cp',
            idempotencyKey: 'idem-stranded-cp',
            scope: 'alice',
            articleId: 'art-stranded-cp',
            type: 'reading_checkpoint',
            checkpoint: {
              ratio: 0.72,
              headingId: 'benchmarks',
              headingText: 'Benchmarks',
              updatedAt: 1700000200000,
            },
            dedupeKey: 'alice:art-stranded-cp:reading_checkpoint',
            sequence: 2,
            queuedAt: 1700000200000,
            attempts: 1,
            nextAttemptAt: 0,
            state: 'blocked',
            blockedStatus: 400,
            lastError: 'ratio must be a number between 0 and 1',
          },
          {
            id: 'mut-invalid-cp',
            idempotencyKey: 'idem-invalid-cp',
            scope: 'alice',
            articleId: 'art-invalid-cp',
            type: 'reading_checkpoint',
            checkpoint: {
              ratio: 1.5,
              headingId: null,
              headingText: null,
              updatedAt: 1700000300000,
            },
            dedupeKey: 'alice:art-invalid-cp:reading_checkpoint',
            sequence: 3,
            queuedAt: 1700000300000,
            attempts: 1,
            nextAttemptAt: 0,
            state: 'blocked',
            blockedStatus: 400,
            lastError: 'ratio must be a number between 0 and 1',
          },
          {
            id: 'mut-still-invalid',
            idempotencyKey: 'idem-still-invalid',
            scope: 'alice',
            articleId: 'art-still-invalid',
            type: 'reading_checkpoint',
            checkpoint: {
              ratio: 0.5,
              headingId: null,
              headingText: null,
              updatedAt: 1700000400000,
            },
            dedupeKey: 'alice:art-still-invalid:reading_checkpoint',
            sequence: 4,
            queuedAt: 1700000400000,
            attempts: 1,
            nextAttemptAt: 0,
            state: 'blocked',
            blockedStatus: 400,
            lastError: 'ratio must be a number between 0 and 1',
          },
        ],
      });

      env.setOnline(true);
      await vi.waitFor(() => {
        expect(postedBodies).toHaveLength(3);
      });
      await env.flush();

      expect(postedBodies).toEqual([
        {
          articleId: 'art-pending-cp',
          type: 'reading_checkpoint',
          queuedAt: 1700000100000,
          ratio: 0.45,
          headingId: 'architecture',
          headingText: 'Architecture',
          updatedAt: 1700000100000,
        },
        {
          articleId: 'art-stranded-cp',
          type: 'reading_checkpoint',
          queuedAt: 1700000200000,
          ratio: 0.72,
          headingId: 'benchmarks',
          headingText: 'Benchmarks',
          updatedAt: 1700000200000,
        },
        {
          articleId: 'art-still-invalid',
          type: 'reading_checkpoint',
          queuedAt: 1700000400000,
          ratio: 0.5,
          headingId: null,
          headingText: null,
          updatedAt: 1700000400000,
        },
      ]);

      // Pending and stranded valid checkpoints drained; invalid and repeat-400 entries stay blocked
      expect(env.outboxStore.has('mut-pending-cp')).toBe(false);
      expect(env.outboxStore.has('mut-stranded-cp')).toBe(false);
      expect(env.outboxStore.get('mut-invalid-cp')).toMatchObject({
        state: 'blocked',
        blockedStatus: 400,
      });
      expect(env.outboxStore.get('mut-still-invalid')).toMatchObject({
        state: 'blocked',
        blockedStatus: 400,
        recoveredCheckpoint400: true,
      });

      // A subsequent reconnect must NOT retry the already-recovered repeat-400 entry
      env.setOnline(false);
      await env.flush();
      env.setOnline(true);
      await env.flush();
      expect(postedBodies).toHaveLength(3);
    });
    it('updates category headings, respects sort=newest/oldest, and filters /feeds/[id]?unread=1 in static/offline.js', async () => {
      const catEnv = await bootOfflinePage({
        pathname: '/',
        search: '?category=Systems&sort=newest',
        articles: [
          {
            id: 'sys-older',
            title: 'Older High Rank',
            feed_category: 'Systems',
            read: false,
            published_at: 1000,
            offline_rank_score: 99,
          },
          {
            id: 'sys-newer',
            title: 'Newer Low Rank',
            feed_category: 'Systems',
            read: false,
            published_at: 5000,
            offline_rank_score: 5,
          },
          {
            id: 'sys-read',
            title: 'Already Read',
            feed_category: 'Systems',
            read: true,
            published_at: 9000,
            offline_rank_score: 100,
          },
        ],
      });
      expect(catEnv.heading.textContent).toBe('Systems');
      expect(
        Array.from(catEnv.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['sys-read', 'sys-newer', 'sys-older']);

      const feedUnreadEnv = await bootOfflinePage({
        pathname: '/feeds/feed-1',
        search: '?unread=1&sort=oldest',
        articles: [
          {
            id: 'f1-unread-new',
            feed_id: 'feed-1',
            title: 'Unread Newer',
            read: false,
            published_at: 4000,
          },
          {
            id: 'f1-unread-old',
            feed_id: 'feed-1',
            title: 'Unread Older',
            read: false,
            published_at: 1000,
          },
          {
            id: 'f1-read',
            feed_id: 'feed-1',
            title: 'Read Story',
            read: true,
            published_at: 500,
          },
        ],
      });
      expect(
        Array.from(feedUnreadEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['f1-unread-old', 'f1-unread-new']);
    });
    it('excludes feed_hide_globally articles from unscoped /offline.html streams and reader neighbor pools while showing them in category-scoped views', async () => {
      const sharedArticles = [
        {
          id: 'vis-unread',
          feed_id: 'feed-vis',
          feed_category: 'Systems',
          feed_enabled: true,
          feed_hide_globally: false,
          title: 'Visible Unread',
          read: false,
          published_at: 2000,
          offline_rank_score: 50,
        },
        {
          id: 'hg-unread',
          feed_id: 'feed-hg',
          feed_category: 'Systems',
          feed_enabled: true,
          feed_hide_globally: true,
          title: 'Hidden Globally Unread',
          read: false,
          published_at: 3000,
          offline_rank_score: 90,
        },
        {
          id: 'hg-numeric-read',
          feed_id: 'feed-hg',
          feed_category: 'Systems',
          feed_enabled: 1,
          feed_hide_globally: 1,
          title: 'Hidden Globally Read',
          read: true,
          published_at: 4000,
          offline_rank_score: 95,
        },
      ];

      // Unscoped / excludes globally hidden feeds
      const unscopedAll = await bootOfflinePage({
        pathname: '/',
        articles: sharedArticles,
      });
      expect(
        Array.from(unscopedAll.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['vis-unread']);

      // Category-scoped /?category=Systems shows globally hidden feeds and sorts unread before read
      const categoryAll = await bootOfflinePage({
        pathname: '/',
        search: '?category=Systems',
        articles: sharedArticles,
      });
      expect(
        Array.from(categoryAll.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['hg-unread', 'vis-unread', 'hg-numeric-read']);

      // Unscoped reader neighbor pool excludes globally hidden feeds
      const readerEnv = await bootOfflinePage({
        pathname: '/articles/vis-unread',
        articles: sharedArticles,
      });
      const neighborLinks = Array.from(
        readerEnv.results.querySelectorAll('a[href^="/articles/"]'),
      ).map((el) => el.getAttribute('href'));
      expect(neighborLinks).not.toContain('/articles/hg-unread');
      expect(neighborLinks).not.toContain('/articles/hg-numeric-read');
    });
    it('renders the /feeds offline notice with the shared link as plain text and leaves window.location.search unchanged in static/offline.js', async () => {
      const subscribeSearch =
        '?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml&filter=tech';
      const subscribeEnv = await bootOfflinePage({
        pathname: '/feeds',
        search: subscribeSearch,
        articles: [
          {
            id: 'art-1',
            title: 'Cached Story Should Not Render On Feeds Route',
            read: false,
            published_at: 1000,
          },
        ],
      });

      expect(subscribeEnv.heading.textContent).toBe(
        'Feed subscription unavailable offline',
      );
      expect(subscribeEnv.fakeLocation.search).toBe(subscribeSearch);
      expect(subscribeEnv.historyCalls).toHaveLength(0);
      expect(subscribeEnv.results.querySelectorAll('article')).toHaveLength(0);
      const notice = subscribeEnv.results.querySelector(
        '[data-offline-feeds-notice]',
      );
      expect(notice).not.toBeNull();
      const sharedEl = notice?.querySelector('[data-offline-shared-link]');
      expect(sharedEl?.textContent).toContain('https://example.com/feed.xml');
      expect(
        Array.from(notice?.querySelectorAll('a') ?? []).map((a) =>
          a.getAttribute('href'),
        ),
      ).toEqual(['/', '/saved', '/digest', '/history']);

      const xssSearch =
        '?share_url=%3Cimg+src%3Dx+onerror%3Dalert(1)%3E&share_title=Untrusted';
      const xssEnv = await bootOfflinePage({
        pathname: '/feeds',
        search: xssSearch,
        articles: [],
      });
      expect(xssEnv.fakeLocation.search).toBe(xssSearch);
      expect(xssEnv.historyCalls).toHaveLength(0);
      const xssNotice = xssEnv.results.querySelector(
        '[data-offline-feeds-notice]',
      );
      expect(xssNotice).not.toBeNull();
      expect(xssNotice?.querySelector('img')).toBeNull();
      expect(
        xssNotice?.querySelector('[data-offline-shared-link]')?.textContent,
      ).toContain('<img src=x onerror=alert(1)>');
    });

    it('renders an offline notice card on /highlights instead of falling through to the main stream', async () => {
      const highlightsEnv = await bootOfflinePage({
        pathname: '/highlights',
        search: '?q=focus&tag=Reading',
        articles: [
          {
            id: 'art-1',
            title: 'Cached Story Should Not Render On Highlights Route',
            read: false,
            published_at: 1000,
          },
        ],
      });

      expect(highlightsEnv.heading.textContent).toBe(
        'Highlights unavailable offline',
      );
      expect(highlightsEnv.results.querySelectorAll('article')).toHaveLength(0);
      const notice = highlightsEnv.results.querySelector(
        '[data-offline-highlights-notice]',
      );
      expect(notice).not.toBeNull();
      expect(
        Array.from(notice?.querySelectorAll('a') ?? []).map((a) =>
          a.getAttribute('href'),
        ),
      ).toEqual(['/', '/saved', '/digest', '/history']);
    });

    it('renders an offline notice card on /snoozed instead of falling through to the main stream and excludes actively snoozed articles from offline streams', async () => {
      const futureSnooze = Date.now() + 2 * 60 * 60 * 1000;
      const pastSnooze = Date.now() - 60_000;

      const snoozedEnv = await bootOfflinePage({
        pathname: '/snoozed',
        articles: [
          {
            id: 'art-1',
            title: 'Cached Story Should Not Render On Snoozed Route',
            read: false,
            published_at: 1000,
          },
        ],
      });

      expect(snoozedEnv.heading.textContent).toBe(
        'Snoozed articles unavailable offline',
      );
      expect(snoozedEnv.results.querySelectorAll('article')).toHaveLength(0);
      const notice = snoozedEnv.results.querySelector(
        '[data-offline-snoozed-notice]',
      );
      expect(notice).not.toBeNull();
      expect(
        Array.from(notice?.querySelectorAll('a') ?? []).map((a) =>
          a.getAttribute('href'),
        ),
      ).toEqual(['/', '/saved', '/digest', '/history']);

      const streamEnv = await bootOfflinePage({
        pathname: '/',
        articles: [
          {
            id: 'art-snoozed-future',
            title: 'Snoozed Until Later',
            read: false,
            snoozed_until: futureSnooze,
            published_at: 3000,
          },
          {
            id: 'art-snoozed-expired',
            title: 'Expired Snooze Story',
            read: false,
            snoozed_until: pastSnooze,
            published_at: 2000,
          },
          {
            id: 'art-active',
            title: 'Active Story',
            read: false,
            snoozed_until: null,
            published_at: 1000,
          },
        ],
      });

      const renderedTitles = Array.from(
        streamEnv.results.querySelectorAll('article h2, article a'),
      ).map((el) => el.textContent?.trim());
      expect(renderedTitles).not.toContain('Snoozed Until Later');
      expect(renderedTitles).toContain('Expired Snooze Story');
      expect(renderedTitles).toContain('Active Story');

      const feedArticles = [
        {
          id: 'feed-snoozed-future',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Feed Snoozed Future',
          read: false,
          hidden: false,
          snoozed_until: futureSnooze,
          published_at: 5000,
        },
        {
          id: 'feed-snoozed-expired',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Feed Snoozed Expired',
          read: false,
          hidden: false,
          snoozed_until: pastSnooze,
          published_at: 4000,
        },
        {
          id: 'feed-unsnoozed',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Feed Unsnoozed',
          read: false,
          hidden: false,
          snoozed_until: null,
          published_at: 3000,
        },
        {
          id: 'feed-nan-snooze',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Feed Non-Finite Snooze',
          read: false,
          hidden: false,
          snoozed_until: Number.NaN,
          published_at: 2500,
        },
        {
          id: 'feed-hidden-snoozed-future',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Hidden Snoozed Future',
          read: false,
          hidden: true,
          hide_reason: 'preference_model' as const,
          snoozed_until: futureSnooze,
          published_at: 2000,
        },
        {
          id: 'feed-hidden-snoozed-expired',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Hidden Snoozed Expired',
          read: false,
          hidden: true,
          hide_reason: 'preference_model' as const,
          snoozed_until: pastSnooze,
          published_at: 1500,
        },
        {
          id: 'feed-hidden-unsnoozed',
          feed_id: 'feed-1',
          feed_enabled: 0,
          feed_hide_globally: 1,
          feed_snoozed_until: futureSnooze,
          title: 'Hidden Unsnoozed',
          read: false,
          hidden: true,
          hide_reason: 'preference_model' as const,
          snoozed_until: null,
          published_at: 1000,
        },
      ];

      const feedEnv = await bootOfflinePage({
        pathname: '/feeds/feed-1',
        articles: feedArticles,
      });
      const feedIds = Array.from(
        feedEnv.results.querySelectorAll('article'),
      ).map((el) => el.getAttribute('data-article-id'));
      expect(feedIds).not.toContain('feed-snoozed-future');
      expect(feedIds).toContain('feed-snoozed-expired');
      expect(feedIds).toContain('feed-unsnoozed');
      expect(feedIds).toContain('feed-nan-snooze');
      expect(feedIds).not.toContain('feed-hidden-snoozed-future');
      expect(feedIds).not.toContain('feed-hidden-snoozed-expired');
      expect(feedIds).not.toContain('feed-hidden-unsnoozed');

      const feedHiddenEnv = await bootOfflinePage({
        pathname: '/feeds/feed-1',
        search: '?showHidden=1',
        articles: feedArticles,
      });
      const feedHiddenIds = Array.from(
        feedHiddenEnv.results.querySelectorAll('article'),
      ).map((el) => el.getAttribute('data-article-id'));
      expect(feedHiddenIds).not.toContain('feed-hidden-snoozed-future');
      expect(feedHiddenIds).toContain('feed-hidden-snoozed-expired');
      expect(feedHiddenIds).toContain('feed-hidden-unsnoozed');
      expect(feedHiddenIds).not.toContain('feed-unsnoozed');
    });
    it('filters and sorts /history by feedId, normalized category, preset/custom date range, and sort=oldest in static/offline.js', async () => {
      const now = Date.now();
      const dayMs = 86_400_000;
      const historyArticles = [
        {
          id: 'hist-f1-older',
          feed_id: 'feed-1',
          feed_category: '  Systems ',
          title: 'Feed 1 Older',
          read: true,
          read_at: now - 3 * dayMs,
        },
        {
          id: 'hist-f1-newer',
          feed_id: 'feed-1',
          feed_category: 'systems',
          title: 'Feed 1 Newer',
          read: true,
          read_at: now - 1 * dayMs,
        },
        {
          id: 'hist-f1-stale',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          title: 'Feed 1 Stale',
          read: true,
          read_at: now - 15 * dayMs,
        },
        {
          id: 'hist-f2-sys',
          feed_id: 'feed-2',
          feed_category: 'Systems',
          title: 'Feed 2 Systems',
          read: true,
          read_at: now - 2 * dayMs,
        },
        {
          id: 'hist-f1-design',
          feed_id: 'feed-1',
          feed_category: 'Design',
          title: 'Feed 1 Design',
          read: true,
          read_at: now - 500,
        },
      ];

      const presetOldestEnv = await bootOfflinePage({
        pathname: '/history',
        search: '?feedId=feed-1&category=SYSTEMS&range=7d&sort=oldest',
        articles: historyArticles,
      });
      expect(
        Array.from(presetOldestEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['hist-f1-older', 'hist-f1-newer']);

      const customArticles = [
        {
          id: 'hist-apr-28',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          title: 'April 28',
          read: true,
          read_at: Date.UTC(2026, 3, 28, 12, 0, 0),
        },
        {
          id: 'hist-may-02',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          title: 'May 2',
          read: true,
          read_at: Date.UTC(2026, 4, 2, 12, 0, 0),
        },
        {
          id: 'hist-may-05',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          title: 'May 5',
          read: true,
          read_at: Date.UTC(2026, 4, 5, 18, 0, 0),
        },
        {
          id: 'hist-may-12',
          feed_id: 'feed-1',
          feed_category: 'Systems',
          title: 'May 12',
          read: true,
          read_at: Date.UTC(2026, 4, 12, 8, 0, 0),
        },
      ];

      const customRangeEnv = await bootOfflinePage({
        pathname: '/history',
        search: '?range=custom&from=2026-05-01&to=2026-05-10&sort=oldest',
        articles: customArticles,
      });
      expect(
        Array.from(customRangeEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['hist-may-02', 'hist-may-05']);

      const defaultNewestEnv = await bootOfflinePage({
        pathname: '/history',
        search: '?range=custom&from=2026-05-01&to=2026-05-10',
        articles: customArticles,
      });
      expect(
        Array.from(defaultNewestEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['hist-may-05', 'hist-may-02']);
    });
    it('prefers live briefings on /digest while serving saved historical snapshots on /digest?signature=... in static/offline.js', async () => {
      const sharedDigests = [
        {
          id: 'briefing-snap-sig-old-ai',
          updatedAt: 9_000,
          payload: {
            windowDays: 7,
            signature: 'sig-old-ai',
            isHistorical: true,
            aiEnabled: true,
            aiGenerated: true,
            synthesisStatus: 'ai',
            headline: 'Superseded AI Snapshot',
            summary: 'Historical snapshot summary.',
            topStories: [
              { article: { id: 'snap-1', title: 'Saved Snapshot Lead' } },
              { article: { id: 'snap-2', title: 'Saved Snapshot Second' } },
            ],
          },
        },
        {
          id: 'briefing-7',
          updatedAt: 5_000,
          payload: {
            windowDays: 7,
            signature: 'sig-live-heur',
            isHistorical: false,
            aiEnabled: false,
            aiGenerated: false,
            synthesisStatus: 'heuristic',
            headline: 'Current Live Heuristic Briefing',
            summary: 'Current live summary.',
            topStories: [{ article: { id: 'live-1', title: 'Current Lead' } }],
          },
        },
      ];

      const liveDigestEnv = await bootOfflinePage({
        pathname: '/digest',
        search: '',
        digests: sharedDigests,
      });
      expect(
        liveDigestEnv.document.getElementById('heading')?.textContent,
      ).toBe('Current Live Heuristic Briefing');
      expect(liveDigestEnv.results.textContent).toContain('Current Lead');
      expect(liveDigestEnv.results.textContent).not.toContain(
        'Saved Snapshot Lead',
      );

      const snapshotDigestEnv = await bootOfflinePage({
        pathname: '/digest',
        search: '?days=7&signature=sig-old-ai',
        digests: sharedDigests,
      });
      expect(
        snapshotDigestEnv.document.getElementById('heading')?.textContent,
      ).toBe('Superseded AI Snapshot');
      const renderedTitles = Array.from(
        snapshotDigestEnv.results.querySelectorAll('li a'),
      ).map((a) => a.textContent);
      expect(renderedTitles).toEqual([
        'Saved Snapshot Lead',
        'Saved Snapshot Second',
      ]);
    });

    it('stamps history_cached on offline read/open/unsave mutations and matches renamed category briefings in static/offline.js', async () => {
      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        articles: [
          {
            id: 'offline-unread',
            title: 'Offline Unread Story',
            url: 'https://example.com/offline-unread',
            summary: 'Unread summary',
            content: '<p>Full offline body</p>',
            read: false,
            saved: false,
            hidden: false,
          },
          {
            id: 'offline-saved-read',
            title: 'Offline Saved Read Story',
            url: 'https://example.com/offline-saved-read',
            summary: 'Saved read summary',
            content: '<p>Saved read body</p>',
            read: true,
            read_at: 10_000,
            saved: true,
            hidden: false,
          },
        ],
      });

      const unreadCard = env.results.querySelector(
        'article[data-article-id="offline-unread"]',
      )!;
      const markReadBtn = Array.from(
        unreadCard.querySelectorAll('button'),
      ).find((btn) => btn.textContent?.includes('Mark read'))!;
      markReadBtn.dispatchEvent(new env.LinkedomEvent('click'));
      await env.flush();

      expect(env.articleStore.get('admin\u0000offline-unread')).toMatchObject({
        read: true,
        history_cached: true,
      });

      // Marking unread clears history_cached back to false
      const updatedCard = env.results.querySelector(
        'article[data-article-id="offline-unread"]',
      )!;
      const markUnreadBtn = updatedCard.querySelector(
        'button[data-action="read"]',
      )!;
      markUnreadBtn.dispatchEvent(new env.LinkedomEvent('click'));
      await env.flush();

      expect(env.articleStore.get('admin\u0000offline-unread')).toMatchObject({
        read: false,
        history_cached: false,
      });

      // Unsaving a read bookmark on /saved stamps history_cached: true
      const savedEnv = await bootOfflinePage({
        pathname: '/saved',
        onLine: false,
        articles: [
          {
            id: 'offline-saved-read',
            title: 'Offline Saved Read Story',
            url: 'https://example.com/offline-saved-read',
            summary: 'Saved read summary',
            content: '<p>Saved read body</p>',
            read: true,
            read_at: 10_000,
            saved: true,
            hidden: false,
          },
        ],
      });
      const savedReadCard = savedEnv.results.querySelector(
        'article[data-article-id="offline-saved-read"]',
      )!;
      const unsaveBtn = savedReadCard.querySelector(
        'button[data-action="save"]',
      )!;
      unsaveBtn.dispatchEvent(new savedEnv.LinkedomEvent('click'));
      await savedEnv.flush();

      expect(
        savedEnv.articleStore.get('admin\u0000offline-saved-read'),
      ).toMatchObject({
        saved: false,
        read: true,
        history_cached: true,
      });

      // Category briefing whose payload.category was updated to Engineering matches /digest?category=Engineering in static/offline.js
      const renamedDigestEnv = await bootOfflinePage({
        pathname: '/digest',
        search: '?category=Engineering&days=7',
        digests: [
          {
            id: 'briefing-cat-tech-7',
            updatedAt: 12_000,
            payload: {
              windowDays: 7,
              category: 'Engineering',
              feedId: null,
              aiGenerated: true,
              synthesisStatus: 'ai',
              headline: 'Engineering Renamed Briefing',
              summary: 'Renamed category summary.',
              topStories: [
                { article: { id: 'eng-1', title: 'Engineering Lead Story' } },
              ],
            },
          },
        ],
      });
      expect(renamedDigestEnv.heading.textContent).toBe(
        'Engineering Renamed Briefing',
      );
      expect(renamedDigestEnv.results.textContent).toContain(
        'Engineering Lead Story',
      );
    });

    it('preserves selective offline precache footprint with zero runtime ES imports in static/offline.js', () => {
      const swSource = readFileSync(resolve(root, 'src/sw.ts'), 'utf8');
      const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
      const offlineScript = readFileSync(
        resolve(root, 'static/offline.js'),
        'utf8',
      );

      expect(swSource).toContain("matchPrecache('/offline')");
      expect(viteConfig).toMatch(
        /export const OFFLINE_SHELL_ROUTES = \[\s*'\/',\s*'\/saved',\s*'\/search',\s*'\/history',\s*'\/digest',\s*'\/recovery',\s*'\/feeds',\s*'\/feeds\/\[id\]',\s*'\/articles\/\[id\]',\s*'\/highlights',\s*'\/snoozed',\s*\] as const;/,
      );
      expect(viteConfig).toMatch(
        /const OFFLINE_STATIC_URLS = \[\s*'offline',\s*'offline\.js',\s*'brand-mark\.svg',\s*'favicon-32x32\.png',\s*'favicon-16x16\.png',\s*'favicon\.ico',\s*\] as const;/,
      );
      expect(offlineScript).not.toMatch(/^\s*import\s+/m);
      expect(offlineScript).not.toMatch(/^\s*export\s+/m);
    });

    it('matches searchCachedArticles across all 15 operators, OR/NOT, diacritics, HTML stripping, visibility, and URL sync', async () => {
      const dayMs = 86_400_000;
      const now = Date.now();
      const feedMeta: SearchFeedMetadata[] = [
        {
          id: 'feed-systems',
          title: 'Systems Weekly',
          url: 'https://systems.example.org/rss.xml',
          site_url: 'https://blog.systems.example.org',
          category: 'Infrastructure',
          enabled: true,
        },
        {
          id: 'feed-security',
          title: 'Security Dispatch',
          url: 'https://sec.io/feed.xml',
          site_url: 'https://sec.io',
          category: 'Security',
          enabled: true,
        },
        {
          id: 'feed-paused',
          title: 'Paused Research',
          url: 'https://paused.example.net/atom.xml',
          site_url: 'https://paused.example.net',
          category: 'Research',
          enabled: false,
        },
      ];

      const rawCorpus: Array<Record<string, unknown>> = [
        {
          id: 'art-sys-unread',
          title: 'Café Consensus & Raft Reconfiguration',
          author: 'Grace Hopper',
          url: 'https://blog.systems.example.org/2026/raft-reconfig?ref=rss',
          summary: 'Deep dive into quorum leases and naïve leader election.',
          content:
            '<article><style>.secret-css { content: "cssghosttoken"; }</style><script>const leak = "jsghosttoken";</script><!-- commentghosttoken --><p>Linearizable reads &amp; quorum leases in distributed storage.</p></article>',
          categories: JSON.stringify(['Consensus', 'Storage']),
          published_at: Date.parse('2026-03-10T12:00:00Z'),
          fetched_at: Date.parse('2026-03-10T12:30:00Z'),
          feed_id: 'feed-systems',
          feed_title: 'Systems Weekly',
          feed_url: 'https://systems.example.org/rss.xml',
          feed_site_url: 'https://blog.systems.example.org',
          feed_category: 'Infrastructure',
          feed_enabled: true,
          read: false,
          saved: false,
          hidden: false,
          thumbs_down: false,
          rejected: false,
          offline_rank_score: 0.92,
          preference_score: 0.85,
        },
        {
          id: 'art-sec-saved',
          title: 'Kernel Sandbox Escape Postmortem',
          author: 'Ada Lovelace',
          url: 'https://sub.sec.io/advisories/cve-2026-1001',
          summary: 'Analyzing eBPF verifier bounds tracking.',
          content:
            '<p>Mitigating container breakout vectors with seccomp profiles.</p>',
          categories: JSON.stringify(['Kernel', 'Advisories']),
          published_at: now - 2 * dayMs,
          fetched_at: now - 2 * dayMs + 600_000,
          read_at: now - dayMs,
          feed_id: 'feed-security',
          feed_title: 'Security Dispatch',
          feed_url: 'https://sec.io/feed.xml',
          feed_site_url: 'https://sec.io',
          feed_category: 'Security',
          feed_enabled: true,
          read: true,
          saved: true,
          hidden: false,
          thumbs_down: false,
          rejected: false,
          offline_rank_score: 0.78,
          preference_score: 0.7,
        },
        {
          id: 'art-read-open-hidden',
          title: 'Zero-Copy Telemetry Pipelines',
          author: 'Barbara Liskov',
          url: 'https://evilsec.io/telemetry/zero-copy',
          summary: 'Ring buffers for high-throughput tracing.',
          content: '<p>Shared memory ring buffers reduce tail latency.</p>',
          categories: JSON.stringify(['Observability']),
          published_at: Date.parse('2026-02-15T08:00:00Z'),
          fetched_at: Date.parse('2026-02-15T09:00:00Z'),
          read_at: Date.parse('2026-02-16T10:00:00Z'),
          feed_id: 'feed-systems',
          feed_title: 'Systems Weekly',
          feed_url: 'https://systems.example.org/rss.xml',
          feed_site_url: 'https://blog.systems.example.org',
          feed_category: 'Infrastructure',
          feed_enabled: true,
          read: true,
          saved: false,
          hidden: true,
          hide_on_open: true,
          hide_reason: 'hide_on_open',
          history_cached: true,
          thumbs_down: false,
          rejected: false,
          offline_rank_score: 0.65,
        },
        {
          id: 'art-manual-hidden',
          title: 'consensus noise thread',
          author: 'Grace Hopper',
          url: 'https://systems.example.org/noise/consensus-thread',
          summary: 'Manually hidden off-topic consensus chatter.',
          content: '<p>Off-topic consensus discussion.</p>',
          published_at: Date.parse('2026-03-12T10:00:00Z'),
          fetched_at: Date.parse('2026-03-12T10:05:00Z'),
          feed_id: 'feed-systems',
          feed_title: 'Systems Weekly',
          feed_category: 'Infrastructure',
          feed_enabled: true,
          read: false,
          saved: false,
          hidden: true,
          hide_reason: 'manual_hide',
          thumbs_down: false,
          rejected: false,
          offline_rank_score: 0.99,
        },
        {
          id: 'art-rejected',
          title: 'Sponsored Cloud Vendor Pitch',
          author: 'Vendor Bot',
          url: 'https://promo.example.com/cloud-pitch',
          summary: 'Rejected promotional article about consensus.',
          content: '<p>Buy enterprise consensus appliances today.</p>',
          published_at: Date.parse('2026-03-11T10:00:00Z'),
          fetched_at: Date.parse('2026-03-11T10:05:00Z'),
          feed_id: 'feed-security',
          feed_title: 'Security Dispatch',
          feed_category: 'Security',
          feed_enabled: true,
          read: false,
          saved: false,
          hidden: true,
          hide_reason: 'rejected',
          thumbs_down: true,
          rejected: true,
          offline_rank_score: 0.1,
        },
        {
          id: 'art-paused-feed',
          title: 'Paused Feed Formal Verification Paper',
          author: 'Leslie Lamport',
          url: 'https://paused.example.net/tla-plus',
          summary: 'Model checking distributed consensus protocols.',
          content: '<p>TLA+ specifications catch subtle liveness bugs.</p>',
          published_at: Date.parse('2026-03-14T15:00:00Z'),
          fetched_at: Date.parse('2026-03-14T15:10:00Z'),
          feed_id: 'feed-paused',
          // Omit feed_enabled on article to verify layout-feed-summary fallback!
          feed_enabled: null,
          read: false,
          saved: false,
          hidden: false,
          thumbs_down: false,
          rejected: false,
          offline_rank_score: 0.95,
        },
      ];

      const serializedLayoutSummary = JSON.stringify({
        totalFeeds: 3,
        pausedFeeds: 1,
        feedCategories: ['Infrastructure', 'Research', 'Security'],
        feeds: feedMeta,
      });

      const env = await bootOfflinePage({
        pathname: '/search',
        search: '?q=consensus',
        articles: rawCorpus,
        metaEntries: [
          {
            key: 'layout-feed-summary:admin',
            value: serializedLayoutSummary,
          },
        ],
      });

      const canonicalArticles = Array.from(
        env.articleStore.values(),
      ) as unknown as CachedArticle[];

      const queriesToCompare: Array<{
        query: string;
        sort?: 'relevance' | 'recent' | 'newest' | 'oldest';
      }> = [
        { query: 'consensus' },
        { query: 'cafe naive' },
        { query: '"quorum leases"' },
        { query: 'jsghosttoken OR cssghosttoken OR commentghosttoken' },
        { query: 'feed:"Systems Weekly"' },
        { query: '-feed:"Systems Weekly"' },
        { query: 'from:sec.io' },
        { query: 'category:Infrastructure' },
        { query: 'category:Advisories' },
        { query: '-category:Security' },
        { query: 'before:2026-03-01' },
        { query: 'after:2026-03-01' },
        { query: 'date:2026-03-10' },
        { query: 'date:2026-02-01/2026-03-11' },
        { query: 'date:7d' },
        { query: 'is:unread' },
        { query: 'is:read' },
        { query: 'is:saved' },
        { query: 'is:hidden' },
        { query: 'is:rejected' },
        { query: '-is:read' },
        { query: 'is:unread,saved' },
        { query: 'title:Sandbox' },
        { query: 'intitle:Consensus' },
        { query: 'author:"Grace Hopper"' },
        { query: '-author:Lovelace' },
        { query: 'content:seccomp' },
        { query: 'intext:"ring buffers" is:hidden' },
        { query: 'url:cve-2026-1001' },
        { query: 'inurl:raft-reconfig' },
        { query: 'domain:sec.io' },
        { query: '-domain:sec.io' },
        { query: 'author:Hopper OR author:Lovelace' },
        { query: 'NOT seccomp' },
        { query: 'consensus OR seccomp', sort: 'recent' },
        { query: 'consensus OR seccomp', sort: 'newest' },
        { query: 'consensus OR seccomp', sort: 'oldest' },
        { query: 'after:2026-03-01', sort: 'oldest' },
      ];

      for (const testCase of queriesToCompare) {
        const searchSuffix = testCase.sort
          ? `?q=${encodeURIComponent(testCase.query)}&sort=${testCase.sort}`
          : `?q=${encodeURIComponent(testCase.query)}`;
        const caseEnv =
          testCase.sort != null
            ? await bootOfflinePage({
                pathname: '/search',
                search: searchSuffix,
                articles: rawCorpus,
                metaEntries: [
                  {
                    key: 'layout-feed-summary:admin',
                    value: serializedLayoutSummary,
                  },
                ],
              })
            : env;

        if (caseEnv === env) {
          vi.useFakeTimers();
          try {
            env.query.value = testCase.query;
            env.query.dispatchEvent(new env.LinkedomEvent('input'));
            vi.advanceTimersByTime(150);
          } finally {
            vi.useRealTimers();
          }
        }

        const renderedIds = Array.from(
          caseEnv.results.querySelectorAll('article[data-article-id]'),
        ).map((el) => el.getAttribute('data-article-id'));

        const canonical = searchCachedArticles(canonicalArticles, {
          query: testCase.query,
          sort: testCase.sort === 'newest' ? 'recent' : testCase.sort,
          feeds: feedMeta,
        }).articles.map((item) => item.id);

        expect(
          renderedIds,
          `Search mismatch for query="${testCase.query}" sort="${testCase.sort ?? 'default'}"`,
        ).toEqual(canonical);
      }

      // Verify URL replaceState preserves sort=recent and popstate restores #query
      const urlSyncEnv = await bootOfflinePage({
        pathname: '/search',
        search: '?q=consensus&sort=recent',
        articles: rawCorpus,
        metaEntries: [
          { key: 'layout-feed-summary:admin', value: serializedLayoutSummary },
        ],
      });
      urlSyncEnv.query.focus();
      vi.useFakeTimers();
      try {
        urlSyncEnv.query.value = 'author:Lovelace';
        urlSyncEnv.query.dispatchEvent(new urlSyncEnv.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
      } finally {
        vi.useRealTimers();
      }

      expect(urlSyncEnv.fakeLocation.search).toBe(
        '?q=author%3ALovelace&sort=recent',
      );
      expect(urlSyncEnv.document.activeElement).toBe(urlSyncEnv.query);

      // Simulate browser Back via popstate
      urlSyncEnv.fakeLocation.search = '?q=cafe&sort=recent';
      urlSyncEnv.fakeWindow.dispatch('popstate');
      await urlSyncEnv.flush();

      expect(urlSyncEnv.query.value).toBe('cafe');
      expect(
        Array.from(
          urlSyncEnv.results.querySelectorAll('article[data-article-id]'),
        ).map((el) => el.getAttribute('data-article-id')),
      ).toEqual(['art-sys-unread']);
    });

    it('matches projectOfflineRecovery on /recovery, syncs filter controls to URL, and avoids Restore label on hide_on_open outside /recovery', async () => {
      const feedMeta: SearchFeedMetadata[] = [
        {
          id: 'f-alpha',
          title: 'Alpha Journal',
          enabled: true,
        },
        {
          id: 'f-paused',
          title: 'Paused Gazette',
          enabled: false,
        },
      ];
      const recoveryCorpus: Array<Record<string, unknown>> = [
        {
          id: 'r-manual',
          title: 'Manual Hidden Architecture Note',
          author: 'Grace Hopper',
          feed_id: 'f-alpha',
          feed_title: 'Alpha Journal',
          hidden: true,
          hide_reason: 'manual_hide',
          state_changed_at: 3_000,
          offline_rank_score: 1,
        },
        {
          id: 'r-pref',
          title: 'Preference Muted Digest Item',
          author: 'Ada Lovelace',
          feed_id: 'f-paused',
          // Omit feed_title & feed_enabled on article to test feedMeta fallback
          feed_title: null,
          feed_enabled: null,
          hidden: true,
          hide_reason: 'preference_model',
          state_changed_at: 5_000,
          offline_rank_score: 0.1,
        },
        {
          id: 'r-rejected',
          title: 'Disliked Vendor Release',
          author: 'Vendor Team',
          feed_id: 'f-alpha',
          feed_title: 'Alpha Journal',
          hidden: false,
          thumbs_down: true,
          rejected: true,
          hide_reason: 'rejected',
          state_changed_at: 4_000,
          offline_rank_score: 50,
        },
        {
          id: 'r-open-read',
          title: 'Normal Read Story With Hide On Open',
          author: 'Barbara Liskov',
          feed_id: 'f-alpha',
          feed_title: 'Alpha Journal',
          read: true,
          read_at: 6_000,
          history_cached: true,
          hidden: true,
          hide_on_open: true,
          hide_reason: 'hide_on_open',
          state_changed_at: 9_000,
          offline_rank_score: 100,
        },
      ];

      const env = await bootOfflinePage({
        pathname: '/recovery',
        articles: recoveryCorpus,
        metaEntries: [
          {
            key: 'layout-feed-summary:admin',
            value: JSON.stringify({
              totalFeeds: 2,
              pausedFeeds: 1,
              feedCategories: [],
              feeds: feedMeta,
            }),
          },
        ],
      });

      // Primary navigation includes Recovery with aria-current="page"
      const recoveryNavLink = env.document.querySelector(
        'nav[aria-label="Primary navigation"] a[href="/recovery"]',
      );
      expect(recoveryNavLink?.textContent).toBe('Recovery');
      expect(recoveryNavLink?.getAttribute('aria-current')).toBe('page');

      const canonicalCached = Array.from(
        env.articleStore.values(),
      ) as unknown as CachedArticle[];
      const expectedDefault = projectOfflineRecovery(
        canonicalCached,
        { reason: 'actionable', feedId: '', appliedQuery: '' },
        [],
        feedMeta,
      );

      const getRenderedRecoveryIds = (targetEnv = env) =>
        Array.from(
          targetEnv.results.querySelectorAll('article[data-article-id]'),
        ).map((el) => el.getAttribute('data-article-id'));

      // Default /recovery excludes hide_on_open and sorts by state_changed_at DESC
      expect(getRenderedRecoveryIds()).toEqual(
        expectedDefault.articles.map((a) => a.id),
      );
      expect(getRenderedRecoveryIds()).toEqual([
        'r-pref',
        'r-rejected',
        'r-manual',
      ]);

      // Verify feed select options include (Paused) from layout-feed-summary metadata
      const feedSelect = env.document.getElementById(
        'recovery-feed',
      ) as HTMLSelectElement;
      const optionLabels = Array.from(
        feedSelect.querySelectorAll('option'),
      ).map((opt) => opt.textContent);
      expect(optionLabels).toEqual([
        'All feeds',
        'Alpha Journal (2)',
        'Paused Gazette (Paused) (1)',
      ]);

      // Verify reason buttons and counts match projectOfflineRecovery
      const reasonButtons = Array.from(
        env.document.querySelectorAll('#recovery-reasons button[data-reason]'),
      ) as HTMLButtonElement[];
      expect(
        reasonButtons.map((btn) => ({
          reason: btn.getAttribute('data-reason'),
          pressed: btn.getAttribute('aria-pressed'),
          text: btn.textContent,
        })),
      ).toEqual([
        { reason: 'actionable', pressed: 'true', text: 'Actionable (3)' },
        {
          reason: 'preference_model',
          pressed: 'false',
          text: 'Auto-hidden (1)',
        },
        {
          reason: 'filter_rule',
          pressed: 'false',
          text: 'Filter rule (0)',
        },
        { reason: 'manual_hide', pressed: 'false', text: 'Manual (1)' },
        { reason: 'rejected', pressed: 'false', text: 'Rejected (1)' },
        {
          reason: 'hide_on_open',
          pressed: 'false',
          text: 'Hidden on open (1)',
        },
        { reason: 'all', pressed: 'false', text: 'All (4)' },
      ]);

      // Clicking "Hidden on open" button filters to r-open-read and updates URL via replaceState
      const hideOnOpenBtn = reasonButtons.find(
        (btn) => btn.getAttribute('data-reason') === 'hide_on_open',
      )!;
      hideOnOpenBtn.click();
      await env.flush();

      expect(env.fakeLocation.search).toBe('?reason=hide_on_open');
      expect(getRenderedRecoveryIds()).toEqual(['r-open-read']);
      // On /recovery, r-open-read shows Restore
      const recoveryOpenHideBtn = env.results.querySelector(
        'article[data-article-id="r-open-read"] button[data-action="hide"]',
      );
      expect(recoveryOpenHideBtn?.textContent).toBe('Restore');

      // Typing a DSL query in #recovery-query syncs URL without losing focus
      const allBtn = env.document.querySelector(
        '#recovery-reasons button[data-reason="all"]',
      ) as HTMLButtonElement;
      allBtn.click();
      await env.flush();

      const recoveryQuery = env.document.getElementById(
        'recovery-query',
      ) as HTMLInputElement;
      recoveryQuery.focus();
      vi.useFakeTimers();
      try {
        recoveryQuery.value = 'author:Hopper OR author:Lovelace';
        recoveryQuery.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
      } finally {
        vi.useRealTimers();
      }

      expect(env.document.activeElement).toBe(recoveryQuery);
      expect(env.fakeLocation.search).toBe(
        '?reason=all&q=author%3AHopper+OR+author%3ALovelace',
      );
      const expectedDsl = projectOfflineRecovery(
        canonicalCached,
        {
          reason: 'all',
          feedId: '',
          appliedQuery: 'author:Hopper OR author:Lovelace',
        },
        [],
        feedMeta,
      );
      expect(getRenderedRecoveryIds()).toEqual(
        expectedDsl.articles.map((a) => a.id),
      );

      // Verify ?kind=hidden and ?kind=rejected URL support + popstate
      env.fakeLocation.search = '?kind=hidden';
      env.fakeWindow.dispatch('popstate');
      await env.flush();
      expect(getRenderedRecoveryIds()).toEqual([
        'r-open-read',
        'r-pref',
        'r-manual',
      ]);

      env.fakeLocation.search = '?kind=rejected&feedId=f-alpha';
      env.fakeWindow.dispatch('popstate');
      await env.flush();
      expect(getRenderedRecoveryIds()).toEqual(['r-rejected']);

      // Verify outside /recovery (/history and /articles/:id), hide_on_open read stories say "Hide" instead of "Restore"
      const historyEnv = await bootOfflinePage({
        pathname: '/history',
        articles: recoveryCorpus,
      });
      const historyHideBtn = historyEnv.results.querySelector(
        'article[data-article-id="r-open-read"] button[data-action="hide"]',
      );
      expect(historyHideBtn?.textContent).toBe('Hide');

      const searchReadEnv = await bootOfflinePage({
        pathname: '/search',
        search: '?q=is%3Aread',
        articles: recoveryCorpus,
      });
      const searchHideBtn = searchReadEnv.results.querySelector(
        'article[data-article-id="r-open-read"] button[data-action="hide"]',
      );
      expect(searchHideBtn?.textContent).toBe('Hide');

      const detailEnv = await bootOfflinePage({
        pathname: '/articles/r-open-read',
        articles: recoveryCorpus,
      });
      const detailHideBtn = detailEnv.results.querySelector(
        'button[data-action="hide"]',
      );
      expect(detailHideBtn?.textContent).toBe('Hide');
    });

    it('renders full digest briefing sections, themes, story reasons, uncertainty, and interactive triage actions on /digest', async () => {
      const env = await bootOfflinePage({
        pathname: '/digest',
        articles: [
          {
            id: 'dig-cached-1',
            title: 'Cached Distributed Consensus Breakthrough',
            url: 'https://systems.example.org/consensus',
            summary: 'Original cached summary.',
            feed_title: 'Systems Weekly',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
        digests: [
          {
            id: 'briefing-7',
            updatedAt: 20_000,
            payload: {
              windowDays: 7,
              category: '',
              feedId: null,
              aiGenerated: true,
              synthesisStatus: 'ai',
              briefing: {
                headline: 'Weekly Systems & Security Briefing',
                summary:
                  'Consensus protocols hardened while kernel sandboxing saw new advisories.',
                takeaways: [
                  'Quorum leases cut read tail latency by 40%.',
                  'Seccomp profiles require updated eBPF bounds checks.',
                ],
                uncertainty: [
                  'Benchmark numbers from vendor whitepapers await independent reproduction.',
                ],
                topSignal: [
                  {
                    article: {
                      id: 'dig-cached-1',
                      title: 'Cached Distributed Consensus Breakthrough',
                    },
                    reason: 'Highest-impact architectural shift this week.',
                  },
                ],
                worthYourTime: [
                  {
                    article: {
                      id: 'dig-synth-2',
                      title: 'Synthesized Deep-Dive on Memory Safety',
                      url: 'https://sec.example.org/memory-safety',
                      summary: 'Formal capabilities in systems languages.',
                      feed_title: 'Security Dispatch',
                    },
                    reason: 'Essential background for upcoming kernel changes.',
                  },
                ],
                whatChanged: [
                  {
                    article: {
                      id: 'dig-synth-3',
                      title: 'Updated Advisory CVE-2026-2048',
                      url: 'https://sec.example.org/cve-2026-2048',
                    },
                    reason: 'Upstream patch landed in stable tree.',
                  },
                ],
              },
              themes: [
                {
                  name: 'Fault-Tolerant Storage',
                  summary:
                    'Replication protocols are converging on lease-based reads.',
                  articles: [
                    {
                      id: 'dig-cached-1',
                      title: 'Cached Distributed Consensus Breakthrough',
                    },
                  ],
                },
              ],
              allArticles: [
                {
                  id: 'dig-cached-1',
                  title: 'Cached Distributed Consensus Breakthrough',
                },
                {
                  id: 'dig-synth-2',
                  title: 'Synthesized Deep-Dive on Memory Safety',
                },
              ],
            },
          },
        ],
      });

      expect(env.heading.textContent).toBe(
        'Weekly Systems & Security Briefing',
      );
      expect(env.results.textContent).toContain(
        'Consensus protocols hardened while kernel sandboxing saw new advisories.',
      );
      expect(env.results.textContent).toContain(
        'Quorum leases cut read tail latency by 40%.',
      );
      expect(env.results.textContent).toContain(
        'Benchmark numbers from vendor whitepapers await independent reproduction.',
      );
      expect(env.results.textContent).toContain(
        'Highest-impact architectural shift this week.',
      );
      expect(env.results.textContent).toContain(
        'Essential background for upcoming kernel changes.',
      );
      expect(env.results.textContent).toContain(
        'Upstream patch landed in stable tree.',
      );
      expect(env.results.textContent).toContain('Fault-Tolerant Storage');
      expect(env.results.textContent).toContain(
        'Replication protocols are converging on lease-based reads.',
      );

      const sectionKeys = Array.from(
        env.results.querySelectorAll('section[data-digest-section]'),
      ).map((sec) => sec.getAttribute('data-digest-section'));
      expect(sectionKeys).toEqual([
        'takeaways',
        'uncertainty',
        'top-signal',
        'worth-your-time',
        'what-changed',
        'themes',
        'all-articles',
      ]);

      // Triage action on pre-cached story updates all occurrences, preserves focus, and writes outbox
      const topSignalSaveBtn = env.results.querySelector(
        'section[data-digest-section="top-signal"] article[data-article-id="dig-cached-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(topSignalSaveBtn.textContent).toBe('Save');
      topSignalSaveBtn.focus();
      topSignalSaveBtn.click();
      await env.flush();

      const updatedTopSignalSaveBtn = env.results.querySelector(
        'section[data-digest-section="top-signal"] article[data-article-id="dig-cached-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      const updatedThemeSaveBtn = env.results.querySelector(
        'section[data-digest-section="themes"] article[data-article-id="dig-cached-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(updatedTopSignalSaveBtn.textContent).toBe('Unsave');
      expect(updatedThemeSaveBtn.textContent).toBe('Unsave');
      expect(env.document.activeElement).toBe(updatedTopSignalSaveBtn);
      expect(env.articleStore.get('admin\u0000dig-cached-1')).toMatchObject({
        saved: true,
      });

      // Triage action on digest-only story (dig-synth-2) synthesizes cached record and queues outbox mutation
      const synthReadBtn = env.results.querySelector(
        'section[data-digest-section="worth-your-time"] article[data-article-id="dig-synth-2"] button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(synthReadBtn.textContent).toBe('Mark read');
      synthReadBtn.click();
      await env.flush();

      expect(env.articleStore.get('admin\u0000dig-synth-2')).toMatchObject({
        id: 'dig-synth-2',
        read: true,
        history_cached: true,
      });
      expect(env.outboxStore.size).toBe(2);
    });

    it('renders collapsible Table of contents outline and full local TTS + MediaSession + paragraph tap + auto-advance in static/offline.js without network calls', async () => {
      const fetchSpy = vi.fn(async () => {
        throw new Error('Unexpected network request while offline');
      });
      const localMap = new Map<string, string>();
      const sessionMap = new Map<string, string>();
      const makeStore = (map: Map<string, string>) => ({
        get length() {
          return map.size;
        },
        clear: () => map.clear(),
        getItem: (k: string) => map.get(k) ?? null,
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        removeItem: (k: string) => {
          map.delete(k);
        },
        setItem: (k: string, v: string) => {
          map.set(k, String(v));
        },
      });

      const voices = [
        {
          voiceURI: 'voice.en.samantha',
          name: 'Samantha',
          lang: 'en-US',
          localService: true,
          default: true,
        },
        {
          voiceURI: 'voice.fr.thomas',
          name: 'Thomas',
          lang: 'fr-FR',
          localService: true,
          default: false,
        },
      ];
      const utterances: Array<{
        text: string;
        rate: number;
        lang: string;
        voice: unknown;
        onend: (() => void) | null;
        onerror: (() => void) | null;
      }> = [];
      let synthPaused = false;
      const synth = {
        get paused() {
          return synthPaused;
        },
        getVoices: () => voices,
        cancel: vi.fn(() => {
          synthPaused = false;
        }),
        pause: vi.fn(() => {
          synthPaused = true;
        }),
        resume: vi.fn(() => {
          synthPaused = false;
        }),
        speak: vi.fn((u) => {
          synthPaused = false;
          utterances.push(u);
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      class MockUtterance {
        text: string;
        rate = 1;
        lang = '';
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text = '') {
          this.text = text;
        }
      }
      const mediaActions = new Map<string, (() => void) | null>();
      const mediaSession = {
        metadata: null as unknown,
        playbackState: 'none',
        setActionHandler: (action: string, handler: (() => void) | null) => {
          mediaActions.set(action, handler);
        },
      };
      class MockMediaMetadata {
        title: string;
        artist: string;
        album: string;
        artwork: unknown[];
        constructor(init: Record<string, unknown>) {
          this.title = String(init.title ?? '');
          this.artist = String(init.artist ?? '');
          this.album = String(init.album ?? '');
          this.artwork = Array.isArray(init.artwork) ? init.artwork : [];
        }
      }

      sessionMap.set(
        'feed-me-maybe:reader-queue',
        JSON.stringify({ ids: ['off-1', 'off-2'] }),
      );

      const env = await bootOfflinePage({
        pathname: '/articles/off-1',
        onLine: false,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        navigatorExtras: {
          language: 'en-US',
          mediaSession,
        },
        windowExtras: {
          localStorage: makeStore(localMap),
          sessionStorage: makeStore(sessionMap),
          speechSynthesis: synth,
          SpeechSynthesisUtterance: MockUtterance,
          MediaMetadata: MockMediaMetadata,
        },
        articles: [
          {
            id: 'off-1',
            title: 'Offline Architecture Guide',
            author: 'Grace Hopper',
            feed_title: 'Systems Weekly',
            image_url: 'https://cdn.example.com/arch.png',
            url: 'https://example.com/off-1',
            offline_rank_score: 20,
            content:
              '<h1>Offline Architecture Guide</h1><h2>Storage Layer</h2><p id="p-first">IndexedDB stores cached articles locally.</p><h3>Outbox Queue</h3><p id="p-second">Mutations replay when connectivity returns.</p>',
          },
          {
            id: 'off-2',
            title: 'Second Offline Essay',
            feed_title: 'Systems Weekly',
            url: 'https://example.com/off-2',
            offline_rank_score: 10,
            content: '<p>Single paragraph without multiple headings.</p>',
          },
        ],
      });

      // 1. Table of contents outline (>= 2 non-duplicate headings)
      const outlineNav = env.results.querySelector(
        'nav[aria-label="Table of contents"]',
      );
      expect(outlineNav).not.toBeNull();
      const outlineToggle = outlineNav!.querySelector(
        '[data-offline-outline-toggle]',
      ) as HTMLButtonElement;
      const outlineList = outlineNav!.querySelector(
        '#offline-reader-outline-list',
      ) as HTMLElement;
      expect(outlineToggle.textContent).toBe('Table of contents (2)');
      expect(outlineList.hidden).toBe(true);
      outlineToggle.click();
      expect(outlineList.hidden).toBe(false);
      expect(outlineToggle.getAttribute('aria-expanded')).toBe('true');

      const secondHeadingLink = outlineList.querySelectorAll('a')[1]!;
      expect(secondHeadingLink.textContent).toBe('Outbox Queue');
      secondHeadingLink.dispatchEvent(
        new env.LinkedomEvent('click', { bubbles: true, cancelable: true }),
      );
      expect(env.scrolledIds).toContain('user-content-outbox-queue');

      // 2. Grouped Voice selector & local TTS controls
      const voiceSelect = env.results.querySelector(
        '[data-offline-speech-voice]',
      ) as HTMLSelectElement;
      expect(voiceSelect.querySelectorAll('optgroup').length).toBe(2);

      const listenBtn = env.results.querySelector(
        '[data-offline-speech-toggle]',
      ) as HTMLButtonElement;
      expect(listenBtn.textContent).toBe('Listen');
      listenBtn.click();

      expect(utterances.length).toBe(1);
      expect(utterances[0]?.text).toBe('Offline Architecture Guide');
      expect(env.heading.getAttribute('data-tts-active')).toBe('true');

      // MediaSession metadata & handlers populated
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaSession.metadata).toMatchObject({
        title: 'Offline Architecture Guide',
        artist: 'Grace Hopper',
        album: 'Systems Weekly',
      });

      // Increase speed & change voice while speaking -> immediately re-speaks current block
      (
        env.results.querySelector(
          '[data-offline-speech-faster]',
        ) as HTMLButtonElement
      ).click();
      expect(localMap.get('feed-me-maybe:speech-rate')).toBe('1.25');

      for (const opt of Array.from(voiceSelect.querySelectorAll('option'))) {
        opt.selected = opt.value === 'voice.fr.thomas';
      }
      voiceSelect.dispatchEvent(new env.LinkedomEvent('change'));
      expect(localMap.get('feed-me-maybe:speech-voice')).toBe(
        'voice.fr.thomas',
      );
      expect(utterances.at(-1)?.voice).toEqual(voices[1]);
      expect(utterances.at(-1)?.rate).toBe(1.25);

      // 3. Tap paragraph to jump speech immediately while keeping rate & voice
      const pSecond = env.results.querySelectorAll(
        '.article-body p',
      )[1] as HTMLElement;
      expect(pSecond).toBeDefined();
      const clickEv = new env.LinkedomEvent('click', {
        bubbles: true,
        cancelable: true,
      }) as Event & { button?: number };
      clickEv.button = 0;
      pSecond.dispatchEvent(clickEv);

      expect(utterances.at(-1)?.text).toBe(
        'Mutations replay when connectivity returns.',
      );
      expect(utterances.at(-1)?.rate).toBe(1.25);
      expect(utterances.at(-1)?.voice).toEqual(voices[1]);
      expect(pSecond.getAttribute('data-tts-active')).toBe('true');

      // 4. Enable Auto-advance and finish final block -> transitions to off-2 at block 0 with zero network calls
      (
        env.results.querySelector(
          '[data-offline-speech-auto-advance]',
        ) as HTMLButtonElement
      ).click();
      expect(localMap.get('feed-me-maybe:speech-auto-advance')).toBe('true');

      utterances.at(-1)?.onend?.();
      await env.flush();

      expect(env.locationNavigations).toEqual([]);
      expect(env.historyCalls).toContain('/articles/off-2');
      expect(env.fakeLocation.pathname).toBe('/articles/off-2');
      expect(env.heading.textContent).toBe('Second Offline Essay');
      expect(utterances.at(-1)?.text).toBe('Second Offline Essay');
      // Single-heading/no-heading article omits Table of contents
      expect(
        env.results.querySelector('nav[aria-label="Table of contents"]'),
      ).toBeNull();

      // 5. Stop cancels active utterance and clears MediaSession; zero fetch calls occurred
      (
        env.results.querySelector(
          '[data-offline-speech-stop]',
        ) as HTMLButtonElement
      ).click();
      expect(synth.cancel).toHaveBeenCalled();
      expect(mediaSession.playbackState).toBe('none');
      expect(mediaSession.metadata).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('keeps a direct offline copy in a stable queue of distinct stories as opening hides each article', async () => {
      const actions = new Map<string, (() => void) | null>();
      const utterances: Array<{ onend: () => void }> = [];
      const first = {
        offline_story_key: 'first',
        offline_rank_score: 80,
        offline_base_rank_score: 90,
      };
      const second = {
        offline_story_key: 'second',
        offline_rank_score: 60,
        offline_base_rank_score: 70,
      };
      const env = await bootOfflinePage({
        pathname: '/articles/alternate',
        metaEntries: [{ key: 'hide-on-open:admin', value: true }],
        navigatorExtras: {
          mediaSession: {
            setActionHandler: (name: string, action: (() => void) | null) =>
              actions.set(name, action),
          },
        },
        windowExtras: {
          speechSynthesis: {
            getVoices: () => [],
            cancel: vi.fn(),
            speak: (speech: { onend: () => void }) => utterances.push(speech),
          },
          SpeechSynthesisUtterance: class {},
        },
        articles: [
          {
            id: 'alternate',
            ...first,
            offline_base_rank_score: 5,
            published_at: 10,
            content: '<p>Body.</p>',
          },
          { id: 'first-leader', ...first, published_at: 20 },
          { id: 'hidden', offline_rank_score: 75, feed_hide_globally: true },
          {
            id: 'second-copy',
            ...second,
            offline_base_rank_score: 10,
            published_at: 40,
          },
          { id: 'second-leader', ...second, published_at: 30 },
          { id: 'last', offline_rank_score: 50 },
        ],
      });
      expect(env.heading.textContent).toBe('Title alternate');
      env.results
        .querySelector<HTMLButtonElement>('[data-offline-speech-auto-advance]')!
        .click();
      env.results
        .querySelector<HTMLButtonElement>('[data-offline-speech-toggle]')!
        .click();
      expect(actions.get('previoustrack')).toBeNull();
      utterances.at(-1)!.onend(); // title
      utterances.at(-1)!.onend(); // body
      await env.flush();
      expect(env.heading.textContent).toBe('Title second-leader');
      actions.get('nexttrack')?.();
      await env.flush();
      expect(env.heading.textContent).toBe('Title last');
      expect(actions.get('nexttrack')).toBeNull();
      actions.get('previoustrack')?.();
      await env.flush();
      expect(env.heading.textContent).toBe('Title second-leader');
      actions.get('previoustrack')?.();
      await env.flush();
      expect(env.heading.textContent).toBe('Title alternate');
    });

    it('navigates between offline neighbors via MediaSession nexttrack and previoustrack using history.replaceState without location.pathname writes', async () => {
      const fetchSpy = vi.fn(async () => {
        throw new Error('Unexpected network request while offline');
      });
      const localMap = new Map<string, string>();
      const sessionMap = new Map<string, string>();
      const makeStore = (map: Map<string, string>) => ({
        get length() {
          return map.size;
        },
        clear: () => map.clear(),
        getItem: (k: string) => map.get(k) ?? null,
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        removeItem: (k: string) => {
          map.delete(k);
        },
        setItem: (k: string, v: string) => {
          map.set(k, String(v));
        },
      });

      const utterances: Array<{
        text: string;
        onend: (() => void) | null;
        onerror: (() => void) | null;
      }> = [];
      const synth = {
        paused: false,
        getVoices: () => [],
        cancel: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        speak: vi.fn((u) => {
          utterances.push(u);
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      class MockUtterance {
        text: string;
        rate = 1;
        lang = '';
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text = '') {
          this.text = text;
        }
      }
      const mediaActions = new Map<string, (() => void) | null>();
      const mediaSession = {
        metadata: null as unknown,
        playbackState: 'none',
        setActionHandler: (action: string, handler: (() => void) | null) => {
          mediaActions.set(action, handler);
        },
      };
      class MockMediaMetadata {
        title: string;
        artist: string;
        album: string;
        artwork: unknown[];
        constructor(init: Record<string, unknown>) {
          this.title = String(init.title ?? '');
          this.artist = String(init.artist ?? '');
          this.album = String(init.album ?? '');
          this.artwork = Array.isArray(init.artwork) ? init.artwork : [];
        }
      }

      sessionMap.set(
        'feed-me-maybe:reader-queue',
        JSON.stringify({ ids: ['off-1', 'off-2'] }),
      );

      const env = await bootOfflinePage({
        pathname: '/articles/off-1',
        hash: '#stale-heading',
        onLine: false,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        navigatorExtras: {
          language: 'en-US',
          mediaSession,
        },
        windowExtras: {
          localStorage: makeStore(localMap),
          sessionStorage: makeStore(sessionMap),
          speechSynthesis: synth,
          SpeechSynthesisUtterance: MockUtterance,
          MediaMetadata: MockMediaMetadata,
        },
        articles: [
          {
            id: 'off-1',
            offline_story_key: 'same-explicit-queue-story',
            title: 'First Offline Essay',
            feed_title: 'Systems Weekly',
            url: 'https://example.com/off-1',
            offline_rank_score: 20,
            content: '<p>First essay body.</p>',
          },
          {
            id: 'off-2',
            offline_story_key: 'same-explicit-queue-story',
            title: 'Second Offline Essay',
            feed_title: 'Systems Weekly',
            url: 'https://example.com/off-2',
            offline_rank_score: 10,
            content: '<p>Second essay body.</p>',
          },
        ],
      });

      const listenBtn = env.results.querySelector(
        '[data-offline-speech-toggle]',
      ) as HTMLButtonElement;
      listenBtn.click();

      expect(utterances.at(-1)?.text).toBe('First Offline Essay');
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaActions.get('nexttrack')).toBeTypeOf('function');

      // MediaSession nexttrack jumps in-place without location.pathname navigation and restarts speech
      mediaActions.get('nexttrack')?.();
      await env.flush();

      expect(env.locationNavigations).toEqual([]);
      expect(env.historyCalls).toEqual(['/articles/off-2']);
      expect(env.fakeLocation.pathname).toBe('/articles/off-2');
      expect(env.fakeLocation.hash).toBe('');
      expect(env.heading.textContent).toBe('Second Offline Essay');
      expect(utterances.at(-1)?.text).toBe('Second Offline Essay');
      expect(mediaSession.playbackState).toBe('playing');
      expect(mediaActions.get('previoustrack')).toBeTypeOf('function');

      // MediaSession previoustrack jumps back in-place without location.pathname navigation and restarts speech
      mediaActions.get('previoustrack')?.();
      await env.flush();

      expect(env.locationNavigations).toEqual([]);
      expect(env.historyCalls).toEqual(['/articles/off-2', '/articles/off-1']);
      expect(env.fakeLocation.pathname).toBe('/articles/off-1');
      expect(env.heading.textContent).toBe('First Offline Essay');
      expect(utterances.at(-1)?.text).toBe('First Offline Essay');
      expect(mediaSession.playbackState).toBe('playing');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('uses aria-disabled boundary guards, relocates focus to toggleSpeechBtn on Stop and onend, and includes focus-visible CSS in static/offline.html', async () => {
      const offlineHtml = readFileSync(
        resolve(root, 'static/offline.html'),
        'utf-8',
      );
      expect(offlineHtml).toContain("button[aria-disabled='true']");
      expect(offlineHtml).toContain(
        "button[aria-disabled='true']:focus-visible",
      );

      const localMap = new Map<string, string>();
      const makeStore = (map: Map<string, string>) => ({
        get length() {
          return map.size;
        },
        clear: () => map.clear(),
        getItem: (k: string) => map.get(k) ?? null,
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        removeItem: (k: string) => {
          map.delete(k);
        },
        setItem: (k: string, v: string) => {
          map.set(k, String(v));
        },
      });

      const utterances: Array<{
        text: string;
        rate: number;
        onend: (() => void) | null;
        onerror: (() => void) | null;
      }> = [];
      const synth = {
        paused: false,
        getVoices: () => [],
        cancel: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        speak: vi.fn((u) => {
          utterances.push(u);
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      class MockUtterance {
        text: string;
        rate = 1;
        lang = '';
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text = '') {
          this.text = text;
        }
      }

      const env = await bootOfflinePage({
        pathname: '/articles/off-focus-1',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(localMap),
          speechSynthesis: synth,
          SpeechSynthesisUtterance: MockUtterance,
          history: { replaceState: vi.fn() },
        },
        articles: [
          {
            id: 'off-focus-1',
            title: 'Offline Focus Story',
            url: 'https://example.com/off-focus-1',
            content: '<p>One spoken body paragraph.</p>',
          },
        ],
      });

      const toggleBtn = env.results.querySelector(
        '[data-offline-speech-toggle]',
      ) as HTMLButtonElement;
      const stopBtn = env.results.querySelector(
        '[data-offline-speech-stop]',
      ) as HTMLButtonElement;
      const prevBtn = env.results.querySelector(
        '[data-offline-speech-prev]',
      ) as HTMLButtonElement;
      const nextBtn = env.results.querySelector(
        '[data-offline-speech-next]',
      ) as HTMLButtonElement;
      const slowerBtn = env.results.querySelector(
        '[data-offline-speech-slower]',
      ) as HTMLButtonElement;
      const fasterBtn = env.results.querySelector(
        '[data-offline-speech-faster]',
      ) as HTMLButtonElement;

      // Track activeElement reliably in LinkeDOM
      let activeEl: Element | null = env.document.body;
      Object.defineProperty(env.document, 'activeElement', {
        configurable: true,
        get: () => activeEl,
      });
      for (const btn of [
        toggleBtn,
        stopBtn,
        prevBtn,
        nextBtn,
        slowerBtn,
        fasterBtn,
      ]) {
        btn.focus = () => {
          activeEl = btn;
        };
      }

      // Start playback -> Previous is aria-disabled="true" (never native disabled)
      toggleBtn.focus();
      toggleBtn.click();
      expect(prevBtn.disabled).toBe(false);
      expect(prevBtn.getAttribute('aria-disabled')).toBe('true');
      expect(nextBtn.disabled).toBe(false);
      expect(nextBtn.getAttribute('aria-disabled')).toBe('false');

      // Guarded click/Enter/Space blocked on aria-disabled="true", Tab allowed
      prevBtn.focus();
      const countBeforePrev = utterances.length;
      const clickEv = new env.LinkedomEvent('click', {
        bubbles: true,
        cancelable: true,
      });
      prevBtn.dispatchEvent(clickEv);
      expect(clickEv.defaultPrevented).toBe(true);
      expect(utterances.length).toBe(countBeforePrev);

      const enterEv = new env.LinkedomEvent('keydown', {
        bubbles: true,
        cancelable: true,
      }) as Event & { key?: string };
      enterEv.key = 'Enter';
      prevBtn.dispatchEvent(enterEv);
      expect(enterEv.defaultPrevented).toBe(true);

      const spaceEv = new env.LinkedomEvent('keydown', {
        bubbles: true,
        cancelable: true,
      }) as Event & { key?: string };
      spaceEv.key = ' ';
      prevBtn.dispatchEvent(spaceEv);
      expect(spaceEv.defaultPrevented).toBe(true);

      const tabEv = new env.LinkedomEvent('keydown', {
        bubbles: true,
        cancelable: true,
      }) as Event & { key?: string };
      tabEv.key = 'Tab';
      prevBtn.dispatchEvent(tabEv);
      expect(tabEv.defaultPrevented).toBe(false);

      // Step Slower to minimum speed -> aria-disabled="true" without native disabled
      slowerBtn.focus();
      for (let step = 0; step < 8; step += 1) {
        if (slowerBtn.getAttribute('aria-disabled') === 'true') break;
        slowerBtn.click();
      }
      expect(slowerBtn.disabled).toBe(false);
      expect(slowerBtn.getAttribute('aria-disabled')).toBe('true');
      expect(env.document.activeElement).toBe(slowerBtn);

      // Step Faster to maximum speed -> aria-disabled="true" without native disabled
      fasterBtn.focus();
      for (let step = 0; step < 12; step += 1) {
        if (fasterBtn.getAttribute('aria-disabled') === 'true') break;
        fasterBtn.click();
      }
      expect(fasterBtn.disabled).toBe(false);
      expect(fasterBtn.getAttribute('aria-disabled')).toBe('true');
      expect(env.document.activeElement).toBe(fasterBtn);

      // Activating Stop relocates focus to toggleSpeechBtn before hiding Stop
      stopBtn.focus();
      expect(env.document.activeElement).toBe(stopBtn);
      stopBtn.click();
      expect(stopBtn.hidden).toBe(true);
      expect(env.document.activeElement).toBe(toggleBtn);
      expect(toggleBtn.textContent).toBe('Listen');

      // Natural playback completion (onend) while focused on Next relocates focus to toggleSpeechBtn
      toggleBtn.click();
      nextBtn.focus();
      nextBtn.click();
      expect(nextBtn.getAttribute('aria-disabled')).toBe('true');
      expect(env.document.activeElement).toBe(nextBtn);

      utterances.at(-1)?.onend?.();
      expect(nextBtn.hidden).toBe(true);
      expect(env.document.activeElement).toBe(toggleBtn);
      expect(toggleBtn.textContent).toBe('Listen');
    });

    it('preserves filter_rule hides across open with hideOnOpen, unread, recovery, and /history', async () => {
      const baseArticle = {
        id: 'filter-rule-1',
        title: 'Rule Blocked Story',
        feed_id: 'f-alpha',
        feed_title: 'Alpha Journal',
        read: false,
        saved: false,
        hidden: true,
        hide_reason: 'filter_rule',
        state_changed_at: 4_000,
      };
      const pendingOpenMutation = {
        id: 'mut-open-filter-rule-1',
        idempotencyKey: 'filter-rule-1:open',
        scope: 'admin',
        articleId: 'filter-rule-1',
        type: 'open',
        hideOnOpen: true,
        dedupeKey: 'filter-rule-1:open',
        sequence: 1,
        queuedAt: 5_000,
        attempts: 0,
        nextAttemptAt: 0,
        state: 'pending',
      };

      // 1. /recovery with a queued open (hideOnOpen: true) keeps filter_rule actionable
      const recoveryEnv = await bootOfflinePage({
        pathname: '/recovery',
        metaEntries: [{ key: 'hide-on-open:admin', value: 'true' }],
        articles: [baseArticle],
        outbox: [pendingOpenMutation],
      });
      const renderedRecoveryIds = Array.from(
        recoveryEnv.results.querySelectorAll('article[data-article-id]'),
      ).map((el) => el.getAttribute('data-article-id'));
      expect(renderedRecoveryIds).toEqual(['filter-rule-1']);
      const filterRuleBtn = recoveryEnv.document.querySelector(
        '#recovery-reasons button[data-reason="filter_rule"]',
      );
      expect(filterRuleBtn?.textContent).toBe('Filter rule (1)');

      // 2. /history excludes the filter_rule story after open (and with stale hide_on_open: true)
      const historyEnv = await bootOfflinePage({
        pathname: '/history',
        metaEntries: [{ key: 'hide-on-open:admin', value: 'true' }],
        articles: [
          baseArticle,
          {
            ...baseArticle,
            id: 'filter-rule-stale',
            read: true,
            read_at: 5_000,
            hide_on_open: true,
          },
        ],
        outbox: [pendingOpenMutation],
      });
      expect(
        historyEnv.results.querySelectorAll('article[data-article-id]').length,
      ).toBe(0);

      // 3. Opening in reader and marking unread preserves hidden: true and hide_reason: 'filter_rule'
      // even if a stale hide_on_open: true flag was present on the cached record
      const readerEnv = await bootOfflinePage({
        pathname: '/articles/filter-rule-1',
        metaEntries: [{ key: 'hide-on-open:admin', value: 'true' }],
        articles: [
          {
            ...baseArticle,
            read: true,
            read_at: 5_000,
            hide_on_open: true,
          },
        ],
      });

      const readToggleBtn = readerEnv.results.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(readToggleBtn.textContent).toBe('Mark unread');
      readToggleBtn.click();
      await readerEnv.flush();

      const afterUnreadRecord = readerEnv.articleStore.get(
        'admin\u0000filter-rule-1',
      );
      expect(afterUnreadRecord).toMatchObject({
        read: false,
        hidden: true,
        hide_reason: 'filter_rule',
      });

      // Recovery still shows the item as actionable under filter_rule after marking unread
      const recoveryAfterUnreadEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: [
          {
            ...afterUnreadRecord,
            id: 'filter-rule-1',
          },
        ],
      });
      expect(
        Array.from(
          recoveryAfterUnreadEnv.results.querySelectorAll(
            'article[data-article-id]',
          ),
        ).map((el) => el.getAttribute('data-article-id')),
      ).toEqual(['filter-rule-1']);
      expect(
        recoveryAfterUnreadEnv.document.querySelector(
          '#recovery-reasons button[data-reason="filter_rule"]',
        )?.textContent,
      ).toBe('Filter rule (1)');
    });

    it('reads hide-on-open:<scope> in offline reader, collapses open -> unread -> read, and updates boosted across reactions', async () => {
      // 1. Default / enabled hide-on-open:<scope> queues 'open' with hideOnOpen: true, hides unsaved article locally,
      // and open -> Mark unread -> Mark read collapses to ['read'] with hidden = false
      const hideEnabledEnv = await bootOfflinePage({
        pathname: '/articles/open-hide-1',
        metaEntries: [{ key: 'hide-on-open:admin', value: 'true' }],
        articles: [
          {
            id: 'open-hide-1',
            title: 'Auto-Hidden Reader Story',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      });

      const initialMutations = Array.from(hideEnabledEnv.outboxStore.values());
      expect(initialMutations).toMatchObject([
        {
          articleId: 'open-hide-1',
          type: 'open',
          hideOnOpen: true,
        },
      ]);
      expect(
        hideEnabledEnv.articleStore.get('admin\u0000open-hide-1'),
      ).toMatchObject({
        read: true,
        hidden: true,
        hide_on_open: true,
        hide_reason: 'hide_on_open',
      });

      // Mark unread -> clears hide_on_open and supersedes open (cancelledOpen: true)
      (
        hideEnabledEnv.results.querySelector(
          'button[data-action="read"]',
        ) as HTMLButtonElement
      ).click();
      await hideEnabledEnv.flush();
      expect(
        Array.from(hideEnabledEnv.outboxStore.values()).map((m) => m.type),
      ).toEqual(['unread']);
      expect(
        hideEnabledEnv.articleStore.get('admin\u0000open-hide-1'),
      ).toMatchObject({
        read: false,
        hidden: false,
        hide_on_open: false,
        hide_reason: null,
      });

      // Mark read -> collapses [open, unread, read] to ['read'] instead of ['unread', 'read']
      (
        hideEnabledEnv.results.querySelector(
          'button[data-action="read"]',
        ) as HTMLButtonElement
      ).click();
      await hideEnabledEnv.flush();
      expect(
        Array.from(hideEnabledEnv.outboxStore.values()).map((m) => m.type),
      ).toEqual(['read']);
      expect(
        hideEnabledEnv.articleStore.get('admin\u0000open-hide-1'),
      ).toMatchObject({
        read: true,
        hidden: false,
      });

      // 2. hide-on-open:<scope> = 'false' queues 'open' with hideOnOpen: false and keeps article visible
      const hideDisabledEnv = await bootOfflinePage({
        pathname: '/articles/open-keep-1',
        metaEntries: [{ key: 'hide-on-open:admin', value: 'false' }],
        articles: [
          {
            id: 'open-keep-1',
            title: 'Visible Reader Story',
            read: false,
            saved: false,
            hidden: false,
          },
        ],
      });
      expect(Array.from(hideDisabledEnv.outboxStore.values())).toMatchObject([
        {
          articleId: 'open-keep-1',
          type: 'open',
          hideOnOpen: false,
        },
      ]);
      expect(
        hideDisabledEnv.articleStore.get('admin\u0000open-keep-1'),
      ).toMatchObject({
        read: true,
        hidden: false,
      });

      // 3. Reaction folding updates article.boosted across boost, thumbs_up (from rejected), unthumbs_up, and thumbs_down,
      // and Restore on a queued thumbs_down retains ['unthumbs_up', 'restore']
      const reactionEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: [
          {
            id: 'rx-boost',
            title: 'Boosted Story',
            boosted: false,
            thumbs_up: false,
          },
          {
            id: 'rx-unboost',
            title: 'Unboosted Story',
            boosted: true,
            thumbs_up: true,
          },
          {
            id: 'rx-rejected-up',
            title: 'Rejected Then Liked',
            boosted: true,
            thumbs_down: true,
            rejected: true,
            hidden: true,
          },
          {
            id: 'rx-down-restore',
            title: 'Disliked Pending Restore',
            boosted: true,
            thumbs_up: true,
            hidden: false,
          },
        ],
        outbox: [
          {
            id: 'm-boost',
            articleId: 'rx-boost',
            type: 'boost',
            dedupeKey: 'rx-boost:thumbs_up',
            sequence: 1,
            queuedAt: 100,
            attempts: 0,
            nextAttemptAt: 100,
            state: 'pending',
          },
          {
            id: 'm-unboost',
            articleId: 'rx-unboost',
            type: 'unthumbs_up',
            dedupeKey: 'rx-unboost:thumbs_up',
            sequence: 2,
            queuedAt: 101,
            attempts: 0,
            nextAttemptAt: 101,
            state: 'pending',
          },
          {
            id: 'm-rej-up',
            articleId: 'rx-rejected-up',
            type: 'thumbs_up',
            dedupeKey: 'rx-rejected-up:thumbs_up',
            sequence: 3,
            queuedAt: 102,
            attempts: 0,
            nextAttemptAt: 102,
            state: 'pending',
          },
          {
            id: 'm-down',
            articleId: 'rx-down-restore',
            type: 'thumbs_down',
            dedupeKey: 'rx-down-restore:hide',
            sequence: 4,
            queuedAt: 103,
            attempts: 0,
            nextAttemptAt: 103,
            state: 'pending',
          },
        ],
      });

      // Clicking Restore on rx-down-restore in /recovery replaces thumbs_down and emits companion unthumbs_up
      const restoreCard = reactionEnv.results.querySelector(
        'article[data-article-id="rx-down-restore"]',
      ) as HTMLElement;
      expect(restoreCard).not.toBeNull();
      (
        restoreCard.querySelector(
          'button[data-action="hide"]',
        ) as HTMLButtonElement
      ).click();
      await reactionEnv.flush();

      const rxDownMutations = Array.from(reactionEnv.outboxStore.values())
        .filter((item) => item.articleId === 'rx-down-restore')
        .sort((a, b) => Number(a.sequence) - Number(b.sequence));
      expect(rxDownMutations.map((item) => item.type)).toEqual([
        'unthumbs_up',
        'restore',
      ]);
      expect(
        reactionEnv.articleStore.get('admin\u0000rx-down-restore')?.boosted,
      ).toBe(false);
    });

    it('prevents an in-flight HTTP 502 save failure from reviving save after clicking Unsave', async () => {
      let resolveInFlightSave!: (response: Response) => void;
      const seenRequests: Array<{ articleId: string; type: string }> = [];
      let lockQueue = Promise.resolve();
      const fakeLocks = {
        request: (_name: string, callback: () => Promise<unknown>) => {
          const next = lockQueue.then(callback, callback);
          lockQueue = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        },
      };

      const env = await bootOfflinePage({
        pathname: '/',
        onLine: true,
        cookie: 'feed-me-maybe-csrf=csrf-ok',
        navigatorExtras: { locks: fakeLocks },
        articles: [
          {
            id: 'race-save-1',
            title: 'Save Unsave Race Story',
            saved: false,
          },
        ],
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body || '{}')) as {
            articleId: string;
            type: string;
          };
          seenRequests.push({ articleId: body.articleId, type: body.type });
          if (body.type === 'save') {
            return await new Promise<Response>((resolve) => {
              resolveInFlightSave = resolve;
            });
          }
          // Hold unsave in retry/pending or fail 503 so we can inspect outbox contents deterministically
          return new Response(JSON.stringify({ error: 'Temporary outage' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      const saveBtn = env.results.querySelector(
        'article[data-article-id="race-save-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(saveBtn.textContent).toBe('Save');

      // 1. Click Save -> queues 'save' and starts in-flight fetch
      saveBtn.click();
      await env.flush();
      expect(seenRequests).toEqual([
        { articleId: 'race-save-1', type: 'save' },
      ]);

      // 2. While 'save' fetch is still in-flight under withOutboxLock, click Unsave -> queues behind lock
      const unsaveBtn = env.results.querySelector(
        'article[data-article-id="race-save-1"] button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(unsaveBtn.textContent).toBe('Unsave');
      unsaveBtn.click();
      await env.flush();

      // 3. Resolve the earlier in-flight 'save' with HTTP 502: Unsave runs after lock release, supersedes save, and leaves only ['unsave']
      resolveInFlightSave(
        new Response(JSON.stringify({ error: 'Bad Gateway' }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await env.flush();
      await env.flush();

      const remainingTypes = Array.from(env.outboxStore.values()).map(
        (item) => item.type,
      );
      expect(remainingTypes).toEqual(['unsave']);
    });

    it('probes GET /login when CSRF cookie is missing on 403 and auto-resets blockedStatus: 403 on online, focus, and visibilitychange without Sign-in prompt', async () => {
      const allowCsrfMintOnLogin = true;
      let rejectInteractionsWith403 = false;
      const calls: Array<{ method: string; url: string; csrf: string | null }> =
        [];

      const env = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        cookie: '',
        articles: [
          { id: 'csrf-1', title: 'CSRF Probe Story 1', offline_rank_score: 30 },
          { id: 'csrf-2', title: 'CSRF Probe Story 2', offline_rank_score: 20 },
          { id: 'csrf-3', title: 'CSRF Probe Story 3', offline_rank_score: 10 },
        ],
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = (init?.method ?? 'GET').toUpperCase();
          const headers = new Headers(init?.headers);
          const csrf = headers.get('x-csrf-token');
          calls.push({ method, url, csrf });
          if (url === '/login') {
            if (allowCsrfMintOnLogin) {
              env.setCookie('feed-me-maybe-csrf=minted-from-login');
            }
            return new Response('<html>login</html>', { status: 200 });
          }
          if (rejectInteractionsWith403 || csrf !== 'minted-from-login') {
            return new Response(JSON.stringify({ error: 'Invalid CSRF' }), {
              status: 403,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      // 1. Missing CSRF cookie on reconnect: initial POST returns 403 -> probes GET /login -> retries once with minted token and drains
      const cards = env.results.querySelectorAll('article');
      (
        cards[0].querySelector(
          'button[data-action="save"]',
        ) as HTMLButtonElement
      ).click();
      await env.flush();

      env.setOnline(true);
      await env.flush();
      await env.flush();

      expect(calls).toEqual([
        { method: 'POST', url: '/api/interactions', csrf: null },
        { method: 'GET', url: '/login', csrf: null },
        {
          method: 'POST',
          url: '/api/interactions',
          csrf: 'minted-from-login',
        },
      ]);
      expect(env.outboxStore.size).toBe(0);

      // 2. When 403 persists, item blocks with blockedStatus: 403 WITHOUT showing the 401 Sign-in link,
      // and automatically resets and drains on focus, visibilitychange, and online
      for (const trigger of ['focus', 'visibilitychange', 'online'] as const) {
        calls.length = 0;
        env.setOnline(false);
        rejectInteractionsWith403 = true;
        const targetCard = env.results.querySelectorAll('article')[1]!;
        (
          targetCard.querySelector(
            'button[data-action="read"]',
          ) as HTMLButtonElement
        ).click();
        await env.flush();

        env.setOnline(true);
        await env.flush();
        await env.flush();

        const blockedItems = Array.from(env.outboxStore.values());
        expect(blockedItems).toMatchObject([
          {
            state: 'blocked',
            blockedStatus: 403,
          },
        ]);
        expect(env.status.querySelector('a')).toBeNull();
        expect(env.status.textContent).toBe(
          'Some offline actions need attention. Reload online to review.',
        );

        rejectInteractionsWith403 = false;
        if (trigger === 'focus') {
          env.fakeWindow.dispatch('focus');
        } else if (trigger === 'visibilitychange') {
          env.setVisibilityState('hidden');
          env.setVisibilityState('visible');
        } else {
          env.fakeWindow.dispatch('online');
        }
        await env.flush();
        await env.flush();

        expect(env.outboxStore.size).toBe(0);
      }
    });

    it('inherits blockedStatus: 401 across dedupe groups and companion rewrites in offline.js while preserving Sign-in prompt', async () => {
      const fetchCalls: string[] = [];
      let sessionValid = false;

      // 1. thumbs_down (blockedStatus: 401) on /recovery -> clicking Restore emits companion unthumbs_up + restore
      // across dedupe groups; BOTH inherit blockedStatus: 401 and Sign-in banner stays active with 0 fetches
      const recovery401Env = await bootOfflinePage({
        pathname: '/recovery',
        onLine: true,
        articles: [
          {
            id: 'auth-down-1',
            title: 'Blocked Disliked Story',
            thumbs_down: false,
            hidden: false,
          },
        ],
        outbox: [
          {
            id: 'mut-401-down',
            articleId: 'auth-down-1',
            type: 'thumbs_down',
            dedupeKey: 'auth-down-1:hide',
            sequence: 1,
            queuedAt: 600,
            attempts: 1,
            nextAttemptAt: 600,
            state: 'blocked',
            blockedStatus: 401,
            lastError: 'Unauthorized (401)',
          },
        ],
        fetchImpl: async (input) => {
          fetchCalls.push(String(input));
          if (!sessionValid) {
            return new Response(
              JSON.stringify({ error: 'Unauthorized (401)' }),
              {
                status: 401,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          return new Response(JSON.stringify({ success: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      await recovery401Env.flush();

      expect(recovery401Env.status.textContent).toBe(
        'Session expired — queued actions need sign-in to sync. Sign in when online to continue.',
      );
      expect(
        recovery401Env.status.querySelector('a')?.getAttribute('href'),
      ).toBe('/login?returnTo=%2Frecovery');

      // Flip sessionValid = true without focus/online trigger: clicking Restore must NOT fire any network request
      // because both unthumbs_up and restore inherit state: 'blocked', blockedStatus: 401
      sessionValid = true;
      fetchCalls.length = 0;

      (
        recovery401Env.results.querySelector(
          'button[data-action="hide"]',
        ) as HTMLButtonElement
      ).click();
      await recovery401Env.flush();
      await recovery401Env.flush();

      const inherited = Array.from(recovery401Env.outboxStore.values()).sort(
        (a, b) => Number(a.sequence) - Number(b.sequence),
      );
      expect(inherited).toMatchObject([
        {
          articleId: 'auth-down-1',
          type: 'unthumbs_up',
          dedupeKey: 'auth-down-1:thumbs_up',
          state: 'blocked',
          blockedStatus: 401,
          lastError: 'Unauthorized (401)',
        },
        {
          articleId: 'auth-down-1',
          type: 'restore',
          dedupeKey: 'auth-down-1:hide',
          state: 'blocked',
          blockedStatus: 401,
          lastError: 'Unauthorized (401)',
        },
      ]);
      expect(fetchCalls).toEqual([]);
      expect(recovery401Env.status.textContent).toBe(
        'Session expired — queued actions need sign-in to sync. Sign in when online to continue.',
      );

      // 2. unread (blockedStatus: 401, read group) -> navigating to /articles/<id> queues 'open' (open group)
      // across dedupe groups and inherits blockedStatus: 401
      const unreadToOpenEnv = await bootOfflinePage({
        pathname: '/articles/auth-unread-open',
        onLine: false,
        articles: [
          {
            id: 'auth-unread-open',
            title: 'Unread Blocked To Open',
            read: true,
            saved: false,
            hidden: false,
          },
        ],
        outbox: [
          {
            id: 'mut-401-unread',
            articleId: 'auth-unread-open',
            type: 'unread',
            dedupeKey: 'auth-unread-open:read',
            sequence: 1,
            queuedAt: 700,
            attempts: 1,
            nextAttemptAt: 700,
            state: 'blocked',
            blockedStatus: 401,
            lastError: 'Expired session',
          },
        ],
      });
      await unreadToOpenEnv.flush();

      expect(Array.from(unreadToOpenEnv.outboxStore.values())).toMatchObject([
        {
          articleId: 'auth-unread-open',
          type: 'open',
          dedupeKey: 'auth-unread-open:open',
          state: 'blocked',
          blockedStatus: 401,
          lastError: 'Expired session',
        },
      ]);
    });

    it('groups visible offline stories after pending actions and category filtering while preserving feed and saved copies', async () => {
      const copy = {
        offline_story_key: 'shared',
        offline_rank_score: 80,
        offline_base_rank_score: 10,
        feed_id: 'tech',
        feed_category: 'Tech',
        saved: true,
        published_at: 30,
      };
      const articles = [
        { ...copy, id: 'new-a' },
        { ...copy, id: 'new-b' },
        {
          ...copy,
          id: 'leader',
          feed_id: 'news',
          feed_category: 'News',
          published_at: 10,
          offline_base_rank_score: 90,
        },
        {
          ...copy,
          id: 'other',
          offline_story_key: 'other',
          offline_rank_score: 50,
          offline_base_rank_score: 50,
          published_at: 20,
        },
      ];
      const ids = async (options: TestOfflineEnvOptions = {}) => {
        const env = await bootOfflinePage({
          pathname: '/',
          articles,
          onLine: false,
          ...options,
        });
        return Array.from(env.results.querySelectorAll('article'), (el) =>
          el.getAttribute('data-article-id'),
        );
      };
      expect(await ids()).toEqual(['leader', 'other']);
      expect(await ids({ search: '?sort=oldest' })).toEqual(['other', 'new-b']);
      expect(await ids({ search: '?sort=newest' })).toEqual(['new-b', 'other']);
      expect(await ids({ search: '?category=Tech' })).toEqual([
        'new-b',
        'other',
      ]);
      expect(
        await ids({
          outbox: [
            {
              id: 'hide',
              articleId: 'leader',
              type: 'hide',
              state: 'pending',
              sequence: 1,
            },
          ],
        }),
      ).toEqual(['new-b', 'other']);
      expect(
        await ids({
          search: '?category=%20TECH%20&unread=1&sort=newest',
          articles: [
            ...articles,
            { ...copy, id: 'read', read: true, published_at: 40 },
          ],
        }),
      ).toEqual(['read', 'other']);
      expect(await ids({ pathname: '/feeds/tech' })).toEqual([
        'other',
        'new-b',
        'new-a',
      ]);
      expect(await ids({ pathname: '/saved', search: '?sort=ranked' })).toEqual(
        ['leader', 'other', 'new-b', 'new-a'],
      );
      expect(await ids({ pathname: '/search' })).toHaveLength(4);
    });

    it('uses cached leader identity to rank fallback copies only within the eligible stream', async () => {
      const copy = {
        id: 'copy',
        feed_id: 'wire',
        feed_category: 'Tech',
        offline_story_key: 'shared',
        offline_story_leader_id: 'leader',
        offline_base_rank_score: 60,
        offline_rank_score: 96,
      };
      const leader = {
        ...copy,
        id: 'leader',
        feed_category: 'News',
        feed_id: 'news',
        offline_base_rank_score: 98,
      };
      const peer = {
        id: 'peer',
        feed_id: 'wire',
        feed_category: 'Tech',
        offline_rank_score: 85,
      };
      const ids = async (options: TestOfflineEnvOptions = {}) => {
        const env = await bootOfflinePage({
          pathname: '/',
          articles: [copy, leader, peer],
          ...options,
        });
        return Array.from(env.results.querySelectorAll('article'), (el) =>
          el.getAttribute('data-article-id'),
        );
      };
      expect(await ids()).toEqual(['leader', 'peer']);
      expect(await ids({ articles: [copy, peer] })).toEqual(['copy', 'peer']);
      expect(await ids({ search: '?category=Tech' })).toEqual(['peer', 'copy']);
      for (const type of ['read', 'hide']) {
        expect(
          await ids({
            outbox: [
              {
                id: 'action',
                articleId: 'leader',
                type,
                state: 'pending',
                sequence: 1,
              },
            ],
          }),
        ).toEqual(['peer', 'copy']);
      }
      expect(
        await ids({
          pathname: '/feeds/wire',
          articles: [
            { ...copy, feed_hide_globally: true },
            { ...peer, feed_hide_globally: true, read: true },
          ],
        }),
      ).toEqual(['copy', 'peer']);
      expect(
        await ids({
          articles: [
            { ...copy, id: 'Z' },
            { ...copy, id: 'a' },
          ],
        }),
      ).toEqual(['a']);
    });

    it('defaults /saved to newest by saved_at, ranks /saved?sort=ranked uniformly, and uses finite rank fallback on streams in static/offline.js', async () => {
      const savedFixtures = [
        {
          id: 'sv-read-top',
          title: 'Saved Read Top Rank',
          read: true,
          saved: true,
          published_at: 9_000,
          fetched_at: 1_000,
          saved_at: 1_000,
          offline_rank_score: 95,
        },
        {
          id: 'sv-unread-newest',
          title: 'Saved Unread Newest Bookmark',
          read: false,
          saved: true,
          published_at: 1_000,
          fetched_at: 2_000,
          saved_at: 4_000,
          offline_rank_score: 70,
        },
        {
          id: 'sv-updated-fallback',
          title: 'Saved Updated Fallback',
          read: false,
          saved: true,
          published_at: 8_000,
          fetched_at: 1_500,
          updated_at: 3_000,
          saved_at: null,
          offline_rank_score: 40,
        },
      ];

      // 1. /saved defaults to newest by saved_at (ignoring default-article-sort=ranked)
      const savedDefaultEnv = await bootOfflinePage({
        pathname: '/saved',
        metaEntries: [{ key: 'default-article-sort:admin', value: 'ranked' }],
        articles: savedFixtures,
      });
      expect(
        Array.from(savedDefaultEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['sv-unread-newest', 'sv-updated-fallback', 'sv-read-top']);

      // 2. /saved?sort=oldest sorts ascending by saved_at
      const savedOldestEnv = await bootOfflinePage({
        pathname: '/saved',
        search: '?sort=oldest',
        articles: savedFixtures,
      });
      expect(
        Array.from(savedOldestEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['sv-read-top', 'sv-updated-fallback', 'sv-unread-newest']);

      // 3. /saved?sort=ranked sorts read and unread bookmarks uniformly by offline_rank_score
      const savedRankedEnv = await bootOfflinePage({
        pathname: '/saved',
        search: '?sort=ranked',
        articles: savedFixtures,
      });
      expect(
        Array.from(savedRankedEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual(['sv-read-top', 'sv-unread-newest', 'sv-updated-fallback']);

      // 4. /inbox ranks saved unread alongside unsaved unread and falls back to a finite score when offline_rank_score is absent
      const now = Date.now();
      const inboxEnv = await bootOfflinePage({
        pathname: '/inbox',
        articles: [
          {
            id: 'unsaved-high',
            title: 'Unsaved High',
            read: false,
            saved: false,
            published_at: now - 10_000,
            offline_rank_score: 90,
          },
          {
            id: 'saved-unread-mid',
            title: 'Saved Unread Mid',
            read: false,
            saved: true,
            published_at: now - 20_000,
            offline_rank_score: 80,
          },
          {
            id: 'missing-rank-finite',
            title: 'Missing Rank Finite Fallback',
            read: false,
            saved: false,
            published_at: now - 30_000,
            combined_score: 50,
            offline_rank_score: null,
          },
          {
            id: 'unsaved-low',
            title: 'Unsaved Low',
            read: false,
            saved: false,
            published_at: now - 40_000,
            offline_rank_score: 10,
          },
        ],
      });
      expect(
        Array.from(inboxEnv.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual([
        'unsaved-high',
        'saved-unread-mid',
        'missing-rank-finite',
        'unsaved-low',
      ]);

      // 5. /saved?sort=ranked prefers offline_base_rank_score over diversified offline_rank_score
      const savedBaseEnv = await bootOfflinePage({
        pathname: '/saved',
        search: '?sort=ranked',
        articles: [
          {
            id: 'sv-unread-penalized',
            title: 'Saved Unread Penalized',
            read: false,
            saved: true,
            saved_at: now - 30_000,
            offline_base_rank_score: 92,
            offline_rank_score: 77,
          },
          {
            id: 'sv-read-mid',
            title: 'Saved Read Mid',
            read: true,
            saved: true,
            saved_at: now - 10_000,
            offline_base_rank_score: 85,
            offline_rank_score: 85,
          },
          {
            id: 'sv-legacy-fallback',
            title: 'Saved Legacy Fallback',
            read: true,
            saved: true,
            saved_at: now - 20_000,
            offline_rank_score: 88,
          },
        ],
      });
      expect(
        Array.from(savedBaseEnv.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['sv-unread-penalized', 'sv-legacy-fallback', 'sv-read-mid']);

      // 6. Ranked stream groups unread visible ahead of read and applies 7-day (+2) boost & 10.0 decay cap
      const DAY_MS = 86_400_000;
      const streamFallbackEnv = await bootOfflinePage({
        pathname: '/',
        search: '?sort=ranked',
        articles: [
          {
            id: 'read-high-score',
            title: 'Read High Score',
            read: true,
            saved: false,
            published_at: now - 1_000,
            offline_rank_score: 99,
          },
          {
            id: 'undated',
            title: 'Undated Archive',
            published_at: null,
            fetched_at: now,
            combined_score: 49,
            offline_rank_score: null,
          },
          {
            id: 'future',
            title: 'Future Date',
            published_at: now + DAY_MS,
            fetched_at: now - 90 * DAY_MS,
            combined_score: 50,
            offline_rank_score: null,
          },
          {
            id: 'unread-6d-boosted',
            title: 'Unread 6-Day Boosted',
            read: false,
            saved: false,
            // combined_score 50 + 2 (7-day boost) - 6/45 (~0.133) = ~51.867
            published_at: now - 6 * DAY_MS,
            combined_score: 50,
            offline_rank_score: null,
          },
          {
            id: 'unread-10d-unboosted',
            title: 'Unread 10-Day Unboosted',
            read: false,
            saved: false,
            // combined_score 51 + 0 - 10/45 (~0.222) = ~50.778
            published_at: now - 10 * DAY_MS,
            combined_score: 51,
            offline_rank_score: null,
          },
          {
            id: 'unread-900d-capped-decay',
            title: 'Unread 900-Day Capped Decay',
            read: false,
            saved: false,
            // combined_score 60 + 0 - min(10, 900/45=20) = 50.0 (would be 42.0 under old cap 18)
            published_at: now - 900 * DAY_MS,
            combined_score: 60,
            offline_rank_score: null,
          },
          {
            id: 'unread-20d-below-capped',
            title: 'Unread 20-Day Below Capped',
            read: false,
            saved: false,
            // combined_score 48 + 0 - 20/45 (~0.444) = ~47.556
            published_at: now - 20 * DAY_MS,
            combined_score: 48,
            offline_rank_score: null,
          },
        ],
      });
      expect(
        Array.from(streamFallbackEnv.results.querySelectorAll('article')).map(
          (el) => el.getAttribute('data-article-id'),
        ),
      ).toEqual([
        'unread-6d-boosted',
        'unread-10d-unboosted',
        'unread-900d-capped-decay',
        'undated',
        'future',
        'unread-20d-below-capped',
        'read-high-score',
      ]);
    });

    it('uses lazy field access for scoped title: queries on /search and /recovery without touching summary or content on non-matches', async () => {
      // Boot /recovery and verify title: scoped queries never read summary/content on non-matching recovery articles
      let recoverySummaryReads = 0;
      let recoveryContentReads = 0;
      const recoveryEnv = await bootOfflinePage({
        pathname: '/recovery',
        search: '?reason=all&q=title:TargetRecovery',
        articles: [
          {
            id: 'rec-hit',
            title: 'TargetRecovery Story',
            summary: '<p>Matched recovery summary</p>',
            hidden: true,
            hide_reason: 'manual_hide',
            published_at: Date.now(),
          },
          {
            id: 'rec-miss',
            title: 'Unrelated Hidden Story',
            summary: '<p>Should stay unread</p>',
            content: '<p>Huge hidden body</p>',
            hidden: true,
            hide_reason: 'manual_hide',
            published_at: Date.now() - 5000,
          },
        ],
      });
      const storedRecMiss = recoveryEnv.articleStore.get(
        'admin\u0000rec-miss',
      ) as Record<string, unknown>;
      Object.defineProperty(storedRecMiss, 'summary', {
        configurable: true,
        enumerable: true,
        get() {
          recoverySummaryReads += 1;
          return '<p>Should stay unread</p>';
        },
      });
      Object.defineProperty(storedRecMiss, 'content', {
        configurable: true,
        enumerable: true,
        get() {
          recoveryContentReads += 1;
          return '<p>Huge hidden body</p>';
        },
      });

      recoveryEnv.fakeLocation.search = '?reason=all&q=title:TargetRecovery';
      recoveryEnv.fakeWindow.dispatch('popstate');
      expect(
        Array.from(recoveryEnv.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['rec-hit']);
      expect(recoverySummaryReads).toBe(0);
      expect(recoveryContentReads).toBe(0);

      // Verify searchSummaryReads/searchContentReads stay 0 on /search when installing getters on stored non-match
      let searchSummaryReads = 0;
      let searchContentReads = 0;
      const searchEnv = await bootOfflinePage({
        pathname: '/search',
        search: '?q=title:Rust',
        articles: [
          {
            id: 's-hit',
            title: 'Rust Ownership',
            published_at: Date.now(),
          },
          {
            id: 's-miss',
            title: 'Go Channels',
            published_at: Date.now() - 5000,
          },
        ],
      });
      const storedSearchMiss = searchEnv.articleStore.get(
        'admin\u0000s-miss',
      ) as Record<string, unknown>;
      Object.defineProperty(storedSearchMiss, 'summary', {
        configurable: true,
        enumerable: true,
        get() {
          searchSummaryReads += 1;
          return '<p>Heavy summary</p>';
        },
      });
      Object.defineProperty(storedSearchMiss, 'content', {
        configurable: true,
        enumerable: true,
        get() {
          searchContentReads += 1;
          return '<p>Heavy body</p>';
        },
      });
      searchEnv.fakeLocation.search = '?q=title:Rust';
      searchEnv.fakeWindow.dispatch('popstate');
      expect(
        Array.from(searchEnv.results.querySelectorAll('article')).map((el) =>
          el.getAttribute('data-article-id'),
        ),
      ).toEqual(['s-hit']);
      expect(searchSummaryReads).toBe(0);
      expect(searchContentReads).toBe(0);
    });

    it('invalidates cached offline search tokens and excerpts when field length/hash changes or private-data-cleared fires', async () => {
      const env = await bootOfflinePage({
        pathname: '/search',
        search: '?q=alpha',
        articles: [
          {
            id: 'cache-art-1',
            title: 'Alpha Original',
            summary: '<p>First excerpt body</p>',
            published_at: Date.now(),
          },
        ],
      });

      expect(
        env.results.querySelector('article')?.getAttribute('data-article-id'),
      ).toBe('cache-art-1');
      expect(env.results.querySelector('article p')?.textContent).toBe(
        'First excerpt body',
      );

      // Mutate same-length title (hash change) and different-length summary in-place
      const stored = env.articleStore.get('admin\u0000cache-art-1') as Record<
        string,
        unknown
      >;
      stored.title = 'Gamma Original';
      stored.summary = '<p>Updated excerpt after content mutation</p>';

      env.fakeLocation.search = '?q=alpha';
      env.fakeWindow.dispatch('popstate');
      expect(env.results.querySelectorAll('article').length).toBe(0);

      env.fakeLocation.search = '?q=gamma';
      env.fakeWindow.dispatch('popstate');
      expect(
        env.results.querySelector('article')?.getAttribute('data-article-id'),
      ).toBe('cache-art-1');
      expect(env.results.querySelector('article p')?.textContent).toBe(
        'Updated excerpt after content mutation',
      );

      // Clearing private data drops token & excerpt caches cleanly without breaking subsequent searches
      env.fakeWindow.dispatch('feed-me-maybe:private-data-cleared');
      stored.summary = '<p>Fresh excerpt post clear</p>';
      env.fakeLocation.search = '?q=gamma';
      env.fakeWindow.dispatch('popstate');
      expect(
        env.results.querySelector('article')?.getAttribute('data-article-id'),
      ).toBe('cache-art-1');
      expect(env.results.querySelector('article p')?.textContent).toBe(
        'Fresh excerpt post clear',
      );
    });

    it('paginates /search and /recovery in pages of 50 with Show more, preserves focus, and resets count on filter changes', async () => {
      const now = Date.now();
      const searchArticles = Array.from({ length: 120 }, (_, i) => ({
        id: `pg-${String(i).padStart(3, '0')}`,
        title: `Cache Pagination Story ${i} ${i < 80 ? 'Rust' : 'SQLite'}`,
        summary: `<p>Excerpt ${i}</p>`,
        published_at: now - i * 1000,
      }));

      const searchEnv = await bootOfflinePage({
        pathname: '/search',
        search: '?q=Cache',
        articles: searchArticles,
      });

      expect(searchEnv.status.textContent).toBe('120 cached matches');
      expect(searchEnv.results.querySelectorAll('article').length).toBe(50);
      const showMore1 = searchEnv.results.querySelector(
        'button[data-action="show-more"]',
      ) as HTMLButtonElement;
      expect(showMore1).toBeTruthy();
      expect(showMore1.textContent).toContain('70 remaining');

      // Clicking Show more expands to 100 cards and preserves focus on Show more
      showMore1.focus();
      showMore1.click();
      expect(searchEnv.results.querySelectorAll('article').length).toBe(100);
      const showMore2 = searchEnv.results.querySelector(
        'button[data-action="show-more"]',
      ) as HTMLButtonElement;
      expect(showMore2).toBeTruthy();
      expect(showMore2.textContent).toContain('20 remaining');
      expect(searchEnv.document.activeElement).toBe(showMore2);

      // Clicking Show more again reveals remaining 20 cards, removes Show more, and focuses first newly revealed card
      showMore2.click();
      expect(searchEnv.results.querySelectorAll('article').length).toBe(120);
      expect(
        searchEnv.results.querySelector('button[data-action="show-more"]'),
      ).toBeNull();
      const firstNewCardLink = searchEnv.results
        .querySelectorAll('article')[100]
        ?.querySelector('a');
      expect(searchEnv.document.activeElement).toBe(firstNewCardLink);

      // Changing query resets visible page count back to 50 while keeping focus on #query
      searchEnv.query.focus();
      vi.useFakeTimers();
      try {
        searchEnv.query.value = 'Rust';
        searchEnv.query.dispatchEvent(new searchEnv.LinkedomEvent('input'));
        vi.advanceTimersByTime(150);
      } finally {
        vi.useRealTimers();
      }
      expect(searchEnv.status.textContent).toBe('80 cached matches');
      expect(searchEnv.results.querySelectorAll('article').length).toBe(50);
      expect(searchEnv.document.activeElement).toBe(searchEnv.query);

      // Recovery pagination: 115 hidden items across 2 feeds and 2 reasons
      const recoveryArticles = Array.from({ length: 115 }, (_, i) => ({
        id: `rec-pg-${String(i).padStart(3, '0')}`,
        title: `Hidden Pagination Story ${i}`,
        summary: `<p>Hidden excerpt ${i}</p>`,
        feed_id: i < 70 ? 'feed-a' : 'feed-b',
        feed_title: i < 70 ? 'Feed A' : 'Feed B',
        hidden: true,
        hide_reason: i < 65 ? 'manual_hide' : 'preference_model',
        state_changed_at: now - i * 1000,
      }));
      const recoveryEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: recoveryArticles,
      });

      expect(recoveryEnv.status.textContent).toBe(
        '115 cached actionable recovery stories',
      );
      expect(recoveryEnv.results.querySelectorAll('article').length).toBe(50);
      const recShowMore = recoveryEnv.results.querySelector(
        'button[data-action="show-more"]',
      ) as HTMLButtonElement;
      expect(recShowMore).toBeTruthy();
      recShowMore.focus();
      recShowMore.click();
      expect(recoveryEnv.results.querySelectorAll('article').length).toBe(100);
      expect(recoveryEnv.document.activeElement).toBe(
        recoveryEnv.results.querySelector('button[data-action="show-more"]'),
      );

      // Changing feed filter resets visible page count to 50 immediately
      const recoveryFeed = recoveryEnv.document.getElementById(
        'recovery-feed',
      ) as HTMLSelectElement;
      const feedAOption = recoveryFeed.querySelector(
        'option[value="feed-a"]',
      ) as HTMLOptionElement;
      feedAOption.selected = true;
      recoveryFeed.dispatchEvent(new recoveryEnv.LinkedomEvent('change'));
      expect(recoveryEnv.results.querySelectorAll('article').length).toBe(50);

      // Expand again, then clicking a reason filter resets visible page count to 50
      (
        recoveryEnv.results.querySelector(
          'button[data-action="show-more"]',
        ) as HTMLButtonElement
      ).click();
      expect(recoveryEnv.results.querySelectorAll('article').length).toBe(70);
      const manualBtn = recoveryEnv.document.querySelector(
        '#recovery-reasons button[data-reason="manual_hide"]',
      ) as HTMLButtonElement;
      manualBtn.click();
      expect(recoveryEnv.results.querySelectorAll('article').length).toBe(50);
    });

    it('debounces #query and #recovery-query input by 150ms and cancels pending timers on popstate and feed change', async () => {
      const env = await bootOfflinePage({
        pathname: '/search',
        articles: [
          { id: 'd-rust', title: 'Rust Compiler', published_at: Date.now() },
          {
            id: 'd-sqlite',
            title: 'SQLite Engine',
            published_at: Date.now() - 1000,
          },
        ],
      });

      env.query.focus();
      vi.useFakeTimers();
      try {
        env.query.value = 'nomatch';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        // Before 150ms elapses, previous render remains intact
        vi.advanceTimersByTime(100);
        expect(env.results.querySelectorAll('article').length).toBe(2);

        // Rapid follow-up keystroke resets the 150ms timer
        env.query.value = 'sqlite';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        vi.advanceTimersByTime(100);
        expect(env.results.querySelectorAll('article').length).toBe(2);

        vi.advanceTimersByTime(50);
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['d-sqlite']);
        expect(env.document.activeElement).toBe(env.query);

        // Pending input debounce is cancelled when popstate fires
        env.query.value = 'nomatch';
        env.query.dispatchEvent(new env.LinkedomEvent('input'));
        env.fakeLocation.search = '?q=rust';
        env.fakeWindow.dispatch('popstate');
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['d-rust']);
        vi.advanceTimersByTime(200);
        expect(
          Array.from(env.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['d-rust']);
      } finally {
        vi.useRealTimers();
      }

      // Recovery: #recovery-feed change cancels pending #recovery-query debounce
      const recEnv = await bootOfflinePage({
        pathname: '/recovery',
        articles: [
          {
            id: 'r-f1',
            title: 'Alpha Hidden',
            feed_id: 'f1',
            feed_title: 'Feed 1',
            hidden: true,
            hide_reason: 'manual_hide',
            state_changed_at: Date.now(),
          },
          {
            id: 'r-f2',
            title: 'Beta Hidden',
            feed_id: 'f2',
            feed_title: 'Feed 2',
            hidden: true,
            hide_reason: 'manual_hide',
            state_changed_at: Date.now() - 1000,
          },
        ],
      });
      const recQuery = recEnv.document.getElementById(
        'recovery-query',
      ) as HTMLInputElement;
      const recFeed = recEnv.document.getElementById(
        'recovery-feed',
      ) as HTMLSelectElement;

      vi.useFakeTimers();
      try {
        recQuery.value = 'Beta';
        recQuery.dispatchEvent(new recEnv.LinkedomEvent('input'));
        // Before 150ms, both recovery stories are still rendered
        vi.advanceTimersByTime(80);
        expect(recEnv.results.querySelectorAll('article').length).toBe(2);

        // Changing #recovery-feed applies immediately and cancels pending debounce timer
        const feed2Option = recFeed.querySelector(
          'option[value="f2"]',
        ) as HTMLOptionElement;
        feed2Option.selected = true;
        recFeed.dispatchEvent(new recEnv.LinkedomEvent('change'));
        expect(
          Array.from(recEnv.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['r-f2']);

        // Advancing past original debounce window does not re-render stale state
        vi.advanceTimersByTime(200);
        expect(
          Array.from(recEnv.results.querySelectorAll('article')).map((el) =>
            el.getAttribute('data-article-id'),
          ),
        ).toEqual(['r-f2']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves identical DOM behavior for stream rendering, search, recovery, and outbox replay when minified with Oxc', async () => {
      const rawSource = readFileSync(
        resolve(root, 'static/offline.js'),
        'utf8',
      );
      const minifiedResult = minifySync('offline.js', rawSource, {
        module: false,
        compress: true,
        mangle: true,
        sourcemap: false,
      });
      expect(minifiedResult.errors).toEqual([]);
      const minifiedScript = minifiedResult.code;
      expect(minifiedScript.length).toBeGreaterThan(0);

      const sampleArticles: Array<Record<string, unknown>> = [
        {
          id: 'min-art-1',
          feed_id: 'feed-sys',
          feed_title: 'Systems Weekly',
          title: 'Distributed Systems Deep Dive',
          summary: 'Notes on consensus and replication.',
          rank_score: 0.9,
          published_at: 1_700_000_200,
          is_read: 0,
          is_saved: 0,
        },
        {
          id: 'min-art-2',
          feed_id: 'feed-sec',
          feed_title: 'Security Dispatch',
          title: 'Filtered Security Story',
          summary: 'Hidden by user rules.',
          rank_score: 0.4,
          published_at: 1_700_000_100,
          is_read: 0,
          is_saved: 0,
          hidden: true,
          hidden_at: 1_700_000_150,
          hide_reason: 'hidden',
        },
      ];

      const runScenario = async (offlineScript: string) => {
        const inboxEnv = await bootOfflinePage({
          pathname: '/inbox',
          onLine: false,
          scope: 'alice',
          articles: sampleArticles,
          offlineScript,
        });
        const inboxLinks = Array.from(
          inboxEnv.results.querySelectorAll('a[href^="/articles/"]'),
        ).map((link) => link.textContent?.trim());

        const searchEnv = await bootOfflinePage({
          pathname: '/search',
          search: '?q=consensus',
          onLine: false,
          scope: 'alice',
          articles: sampleArticles,
          offlineScript,
        });
        const searchLinks = Array.from(
          searchEnv.results.querySelectorAll('a[href^="/articles/"]'),
        ).map((link) => link.textContent?.trim());

        const recoveryEnv = await bootOfflinePage({
          pathname: '/recovery',
          onLine: false,
          scope: 'alice',
          articles: sampleArticles,
          offlineScript,
        });
        const recoveryLinks = Array.from(
          recoveryEnv.results.querySelectorAll('a[href^="/articles/"]'),
        ).map((link) => link.textContent?.trim());

        const replayedUrls: string[] = [];
        const replayEnv = await bootOfflinePage({
          pathname: '/',
          onLine: false,
          scope: 'alice',
          cookie: 'feed-me-maybe-csrf=tok-1',
          withServiceWorker: false,
          fetchImpl: vi.fn<typeof fetch>(async (input) => {
            replayedUrls.push(String(input));
            return Response.json({ ok: true });
          }),
          articles: sampleArticles,
          offlineScript,
        });
        const saveButton = replayEnv.results.querySelector(
          'button[data-action="save"]',
        ) as HTMLButtonElement;
        saveButton.click();
        await replayEnv.flush();
        const queuedCount = replayEnv.outboxStore.size;
        replayEnv.setOnline(true);
        await vi.waitFor(() => {
          expect(replayEnv.outboxStore.size).toBe(0);
        });

        return {
          inboxHeading: inboxEnv.heading.textContent,
          inboxLinks,
          searchLinks,
          recoveryLinks,
          queuedCount,
          replayedUrls,
          replayStatus: replayEnv.status.textContent,
        };
      };

      const rawOutcome = await runScenario(rawSource);
      const minifiedOutcome = await runScenario(minifiedScript);

      expect(minifiedOutcome).toEqual(rawOutcome);
      expect(minifiedOutcome.inboxLinks).toEqual([
        'Distributed Systems Deep Dive',
      ]);
      expect(minifiedOutcome.searchLinks).toEqual([
        'Distributed Systems Deep Dive',
      ]);
      expect(minifiedOutcome.recoveryLinks).toEqual([
        'Filtered Security Story',
      ]);
      expect(minifiedOutcome.queuedCount).toBe(1);
      expect(minifiedOutcome.replayedUrls).toEqual(['/api/interactions']);
      expect(minifiedOutcome.replayStatus).toContain(
        '1 offline action synced.',
      );
    });

    it('replays reading_checkpoint with valid checkpoint fields, preserves checkpoints across Like/Unlike/Boost, and filters /saved?inProgress=1 in static/offline.js', async () => {
      // 1. Replaying a queued reading_checkpoint sends ratio, headingId, headingText, updatedAt and succeeds with HTTP 200
      const postedPayloads: Array<Record<string, unknown>> = [];
      const replayEnv = await bootOfflinePage({
        pathname: '/saved',
        onLine: true,
        articles: [
          {
            id: 'art-cp-1',
            title: 'Longform Saved Essay',
            saved: true,
            read: false,
            thumbs_up: false,
            boosted: false,
            reading_progress_ratio: 0.1,
            reading_checkpoint_updated_at: 1_000,
          },
        ],
        outbox: [
          {
            id: 'mut-cp-1',
            articleId: 'art-cp-1',
            type: 'reading_checkpoint',
            dedupeKey: 'art-cp-1:reading_checkpoint',
            sequence: 1,
            queuedAt: 2_000,
            attempts: 0,
            nextAttemptAt: 0,
            state: 'pending',
            checkpoint: {
              ratio: 0.54,
              headingId: 'section-two',
              headingText: 'Section Two',
              updatedAt: 2_000,
            },
          },
        ],
        fetchImpl: async (input, init) => {
          const url = String(input);
          if (url === '/api/interactions') {
            const payload = JSON.parse(String(init?.body ?? '{}')) as Record<
              string,
              unknown
            >;
            postedPayloads.push(payload);
            if (
              typeof payload.ratio !== 'number' ||
              !Number.isFinite(payload.ratio) ||
              payload.ratio < 0 ||
              payload.ratio > 1
            ) {
              return new Response(
                JSON.stringify({ error: 'ratio must be between 0 and 1' }),
                {
                  status: 400,
                  headers: { 'content-type': 'application/json' },
                },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      await replayEnv.flush();
      await replayEnv.flush();

      expect(postedPayloads).toEqual([
        expect.objectContaining({
          articleId: 'art-cp-1',
          type: 'reading_checkpoint',
          ratio: 0.54,
          headingId: 'section-two',
          headingText: 'Section Two',
          updatedAt: 2_000,
        }),
      ]);
      expect(replayEnv.outboxStore.size).toBe(0);

      // 2. Queueing Like (thumbs_up), Unlike (unthumbs_up), and Boost (boost) in static/offline.js leaves queued reading_checkpoint intact in IndexedDB
      const dedupeOfflineScript = readFileSync(
        resolve(root, 'static/offline.js'),
        'utf8',
      );
      expect(dedupeOfflineScript).toContain(
        'if (type === READING_CHECKPOINT) return READING_CHECKPOINT;',
      );
      const dedupeHtml = readFileSync(
        resolve(root, 'static/offline.html'),
        'utf8',
      );
      const dedupeDom = parseHTML(dedupeHtml);
      const dedupeArticles = new Map<string, Record<string, unknown>>([
        [
          'admin\u0000art-cp-2',
          {
            key: 'admin\u0000art-cp-2',
            id: 'art-cp-2',
            scope: 'admin',
            cacheVersion: 'v1',
            title: 'Preserved Checkpoint Story',
            url: 'https://example.com/art-cp-2',
            saved: true,
            read: false,
            thumbs_up: false,
            boosted: false,
            thumbs_down: false,
            hidden: false,
            updatedAt: 1_000,
          },
        ],
      ]);
      const dedupeOutbox = new Map<string, Record<string, unknown>>([
        [
          'mut-cp-2',
          {
            id: 'mut-cp-2',
            idempotencyKey: 'mut-cp-2-key',
            scope: 'admin',
            articleId: 'art-cp-2',
            type: 'reading_checkpoint',
            dedupeKey: 'art-cp-2:reading_checkpoint',
            sequence: 1,
            queuedAt: 2_500,
            attempts: 0,
            nextAttemptAt: 0,
            state: 'pending',
            checkpoint: {
              ratio: 0.42,
              headingId: 'part-2',
              headingText: 'Part 2',
              updatedAt: 2_500,
            },
          },
        ],
      ]);
      const dedupeMeta = new Map<string, Record<string, unknown>>([
        ['active-scope', { key: 'active-scope', value: 'admin' }],
        ['outbox-seq:admin', { key: 'outbox-seq:admin', value: 1 }],
      ]);
      const dedupeIdb = {
        open: () => {
          const db = {
            objectStoreNames: { contains: () => true },
            transaction: () => {
              const tx: Record<string, unknown> = {
                objectStore: (name: string) => {
                  const store =
                    name === 'articles'
                      ? dedupeArticles
                      : name === 'outbox'
                        ? dedupeOutbox
                        : name === 'meta'
                          ? dedupeMeta
                          : new Map<string, Record<string, unknown>>();
                  return {
                    get: (k: string) => ({ result: store.get(k) }),
                    getAll: () => ({ result: Array.from(store.values()) }),
                    put: (v: Record<string, unknown>) => {
                      const key = String(v.key ?? v.id);
                      store.set(key, v);
                      return { result: key };
                    },
                    delete: (k: string) => {
                      store.delete(k);
                      return { result: undefined };
                    },
                  };
                },
              };
              queueMicrotask(() => {
                if (typeof tx.oncomplete === 'function') tx.oncomplete();
              });
              return tx;
            },
          };
          const req: Record<string, unknown> = { result: db };
          queueMicrotask(() => {
            if (typeof req.onsuccess === 'function') req.onsuccess();
          });
          return req;
        },
      };
      let exposedQueueOfflineAction:
        | ((
            db: unknown,
            scope: string,
            article: Record<string, unknown>,
            type: string,
          ) => Promise<boolean>)
        | undefined;
      const instrumentedScript = dedupeOfflineScript.replace(
        '  openDatabase()\n    .then(readLibrary)',
        '  __exposeQueue(queueOfflineAction, () => activeDatabase);\n  openDatabase()\n    .then(readLibrary)',
      );
      const fakeLoc = {
        pathname: '/saved',
        search: '',
        origin: 'http://localhost:4173',
        reload: () => undefined,
      };
      const SafeUrlCtor = class extends URL {
        constructor(input: string | URL, base?: string | URL) {
          super(input, base ?? 'http://localhost:4173');
        }
      };
      let getExposedDb: (() => unknown) | undefined;
      new Function(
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
        '__exposeQueue',
        instrumentedScript,
      )(
        { location: fakeLoc, addEventListener: () => undefined },
        dedupeDom.document,
        fakeLoc,
        { onLine: false },
        dedupeIdb,
        dedupeDom.Element,
        dedupeDom.HTMLElement,
        dedupeDom.HTMLAnchorElement,
        dedupeDom.HTMLInputElement,
        dedupeDom.Node,
        dedupeDom.DOMParser,
        SafeUrlCtor,
        URLSearchParams,
        (fn: typeof exposedQueueOfflineAction, dbGetter: () => unknown) => {
          exposedQueueOfflineAction = fn;
          getExposedDb = dbGetter;
        },
      );
      await new Promise((r) => setTimeout(r, 20));
      const exposedDb = getExposedDb?.();
      expect(exposedQueueOfflineAction).toBeTypeOf('function');
      expect(exposedDb).toBeDefined();

      const targetArticle = dedupeArticles.get('admin\u0000art-cp-2')!;
      await exposedQueueOfflineAction!(
        exposedDb,
        'admin',
        targetArticle,
        'thumbs_up',
      );
      expect(dedupeOutbox.has('mut-cp-2')).toBe(true);

      await exposedQueueOfflineAction!(
        exposedDb,
        'admin',
        targetArticle,
        'boost',
      );
      expect(dedupeOutbox.has('mut-cp-2')).toBe(true);

      await exposedQueueOfflineAction!(
        exposedDb,
        'admin',
        targetArticle,
        'unthumbs_up',
      );
      expect(dedupeOutbox.has('mut-cp-2')).toBe(true);
      expect(
        Array.from(dedupeOutbox.values()).map((entry) => entry.type),
      ).toContain('reading_checkpoint');

      // 3. /saved?inProgress=1 applies queued reading_checkpoint monotonically and filters to [0.05, 0.95)
      const inProgressEnv = await bootOfflinePage({
        pathname: '/saved',
        search: '?inProgress=1',
        onLine: false,
        articles: [
          {
            id: 'saved-barely-started',
            title: 'Barely Started Story',
            saved: true,
            saved_at: 5_000,
            reading_progress_ratio: 0.04,
            reading_checkpoint_updated_at: 1_000,
          },
          {
            id: 'saved-lower-bound',
            title: 'Lower Bound In-Progress Story',
            saved: true,
            saved_at: 4_000,
            reading_progress_ratio: 0.05,
            reading_checkpoint_updated_at: 1_000,
          },
          {
            id: 'saved-queued-mid',
            title: 'Queued Midpoint Story',
            saved: true,
            saved_at: 3_000,
            reading_progress_ratio: 0.01,
            reading_checkpoint_updated_at: 1_000,
          },
          {
            id: 'saved-stale-outbox',
            title: 'Newer Cached Finished Story',
            saved: true,
            saved_at: 2_500,
            reading_progress_ratio: 0.96,
            reading_checkpoint_updated_at: 5_000,
          },
          {
            id: 'saved-upper-bound',
            title: 'Finished Story At 95%',
            saved: true,
            saved_at: 2_000,
            reading_progress_ratio: 0.95,
            reading_checkpoint_updated_at: 1_000,
          },
          {
            id: 'unsaved-mid',
            title: 'Unsaved Midpoint Story',
            saved: false,
            reading_progress_ratio: 0.5,
            reading_checkpoint_updated_at: 1_000,
          },
        ],
        outbox: [
          {
            id: 'mut-cp-queued-mid',
            articleId: 'saved-queued-mid',
            type: 'reading_checkpoint',
            dedupeKey: 'saved-queued-mid:reading_checkpoint',
            sequence: 1,
            queuedAt: 2_000,
            attempts: 0,
            nextAttemptAt: 0,
            state: 'pending',
            checkpoint: {
              ratio: 0.45,
              headingId: 'mid',
              headingText: 'Midpoint',
              updatedAt: 2_000,
            },
          },
          {
            id: 'mut-cp-stale',
            articleId: 'saved-stale-outbox',
            type: 'reading_checkpoint',
            dedupeKey: 'saved-stale-outbox:reading_checkpoint',
            sequence: 2,
            queuedAt: 2_000,
            attempts: 0,
            nextAttemptAt: 0,
            state: 'pending',
            checkpoint: {
              ratio: 0.4,
              headingId: 'old',
              headingText: 'Old Position',
              updatedAt: 2_000,
            },
          },
        ],
      });
      await inProgressEnv.flush();

      const renderedTitles = Array.from(
        inProgressEnv.results.querySelectorAll('a[href^="/articles/"]'),
      ).map((link) => link.textContent?.trim());
      expect(renderedTitles).toEqual([
        'Lower Bound In-Progress Story',
        'Queued Midpoint Story',
      ]);
    });

    it('sets lang and dir="auto" on .article-body in static/offline.js from language and feed_language', async () => {
      const explicitEnv = await bootOfflinePage({
        pathname: '/articles/offline-lang-ar',
        articles: [
          {
            id: 'offline-lang-ar',
            url: 'https://example.com/ar',
            title: 'مقال عربي',
            content: '<p>مرحبا بالعالم</p>',
            language: 'ar',
            feed_language: 'fr',
          },
        ],
      });
      const arBody = explicitEnv.results.querySelector('.article-body')!;
      expect(arBody.getAttribute('lang')).toBe('ar');
      expect(arBody.getAttribute('dir')).toBe('auto');

      const feedFallbackEnv = await bootOfflinePage({
        pathname: '/articles/offline-lang-feed',
        articles: [
          {
            id: 'offline-lang-feed',
            url: 'https://example.com/fr',
            title: 'Article francais',
            content: '<p>Bonjour le monde</p>',
            language: null,
            feed_language: 'fr-FR',
          },
        ],
      });
      const frBody = feedFallbackEnv.results.querySelector('.article-body')!;
      expect(frBody.getAttribute('lang')).toBe('fr-FR');
      expect(frBody.getAttribute('dir')).toBe('auto');

      const noLangEnv = await bootOfflinePage({
        pathname: '/articles/offline-lang-none',
        articles: [
          {
            id: 'offline-lang-none',
            url: 'https://example.com/none',
            title: 'No Language',
            content: '<p>Plain text</p>',
            language: null,
            feed_language: null,
          },
        ],
      });
      const noneBody = noLangEnv.results.querySelector('.article-body')!;
      expect(noneBody.hasAttribute('lang')).toBe(false);
      expect(noneBody.getAttribute('dir')).toBe('auto');
    });

    it('renders offline enclosure notices for enclosure-only audio and video items and rejects unsafe URLs in static/offline.js', async () => {
      const audioOnlyEnv = await bootOfflinePage({
        pathname: '/articles/offline-enc-audio',
        articles: [
          {
            id: 'offline-enc-audio',
            url: 'https://podcast.example/ep1',
            title: 'Podcast Episode 1',
            summary: '',
            content: '',
            enclosure_url: 'https://cdn.podcast.example/ep1.mp3',
            enclosure_type: 'audio/mpeg',
            enclosure_kind: 'audio',
            enclosure_length: 12 * 1024 * 1024,
          },
        ],
      });
      const audioNotice =
        audioOnlyEnv.results.querySelector('.offline-enclosure');
      expect(audioNotice).not.toBeNull();
      expect(audioNotice?.textContent).toContain('12 MB');
      expect(audioNotice?.getAttribute('aria-label')).toBe('Attached audio');
      expect(audioNotice?.textContent).toContain(
        'Attached audio requires a connection.',
      );
      expect(audioNotice?.querySelector('a')?.getAttribute('href')).toBe(
        'https://cdn.podcast.example/ep1.mp3',
      );
      expect(
        audioOnlyEnv.results.querySelector('.article-body')?.textContent,
      ).not.toContain('This article has no cached text.');

      const videoWithBodyEnv = await bootOfflinePage({
        pathname: '/articles/offline-enc-video',
        articles: [
          {
            id: 'offline-enc-video',
            url: 'https://video.example/watch/99',
            title: 'Video Talk',
            content: '<p>Speaker notes</p>',
            enclosure_url: 'https://video.example/stream/99',
            enclosure_type: 'application/octet-stream',
            enclosure_kind: 'video',
          },
        ],
      });
      const videoNotice =
        videoWithBodyEnv.results.querySelector('.offline-enclosure');
      expect(videoNotice?.getAttribute('aria-label')).toBe('Attached video');
      expect(videoNotice?.textContent).toContain(
        'Attached video requires a connection.',
      );
      expect(
        videoWithBodyEnv.results.querySelector('.article-body')?.textContent,
      ).toContain('Speaker notes');

      const unsafeEnv = await bootOfflinePage({
        pathname: '/articles/offline-enc-unsafe',
        articles: [
          {
            id: 'offline-enc-unsafe',
            url: 'https://example.com/unsafe',
            title: 'Unsafe Enclosure',
            summary: '',
            content: '',
            enclosure_url: 'javascript:alert(1)',
            enclosure_type: 'audio/mpeg',
            enclosure_kind: 'audio',
          },
        ],
      });
      expect(unsafeEnv.results.querySelector('.offline-enclosure')).toBeNull();
      expect(
        unsafeEnv.results.querySelector('.article-body')?.textContent,
      ).toContain('This article has no cached text.');
    });

    it('preserves window.scrollY across rerenderReader actions, restores saved progress and checkpoints, queues and replays reading_checkpoint with payload, auto-reads saved articles at 95%, and flushes on visibilitychange and pagehide in static/offline.js', async () => {
      let currentScrollY = 0;
      const scrollToCalls: number[] = [];
      const localMap = new Map<string, string>();
      const fakeLocalStorage = {
        getItem: (key: string) => localMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          localMap.set(key, String(value));
        },
        removeItem: (key: string) => {
          localMap.delete(key);
        },
        clear: () => localMap.clear(),
      };
      const sessionMap = new Map<string, string>();
      const fakeSessionStorage = {
        getItem: (key: string) => sessionMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          sessionMap.set(key, String(value));
        },
        removeItem: (key: string) => {
          sessionMap.delete(key);
        },
        clear: () => sessionMap.clear(),
      };

      const postedBodies: Array<Record<string, unknown>> = [];
      const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
        if (init?.body) {
          postedBodies.push(
            JSON.parse(String(init.body)) as Record<string, unknown>,
          );
        }
        return Response.json({ ok: true });
      });

      let visibilityState: 'visible' | 'hidden' = 'visible';
      const env = await bootOfflinePage({
        pathname: '/articles/offline-long-1',
        onLine: false,
        scope: 'alice',
        cookie: 'feed-me-maybe-csrf=valid-csrf',
        withServiceWorker: false,
        fetchImpl,
        windowExtras: {
          localStorage: fakeLocalStorage,
          sessionStorage: fakeSessionStorage,
          innerHeight: 1000,
          get scrollY() {
            return currentScrollY;
          },
          set scrollY(v: number) {
            currentScrollY = v;
          },
          scrollTo: (arg1: number | { top?: number }, arg2?: number) => {
            const nextTop =
              typeof arg1 === 'object' && arg1 !== null
                ? Number(arg1.top ?? 0)
                : Number(arg2 ?? arg1 ?? 0);
            currentScrollY = nextTop;
            scrollToCalls.push(nextTop);
          },
          removeEventListener: () => undefined,
        },
        articles: [
          {
            id: 'offline-long-1',
            title: 'Offline Long Story',
            content:
              '<h2 id="sec-one">Section One</h2><p>Paragraph one</p>' +
              '<h2 id="sec-two">Section Two</h2><p>Paragraph two</p>',
            saved: true,
            read: false,
            hidden: false,
            reading_progress_ratio: 0.35,
            reading_checkpoint_heading_id: null,
            reading_checkpoint_heading_text: null,
            reading_checkpoint_updated_at: 1_700_000_000_000,
          },
          {
            id: 'offline-long-2',
            title: 'Offline Second Story',
            content: '<p>Second story body</p>',
            saved: false,
            read: true,
            hidden: false,
          },
        ],
      });

      Object.defineProperty(env.fakeWindow, 'scrollY', {
        configurable: true,
        get: () => currentScrollY,
        set: (v: number) => {
          currentScrollY = v;
        },
      });
      Object.defineProperty(env.document.documentElement, 'scrollHeight', {
        configurable: true,
        get: () => 2000,
      });
      Object.defineProperty(env.document, 'visibilityState', {
        configurable: true,
        get: () => visibilityState,
      });

      // 1. Scroll to 450px and click Save/Unsave -> rerenderReader preserves window.scrollY === 450
      currentScrollY = 450;
      const saveBtn = env.document.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(saveBtn).not.toBeNull();
      saveBtn.click();
      await env.flush();
      expect(currentScrollY).toBe(450);

      // Re-save and mark unread so article is saved && !read for 95% auto-read check
      const saveBtnAgain = env.document.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      saveBtnAgain.click();
      await env.flush();
      const readToggleBtn = env.document.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      if (readToggleBtn.textContent === 'Mark unread') {
        readToggleBtn.click();
        await env.flush();
      }

      // 2. Scroll to 500px (50%) and transition visibilityState to hidden -> flushes local progress & queues reading_checkpoint with checkpoint payload
      currentScrollY = 500;
      env.fakeWindow.dispatch('scroll');
      visibilityState = 'hidden';
      const visEvent = env.document.createEvent('Event');
      visEvent.initEvent('visibilitychange', false, false);
      env.document.dispatchEvent(visEvent);
      await env.flush();

      const progressMap = JSON.parse(
        fakeLocalStorage.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { ratio: number; scrollTop: number }>;
      expect(progressMap['offline-long-1']).toEqual(
        expect.objectContaining({ ratio: 0.5, scrollTop: 500 }),
      );

      const queuedCheckpoint = Array.from(env.outboxStore.values()).find(
        (item) =>
          item.articleId === 'offline-long-1' &&
          item.type === 'reading_checkpoint',
      ) as
        | {
            type: string;
            checkpoint?: {
              ratio: number;
              headingId: string | null;
              headingText: string | null;
              updatedAt: number;
            };
          }
        | undefined;
      expect(queuedCheckpoint?.checkpoint).toEqual(
        expect.objectContaining({
          ratio: 0.5,
          updatedAt: expect.any(Number),
        }),
      );

      // 3. Scroll past 95% twice on unread saved article -> queues 'read' mutation once
      visibilityState = 'visible';
      currentScrollY = 960;
      env.fakeWindow.dispatch('scroll');
      await env.flush();
      currentScrollY = 980;
      env.fakeWindow.dispatch('scroll');
      await env.flush();

      const readMutations = Array.from(env.outboxStore.values()).filter(
        (item) => item.articleId === 'offline-long-1' && item.type === 'read',
      );
      expect(readMutations).toHaveLength(1);

      // 4. Trigger pagehide -> flushes latest 98% local progress & checkpoint
      env.fakeWindow.dispatch('pagehide');
      await env.flush();
      const progressAfterPageHide = JSON.parse(
        fakeLocalStorage.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { ratio: number; scrollTop: number }>;
      expect(progressAfterPageHide['offline-long-1']).toEqual(
        expect.objectContaining({ ratio: 0.98, scrollTop: 980 }),
      );

      // 5. Reconnect online -> postInteractionWithCsrf replays full checkpoint payload (ratio, headingId, headingText, updatedAt)
      env.setOnline(true);
      await env.flush();
      await env.flush();

      const replayedCheckpoint = postedBodies.find(
        (body) =>
          body.articleId === 'offline-long-1' &&
          body.type === 'reading_checkpoint',
      );
      expect(replayedCheckpoint).toEqual(
        expect.objectContaining({
          articleId: 'offline-long-1',
          type: 'reading_checkpoint',
          ratio: 0.98,
          headingId: expect.anything(),
          headingText: expect.anything(),
          updatedAt: expect.any(Number),
        }),
      );

      // 6. Reopening /articles/offline-long-1 in a fresh offline page restores saved scroll position from feed-me-maybe:reading-progress
      currentScrollY = 0;
      scrollToCalls.length = 0;
      await bootOfflinePage({
        pathname: '/articles/offline-long-1',
        onLine: false,
        scope: 'alice',
        withServiceWorker: false,
        windowExtras: {
          localStorage: fakeLocalStorage,
          innerHeight: 1000,
          get scrollY() {
            return currentScrollY;
          },
          set scrollY(v: number) {
            currentScrollY = v;
          },
          scrollTo: (arg1: number | { top?: number }, arg2?: number) => {
            const nextTop =
              typeof arg1 === 'object' && arg1 !== null
                ? Number(arg1.top ?? 0)
                : Number(arg2 ?? arg1 ?? 0);
            currentScrollY = nextTop;
            scrollToCalls.push(nextTop);
          },
          removeEventListener: () => undefined,
        },
        articles: [
          {
            id: 'offline-long-1',
            title: 'Offline Long Story',
            content: '<p>Body</p>',
            saved: true,
            read: true,
            hidden: false,
          },
        ],
      });
      expect(currentScrollY).toBe(980);
    });

    it('suppresses async restore and rerenderReader scroll events in static/offline.js without queuing reading_checkpoint or auto-read while keeping genuine user scroll tracking', async () => {
      let currentScrollY = 0;
      let scrollToCalls = 0;
      const localMap = new Map<string, string>([
        [
          'feed-me-maybe:reading-progress',
          JSON.stringify({
            'offline-restore-96': {
              ratio: 0.96,
              scrollTop: 960,
              updatedAt: 1_700_000_000_000,
            },
          }),
        ],
      ]);
      const fakeLocalStorage = {
        getItem: (key: string) => localMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          localMap.set(key, String(value));
        },
        removeItem: (key: string) => {
          localMap.delete(key);
        },
        clear: () => localMap.clear(),
      };

      let visibilityState: 'visible' | 'hidden' = 'visible';
      const env = await bootOfflinePage({
        pathname: '/articles/offline-restore-96',
        onLine: false,
        scope: 'alice',
        withServiceWorker: false,
        windowExtras: {
          localStorage: fakeLocalStorage,
          innerHeight: 1000,
          get scrollY() {
            return currentScrollY;
          },
          set scrollY(v: number) {
            currentScrollY = v;
          },
          scrollTo: (arg1: number | { top?: number }, arg2?: number) => {
            scrollToCalls += 1;
            const nextTop =
              typeof arg1 === 'object' && arg1 !== null
                ? Number(arg1.top ?? 0)
                : Number(arg2 ?? arg1 ?? 0);
            currentScrollY = nextTop;
          },
          removeEventListener: () => undefined,
        },
        articles: [
          {
            id: 'offline-restore-96',
            title: 'Offline Restored High Ratio Story',
            content:
              '<h2 id="sec-one">Section One</h2><p>Paragraph one</p>' +
              '<h2 id="sec-two">Section Two</h2><p>Paragraph two</p>',
            saved: true,
            read: false,
            hidden: false,
            reading_progress_ratio: 0.96,
            reading_checkpoint_heading_id: null,
            reading_checkpoint_heading_text: null,
            reading_checkpoint_updated_at: 1_700_000_000_000,
          },
        ],
      });

      Object.defineProperty(env.fakeWindow, 'scrollY', {
        configurable: true,
        get: () => currentScrollY,
        set: (v: number) => {
          currentScrollY = v;
        },
      });
      Object.defineProperty(env.document.documentElement, 'scrollHeight', {
        configurable: true,
        get: () => 2000,
      });
      Object.defineProperty(env.document, 'visibilityState', {
        configurable: true,
        get: () => visibilityState,
      });

      const flushVisibilityHidden = async () => {
        visibilityState = 'hidden';
        const visEvent = env.document.createEvent('Event');
        visEvent.initEvent('visibilitychange', false, false);
        env.document.dispatchEvent(visEvent);
        await env.flush();
        visibilityState = 'visible';
      };

      const getOutboxItems = (articleId: string, type: string) =>
        Array.from(env.outboxStore.values()).filter(
          (item) => item.articleId === articleId && item.type === type,
        );

      // 1. Initial restore landed at 960px (96%) -> async scroll event at restored position must be suppressed
      expect(currentScrollY).toBe(960);
      env.fakeWindow.dispatch('scroll');
      await flushVisibilityHidden();

      expect(
        getOutboxItems('offline-restore-96', 'reading_checkpoint'),
      ).toHaveLength(0);
      expect(getOutboxItems('offline-restore-96', 'read')).toHaveLength(0);
      const storedAfterRestore = JSON.parse(
        fakeLocalStorage.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { updatedAt: number }>;
      expect(storedAfterRestore['offline-restore-96']?.updatedAt).toBe(
        1_700_000_000_000,
      );

      // 2. Action button updates in place without re-rendering or calling scrollTo
      const scrollCallsBeforeSave = scrollToCalls;
      const saveBtn = env.document.querySelector(
        'button[data-action="save"]',
      ) as HTMLButtonElement;
      expect(saveBtn).not.toBeNull();
      saveBtn.click();
      await env.flush();
      expect(currentScrollY).toBe(960);
      expect(scrollToCalls).toBe(scrollCallsBeforeSave);
      expect(saveBtn.textContent).toBe('Save');

      await flushVisibilityHidden();

      expect(
        getOutboxItems('offline-restore-96', 'reading_checkpoint'),
      ).toHaveLength(0);

      // 3. Genuine user scroll queues reading_checkpoint and updates local progress
      currentScrollY = 700;
      env.fakeWindow.dispatch('scroll');
      await flushVisibilityHidden();

      const checkpoints = getOutboxItems(
        'offline-restore-96',
        'reading_checkpoint',
      ) as Array<{ checkpoint?: { ratio: number; updatedAt: number } }>;
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]?.checkpoint).toEqual(
        expect.objectContaining({
          ratio: 0.7,
          updatedAt: expect.any(Number),
        }),
      );
      const storedAfterUserScroll = JSON.parse(
        fakeLocalStorage.getItem('feed-me-maybe:reading-progress') ?? '{}',
      ) as Record<string, { ratio: number; scrollTop: number }>;
      expect(storedAfterUserScroll['offline-restore-96']).toEqual(
        expect.objectContaining({ ratio: 0.7, scrollTop: 700 }),
      );

      // 4. Heading restore suppresses the single async restore scroll event, while a subsequent user scroll queues a checkpoint
      currentScrollY = 0;
      const headingEnv = await bootOfflinePage({
        pathname: '/articles/offline-restore-heading',
        onLine: false,
        scope: 'alice',
        withServiceWorker: false,
        windowExtras: {
          localStorage: fakeLocalStorage,
          innerHeight: 1000,
          get scrollY() {
            return currentScrollY;
          },
          set scrollY(v: number) {
            currentScrollY = v;
          },
          scrollTo: (arg1: number | { top?: number }, arg2?: number) => {
            const nextTop =
              typeof arg1 === 'object' && arg1 !== null
                ? Number(arg1.top ?? 0)
                : Number(arg2 ?? arg1 ?? 0);
            currentScrollY = nextTop;
          },
          removeEventListener: () => undefined,
        },
        articles: [
          {
            id: 'offline-restore-heading',
            title: 'Offline Heading Story',
            content:
              '<h2 id="intro">Intro</h2><p>First</p>' +
              '<h2 id="deep-dive">Deep Dive</h2><p>Second</p>',
            saved: true,
            read: false,
            hidden: false,
            reading_progress_ratio: 0.5,
            reading_checkpoint_heading_id: 'deep-dive',
            reading_checkpoint_heading_text: 'Deep Dive',
            reading_checkpoint_updated_at: 1_700_000_100_000,
          },
        ],
      });
      Object.defineProperty(headingEnv.fakeWindow, 'scrollY', {
        configurable: true,
        get: () => currentScrollY,
        set: (v: number) => {
          currentScrollY = v;
        },
      });
      Object.defineProperty(
        headingEnv.document.documentElement,
        'scrollHeight',
        {
          configurable: true,
          get: () => 2000,
        },
      );
      let headingVisibility: 'visible' | 'hidden' = 'visible';
      Object.defineProperty(headingEnv.document, 'visibilityState', {
        configurable: true,
        get: () => headingVisibility,
      });

      currentScrollY = 500;
      headingEnv.fakeWindow.dispatch('scroll');
      headingVisibility = 'hidden';
      const headingVisEvent = headingEnv.document.createEvent('Event');
      headingVisEvent.initEvent('visibilitychange', false, false);
      headingEnv.document.dispatchEvent(headingVisEvent);
      await headingEnv.flush();

      expect(
        Array.from(headingEnv.outboxStore.values()).filter(
          (item) =>
            item.articleId === 'offline-restore-heading' &&
            item.type === 'reading_checkpoint',
        ),
      ).toHaveLength(0);

      headingVisibility = 'visible';
      currentScrollY = 650;
      headingEnv.fakeWindow.dispatch('scroll');
      headingVisibility = 'hidden';
      const headingVisEvent2 = headingEnv.document.createEvent('Event');
      headingVisEvent2.initEvent('visibilitychange', false, false);
      headingEnv.document.dispatchEvent(headingVisEvent2);
      await headingEnv.flush();

      const headingCheckpoints = Array.from(
        headingEnv.outboxStore.values(),
      ).filter(
        (item) =>
          item.articleId === 'offline-restore-heading' &&
          item.type === 'reading_checkpoint',
      ) as Array<{ checkpoint?: { ratio: number } }>;
      expect(headingCheckpoints).toHaveLength(1);
      expect(headingCheckpoints[0]?.checkpoint).toEqual(
        expect.objectContaining({ ratio: 0.65 }),
      );
    });

    it('syncs reader action bar labels on 95% scroll auto-read and rolls back labels and autoMarkedRead on failed or rejected scroll writes', async () => {
      let currentScrollY = 0;
      let nextWriteError: Error | null = null;
      const env = await bootOfflinePage({
        pathname: '/articles/scroll-sync-1',
        onLine: false,
        scope: 'alice',
        withServiceWorker: false,
        windowExtras: {
          innerHeight: 1000,
          get scrollY() {
            return currentScrollY;
          },
          set scrollY(v: number) {
            currentScrollY = v;
          },
          scrollTo: (arg1: number | { top?: number }, arg2?: number) => {
            currentScrollY =
              typeof arg1 === 'object' && arg1 !== null
                ? Number(arg1.top ?? 0)
                : Number(arg2 ?? arg1 ?? 0);
          },
          removeEventListener: () => undefined,
        },
        articles: [
          {
            id: 'scroll-sync-1',
            title: 'Saved Scroll Sync Story',
            content: '<p>Long saved story body</p>',
            saved: true,
            read: false,
            read_at: null,
            history_cached: false,
            hidden: false,
          },
        ],
        onTransaction: (_storeNames, mode) => {
          if (mode !== 'readwrite') return;
          if (nextWriteError) {
            const err = nextWriteError;
            nextWriteError = null;
            return { error: err };
          }
        },
      });

      Object.defineProperty(env.fakeWindow, 'scrollY', {
        configurable: true,
        get: () => currentScrollY,
        set: (v: number) => {
          currentScrollY = v;
        },
      });
      Object.defineProperty(env.document.documentElement, 'scrollHeight', {
        configurable: true,
        get: () => 2000,
      });

      const readBtn = env.document.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(readBtn).not.toBeNull();
      // Initial open marked the article read; mark unread to test 95% scroll auto-read.
      expect(readBtn.textContent).toBe('Mark unread');
      readBtn.click();
      await env.flush();
      expect(readBtn.textContent).toBe('Mark read');

      // 1. Successful 95% scroll auto-read updates label immediately and next click queues 'unread'
      currentScrollY = 960;
      env.fakeWindow.dispatch('scroll');
      expect(readBtn.textContent).toBe('Mark unread');
      await env.flush();
      expect(readBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(env.outboxStore.values()).filter(
          (item) => item.articleId === 'scroll-sync-1' && item.type === 'read',
        ),
      ).toHaveLength(1);

      readBtn.click();
      await env.flush();
      expect(readBtn.textContent).toBe('Mark read');
      expect(
        Array.from(env.outboxStore.values()).some(
          (item) =>
            item.articleId === 'scroll-sync-1' && item.type === 'unread',
        ),
      ).toBe(true);

      // 2. Rejected scroll write rolls back article fields, label, and autoMarkedRead so a retry succeeds
      nextWriteError = new Error('IDB scroll read failure');
      currentScrollY = 965;
      env.fakeWindow.dispatch('scroll');
      expect(readBtn.textContent).toBe('Mark unread');
      await env.flush();
      expect(readBtn.textContent).toBe('Mark read');
      expect(
        Array.from(env.outboxStore.values()).some(
          (item) => item.articleId === 'scroll-sync-1' && item.type === 'read',
        ),
      ).toBe(false);

      // Because autoMarkedRead was reset, scrolling past 95% again retries and succeeds
      currentScrollY = 975;
      env.fakeWindow.dispatch('scroll');
      await env.flush();
      expect(readBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(env.outboxStore.values()).some(
          (item) => item.articleId === 'scroll-sync-1' && item.type === 'read',
        ),
      ).toBe(true);

      // 3. !queued scroll write (scope mismatch) rolls back label and keeps next click aligned
      readBtn.click();
      await env.flush();
      expect(readBtn.textContent).toBe('Mark read');

      env.metaStore.set('active-scope', {
        key: 'active-scope',
        value: 'other-user',
      });
      currentScrollY = 985;
      env.fakeWindow.dispatch('scroll');
      expect(readBtn.textContent).toBe('Mark unread');
      await env.flush();
      expect(readBtn.textContent).toBe('Mark read');

      // Restore scope and verify clicking 'Mark read' queues 'read' (not inverted to 'unread')
      env.metaStore.set('active-scope', {
        key: 'active-scope',
        value: 'alice',
      });
      readBtn.click();
      await env.flush();
      expect(readBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(env.outboxStore.values()).some(
          (item) => item.articleId === 'scroll-sync-1' && item.type === 'read',
        ),
      ).toBe(true);
    });

    it('syncs reader action bar labels and autoMarkedRead on failed or rejected open rollback and skips detached action bars', async () => {
      // 1. Rejected open write reverts article state, readBtn label, and autoMarkedRead
      let currentScrollY = 0;
      let failFirstOpen = true;
      const rejectedEnv = await bootOfflinePage({
        pathname: '/articles/open-reject-1',
        onLine: false,
        scope: 'alice',
        withServiceWorker: false,
        windowExtras: {
          innerHeight: 1000,
          get scrollY() {
            return currentScrollY;
          },
          set scrollY(v: number) {
            currentScrollY = v;
          },
          scrollTo: (arg1: number | { top?: number }, arg2?: number) => {
            currentScrollY =
              typeof arg1 === 'object' && arg1 !== null
                ? Number(arg1.top ?? 0)
                : Number(arg2 ?? arg1 ?? 0);
          },
          removeEventListener: () => undefined,
        },
        articles: [
          {
            id: 'open-reject-1',
            title: 'Rejected Open Story',
            content: '<p>Saved story body</p>',
            saved: true,
            read: false,
            read_at: null,
            history_cached: false,
            hidden: false,
          },
        ],
        onTransaction: (_storeNames, mode) => {
          if (mode === 'readwrite' && failFirstOpen) {
            failFirstOpen = false;
            return { error: new Error('IDB open failure') };
          }
        },
      });

      Object.defineProperty(rejectedEnv.fakeWindow, 'scrollY', {
        configurable: true,
        get: () => currentScrollY,
        set: (v: number) => {
          currentScrollY = v;
        },
      });
      Object.defineProperty(
        rejectedEnv.document.documentElement,
        'scrollHeight',
        {
          configurable: true,
          get: () => 2000,
        },
      );

      const rejectedReadBtn = rejectedEnv.document.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(rejectedReadBtn).not.toBeNull();
      expect(rejectedReadBtn.textContent).toBe('Mark read');
      expect(Array.from(rejectedEnv.outboxStore.values())).toEqual([]);

      // Because autoMarkedRead was reset to false on rollback, 95% scroll auto-read works
      currentScrollY = 960;
      rejectedEnv.fakeWindow.dispatch('scroll');
      await rejectedEnv.flush();
      expect(rejectedReadBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(rejectedEnv.outboxStore.values()).some(
          (item) => item.articleId === 'open-reject-1' && item.type === 'read',
        ),
      ).toBe(true);

      // 2. !queued open rollback via scope mismatch and detached action bar guard across neighbor navigation
      const sessionMap = new Map<string, string>();
      sessionMap.set(
        'feed-me-maybe:reader-queue',
        JSON.stringify({ ids: ['open-nav-1', 'open-nav-2'] }),
      );
      const makeStore = (map: Map<string, string>) => ({
        get length() {
          return map.size;
        },
        clear: () => map.clear(),
        getItem: (k: string) => map.get(k) ?? null,
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        removeItem: (k: string) => {
          map.delete(k);
        },
        setItem: (k: string, v: string) => {
          map.set(k, String(v));
        },
      });
      const synth = {
        paused: false,
        getVoices: () => [],
        cancel: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        speak: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      class MockUtterance {
        text: string;
        rate = 1;
        lang = '';
        voice: unknown = null;
        onend: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor(text = '') {
          this.text = text;
        }
      }
      const mediaActions = new Map<string, (() => void) | null>();
      const mediaSession = {
        metadata: null as unknown,
        playbackState: 'none',
        setActionHandler: (action: string, handler: (() => void) | null) => {
          mediaActions.set(action, handler);
        },
      };
      class MockMediaMetadata {
        title: string;
        artist: string;
        album: string;
        artwork: unknown[];
        constructor(init: Record<string, unknown>) {
          this.title = String(init.title ?? '');
          this.artist = String(init.artist ?? '');
          this.album = String(init.album ?? '');
          this.artwork = Array.isArray(init.artwork) ? init.artwork : [];
        }
      }

      let holdFirstOpen = true;
      const openHoldState: { release: (() => void) | null } = { release: null };
      const navEnv = await bootOfflinePage({
        pathname: '/articles/open-nav-1',
        onLine: false,
        scope: 'alice',
        withServiceWorker: false,
        navigatorExtras: {
          language: 'en-US',
          mediaSession,
        },
        windowExtras: {
          localStorage: makeStore(new Map<string, string>()),
          sessionStorage: makeStore(sessionMap),
          speechSynthesis: synth,
          SpeechSynthesisUtterance: MockUtterance,
          MediaMetadata: MockMediaMetadata,
        },
        articles: [
          {
            id: 'open-nav-1',
            title: 'First Nav Story',
            content: '<p>First story body</p>',
            saved: false,
            read: false,
            hidden: false,
          },
          {
            id: 'open-nav-2',
            title: 'Second Nav Story',
            content: '<p>Second story body</p>',
            saved: true,
            read: false,
            hidden: false,
          },
        ],
        onTransaction: (_storeNames, mode) => {
          if (mode === 'readwrite' && holdFirstOpen) {
            holdFirstOpen = false;
            return {
              hold: new Promise<void>((resolve) => {
                openHoldState.release = resolve;
              }),
              error: new Error('Delayed open failure'),
            };
          }
        },
      });

      const detachedReadBtn = navEnv.document.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(detachedReadBtn).not.toBeNull();
      expect(detachedReadBtn.textContent).toBe('Mark unread');

      const listenBtn = navEnv.results.querySelector(
        '[data-offline-speech-toggle]',
      ) as HTMLButtonElement;
      expect(listenBtn).not.toBeNull();
      listenBtn.click();
      expect(mediaActions.get('nexttrack')).toBeTypeOf('function');

      // Cause !queued on open-nav-2 via scope mismatch, then navigate before open-nav-1 settles
      navEnv.metaStore.set('active-scope', {
        key: 'active-scope',
        value: 'other-user',
      });
      mediaActions.get('nexttrack')?.();

      const activeReadBtn = navEnv.document.querySelector(
        'button[data-action="read"]',
      ) as HTMLButtonElement;
      expect(activeReadBtn).not.toBeNull();
      expect(activeReadBtn).not.toBe(detachedReadBtn);
      expect(activeReadBtn.textContent).toBe('Mark unread');

      // Release the delayed failing open for open-nav-1 (unblocking open-nav-2's !queued write)
      openHoldState.release?.();
      await navEnv.flush();
      // Detached open-nav-1 button is NOT mutated; active open-nav-2 button reverts to 'Mark read'
      expect(detachedReadBtn.textContent).toBe('Mark unread');
      expect(activeReadBtn.textContent).toBe('Mark read');

      // Restore scope and verify clicking activeReadBtn queues 'read' (aligned with 'Mark read')
      navEnv.metaStore.set('active-scope', {
        key: 'active-scope',
        value: 'alice',
      });
      activeReadBtn.click();
      await navEnv.flush();
      expect(activeReadBtn.textContent).toBe('Mark unread');
      expect(
        Array.from(navEnv.outboxStore.values()).some(
          (item) => item.articleId === 'open-nav-2' && item.type === 'read',
        ),
      ).toBe(true);
    });

    it('applies saved reader typography preferences in static/offline.html and static/offline.js', async () => {
      const localMap = new Map<string, string>([
        [
          'feed-me-maybe:reader-typography',
          JSON.stringify({
            fontScale: 1.25,
            fontFamily: 'serif',
            lineSpacing: 'relaxed',
            columnWidth: 'narrow',
            surfaceTheme: 'sepia',
          }),
        ],
      ]);
      const makeStore = (map: Map<string, string>) => ({
        getItem: (key: string) =>
          map.has(key) ? (map.get(key) ?? null) : null,
        setItem: (key: string, value: string) => {
          map.set(key, String(value));
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      });

      const env = await bootOfflinePage({
        pathname: '/articles/typo-1',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(localMap),
        },
        articles: [
          {
            id: 'typo-1',
            title: 'Offline Typography Article',
            content: '<p>Readable offline paragraph.</p>',
          },
        ],
      });

      expect(env.offlineHtml).toContain(
        'max-width: var(--reader-max-width, 46rem);',
      );
      expect(env.offlineHtml).toContain(
        'font-family: var(--reader-font-family, system-ui, sans-serif);',
      );
      expect(env.offlineHtml).toContain(
        'font-size: calc(1rem * var(--reader-font-scale, 1));',
      );
      expect(env.offlineHtml).toContain(
        'line-height: var(--reader-line-height, 1.65);',
      );
      expect(env.offlineHtml).toContain(
        ":root[data-reader-surface-theme='sepia'] .article-body",
      );

      const articleBody = env.results.querySelector(
        '.article-body',
      ) as HTMLElement | null;
      expect(articleBody).not.toBeNull();
      expect(
        env.document.documentElement.getAttribute('data-reader-surface-theme'),
      ).toBe('sepia');
      expect(articleBody!.style.getPropertyValue('--reader-font-scale')).toBe(
        '1.25',
      );
      expect(
        articleBody!.style.getPropertyValue('--reader-font-family'),
      ).toContain('Georgia');
      expect(articleBody!.style.getPropertyValue('--reader-line-height')).toBe(
        '2',
      );
      expect(
        env.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('40rem');
    });

    it('supports legacy reader-scale fallback, clamping, and malformed/unavailable storage recovery offline', async () => {
      const makeStore = (map: Map<string, string>) => ({
        getItem: (key: string) =>
          map.has(key) ? (map.get(key) ?? null) : null,
        setItem: (key: string, value: string) => {
          map.set(key, String(value));
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      });

      // 1. Legacy reader-scale fallback when structured JSON is absent (with clamping)
      const legacyMap = new Map<string, string>([
        ['feed-me-maybe:reader-scale', '2.1'],
      ]);
      const legacyEnv = await bootOfflinePage({
        pathname: '/articles/typo-legacy',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(legacyMap),
        },
        articles: [
          {
            id: 'typo-legacy',
            title: 'Legacy Scale Article',
            content: '<p>Legacy scale body.</p>',
          },
        ],
      });
      const legacyBody = legacyEnv.results.querySelector(
        '.article-body',
      ) as HTMLElement;
      expect(legacyBody.style.getPropertyValue('--reader-font-scale')).toBe(
        '1.5',
      );
      expect(
        legacyBody.style.getPropertyValue('--reader-font-family'),
      ).toContain('ui-sans-serif');
      expect(legacyBody.style.getPropertyValue('--reader-line-height')).toBe(
        '1.75',
      );
      expect(
        legacyEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('56rem');

      // 2. Structured JSON missing fontScale falls back to legacy reader-scale while keeping other fields
      const partialMap = new Map<string, string>([
        [
          'feed-me-maybe:reader-typography',
          JSON.stringify({
            fontFamily: 'mono',
            lineSpacing: 'compact',
            columnWidth: 'medium',
            surfaceTheme: 'not-a-theme',
          }),
        ],
        ['feed-me-maybe:reader-scale', '0.5'],
      ]);
      const partialEnv = await bootOfflinePage({
        pathname: '/articles/typo-partial',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(partialMap),
        },
        articles: [
          {
            id: 'typo-partial',
            title: 'Partial Prefs Article',
            content: '<p>Partial prefs body.</p>',
          },
        ],
      });
      const partialBody = partialEnv.results.querySelector(
        '.article-body',
      ) as HTMLElement;
      expect(
        partialEnv.document.documentElement.getAttribute(
          'data-reader-surface-theme',
        ),
      ).toBe('dark');
      expect(partialBody.style.getPropertyValue('--reader-font-scale')).toBe(
        '0.85',
      );
      expect(
        partialBody.style.getPropertyValue('--reader-font-family'),
      ).toContain('ui-monospace');
      expect(partialBody.style.getPropertyValue('--reader-line-height')).toBe(
        '1.5',
      );
      expect(
        partialEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('48rem');

      // 3. Malformed JSON recovers to defaults
      const malformedMap = new Map<string, string>([
        ['feed-me-maybe:reader-typography', '{not valid json'],
      ]);
      const malformedEnv = await bootOfflinePage({
        pathname: '/articles/typo-malformed',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(malformedMap),
        },
        articles: [
          {
            id: 'typo-malformed',
            title: 'Malformed Prefs Article',
            content: '<p>Malformed prefs body.</p>',
          },
        ],
      });
      const malformedBody = malformedEnv.results.querySelector(
        '.article-body',
      ) as HTMLElement;
      expect(malformedBody.style.getPropertyValue('--reader-font-scale')).toBe(
        '1',
      );
      expect(
        malformedBody.style.getPropertyValue('--reader-font-family'),
      ).toContain('ui-sans-serif');
      expect(malformedBody.style.getPropertyValue('--reader-line-height')).toBe(
        '1.75',
      );
      expect(
        malformedEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('56rem');

      // 4. Throwing localStorage recovers to defaults
      const throwingEnv = await bootOfflinePage({
        pathname: '/articles/typo-throwing',
        onLine: false,
        windowExtras: {
          localStorage: {
            getItem() {
              throw new Error('SecurityError');
            },
          },
        },
        articles: [
          {
            id: 'typo-throwing',
            title: 'Throwing Storage Article',
            content: '<p>Throwing storage body.</p>',
          },
        ],
      });
      const throwingBody = throwingEnv.results.querySelector(
        '.article-body',
      ) as HTMLElement;
      expect(throwingBody.style.getPropertyValue('--reader-font-scale')).toBe(
        '1',
      );
      expect(
        throwingBody.style.getPropertyValue('--reader-font-family'),
      ).toContain('ui-sans-serif');
      expect(throwingBody.style.getPropertyValue('--reader-line-height')).toBe(
        '1.75',
      );
      expect(
        throwingEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('56rem');
    });

    it('syncs cross-tab storage updates, cleans up --reader-max-width on reader teardown, and leaves non-article routes untouched', async () => {
      const localMap = new Map<string, string>([
        [
          'feed-me-maybe:reader-typography',
          JSON.stringify({
            fontScale: 1.1,
            fontFamily: 'sans',
            lineSpacing: 'default',
            columnWidth: 'medium',
            surfaceTheme: 'light',
          }),
        ],
      ]);
      const makeStore = (map: Map<string, string>) => ({
        getItem: (key: string) =>
          map.has(key) ? (map.get(key) ?? null) : null,
        setItem: (key: string, value: string) => {
          map.set(key, String(value));
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      });

      // Non-article route does not apply --reader-max-width on document.body
      const listEnv = await bootOfflinePage({
        pathname: '/',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(localMap),
        },
        articles: [
          {
            id: 'list-1',
            title: 'List Story',
            summary: 'List card summary.',
          },
        ],
      });
      expect(
        listEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('');

      // Article route applies preferences and updates on relevant storage events
      const readerEnv = await bootOfflinePage({
        pathname: '/articles/typo-sync',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(localMap),
        },
        articles: [
          {
            id: 'typo-sync',
            title: 'Synced Typography Article',
            content: '<p>Cross-tab typography body.</p>',
          },
        ],
      });
      const bodyEl = readerEnv.results.querySelector(
        '.article-body',
      ) as HTMLElement;
      expect(bodyEl.style.getPropertyValue('--reader-font-scale')).toBe('1.1');
      expect(
        readerEnv.document.documentElement.getAttribute(
          'data-reader-surface-theme',
        ),
      ).toBe('light');
      expect(
        readerEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('48rem');

      // Unrelated key is ignored
      localMap.set(
        'feed-me-maybe:reader-typography',
        JSON.stringify({
          fontScale: 1.4,
          fontFamily: 'serif',
          lineSpacing: 'relaxed',
          columnWidth: 'narrow',
          surfaceTheme: 'high-contrast',
        }),
      );
      readerEnv.fakeWindow.dispatch('storage', {
        type: 'storage',
        key: 'unrelated:key',
      });
      expect(bodyEl.style.getPropertyValue('--reader-font-scale')).toBe('1.1');

      // Typography key triggers live update
      readerEnv.fakeWindow.dispatch('storage', {
        type: 'storage',
        key: 'feed-me-maybe:reader-typography',
      });
      expect(bodyEl.style.getPropertyValue('--reader-font-scale')).toBe('1.4');
      expect(
        readerEnv.document.documentElement.getAttribute(
          'data-reader-surface-theme',
        ),
      ).toBe('high-contrast');
      expect(bodyEl.style.getPropertyValue('--reader-font-family')).toContain(
        'Georgia',
      );
      expect(bodyEl.style.getPropertyValue('--reader-line-height')).toBe('2');
      expect(
        readerEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('40rem');

      // Storage clear (key: null) reverts to defaults
      localMap.clear();
      readerEnv.fakeWindow.dispatch('storage', {
        type: 'storage',
        key: null,
      });
      expect(bodyEl.style.getPropertyValue('--reader-font-scale')).toBe('1');
      expect(
        readerEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('56rem');
      expect(
        readerEnv.document.documentElement.getAttribute(
          'data-reader-surface-theme',
        ),
      ).toBe('dark');

      // Teardown via pagehide clears --reader-max-width and removes the storage listener
      readerEnv.fakeWindow.dispatch('pagehide');
      expect(
        readerEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('');
      expect(
        readerEnv.document.documentElement.hasAttribute(
          'data-reader-surface-theme',
        ),
      ).toBe(false);

      localMap.set('feed-me-maybe:reader-scale', '1.3');
      readerEnv.fakeWindow.dispatch('storage', {
        type: 'storage',
        key: 'feed-me-maybe:reader-scale',
      });
      expect(
        readerEnv.document.body.style.getPropertyValue('--reader-max-width'),
      ).toBe('');
      expect(bodyEl.style.getPropertyValue('--reader-font-scale')).toBe('1');
    });

    it('honors hideImages at render time in static/offline.js and static/offline.html with non-destructive placeholders, reveal focus handoff, and storage sync', async () => {
      const localMap = new Map<string, string>([
        [
          'feed-me-maybe:reader-typography',
          JSON.stringify({
            hideImages: true,
          }),
        ],
      ]);
      const makeStore = (map: Map<string, string>) => ({
        getItem: (key: string) =>
          map.has(key) ? (map.get(key) ?? null) : null,
        setItem: (key: string, value: string) => {
          map.set(key, String(value));
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      });

      const env = await bootOfflinePage({
        pathname: '/articles/offline-hide-1',
        onLine: false,
        windowExtras: {
          localStorage: makeStore(localMap),
        },
        articles: [
          {
            id: 'offline-hide-1',
            title: 'Offline Hidden Images Story',
            url: 'https://example.com/posts/offline-hide-1',
            image_url: 'https://example.com/hero.jpg',
            content:
              '<p>Lead paragraph.</p>' +
              '<figure><img src="https://example.com/chart.png" alt="Offline revenue chart" title="Revenue breakdown" /><figcaption>Offline revenue chart</figcaption></figure>' +
              '<p><picture><source srcset="https://example.com/photo-2x.webp" type="image/webp" /><img src="https://example.com/photo.jpg" alt="Studio photo" /></picture></p>' +
              '<p><a href="https://example.com/full.jpg"><img src="https://example.com/thumb.jpg" alt="Linked offline image" /></a></p>',
          },
        ],
      });

      // Verify static/offline.html CSS rules for hidden images and 2.75rem coarse-pointer touch target
      expect(env.offlineHtml).toContain(
        "[data-hide-images='true'] img:not([data-image-revealed='true'])",
      );
      expect(env.offlineHtml).toContain(
        "[data-hide-images='true'] picture:not([data-image-revealed='true'])",
      );
      expect(env.offlineHtml).toMatch(
        /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?\.article-image-placeholder[\s\S]*?min-width:\s*2\.75rem;[\s\S]*?min-height:\s*2\.75rem;/,
      );

      const bodyEl = env.results.querySelector(
        '.article-body',
      ) as HTMLElement | null;
      const heroEl = env.results.querySelector(
        '.article-hero',
      ) as HTMLElement | null;
      expect(bodyEl).not.toBeNull();
      expect(heroEl).not.toBeNull();
      expect(bodyEl!.getAttribute('data-hide-images')).toBe('true');
      expect(heroEl!.getAttribute('data-hide-images')).toBe('true');

      // Zero live src or srcset attributes on initial mount (hero and inline)
      expect(env.results.querySelectorAll('img[src]').length).toBe(0);
      expect(env.results.querySelectorAll('source[srcset]').length).toBe(0);

      const heroImg = heroEl!.querySelector('img') as HTMLElement | null;
      expect(heroImg?.getAttribute('data-deferred-src')).toBe(
        'https://example.com/hero.jpg',
      );
      const heroPlaceholder = heroEl!.querySelector(
        'button[data-reader-hero-placeholder="true"]',
      ) as HTMLButtonElement | null;
      expect(heroPlaceholder).not.toBeNull();
      expect(heroPlaceholder!.getAttribute('data-tts-ignore')).toBe('true');
      expect(heroPlaceholder!.textContent).toContain('Show image');

      // Wrapper nodes stay connected in the DOM
      const figureNode = bodyEl!.querySelector('figure');
      const figcaptionNode = bodyEl!.querySelector('figcaption');
      const anchorNode = bodyEl!.querySelector(
        'a[href="https://example.com/full.jpg"]',
      ) as HTMLElement | null;
      expect(figureNode).not.toBeNull();
      expect(figcaptionNode?.textContent).toBe('Offline revenue chart');
      expect(anchorNode).not.toBeNull();

      const inlinePlaceholders = Array.from(
        bodyEl!.querySelectorAll<HTMLButtonElement>(
          'button[data-reader-image-placeholder="true"]',
        ),
      );
      expect(inlinePlaceholders).toHaveLength(3);
      for (const btn of inlinePlaceholders) {
        expect(btn.getAttribute('data-tts-ignore')).toBe('true');
        expect(btn.closest('a[href]')).toBeNull();
      }

      // Reveal hero image -> restores src, marks revealed, removes placeholder
      heroPlaceholder!.click();
      expect(heroImg!.getAttribute('src')).toBe('https://example.com/hero.jpg');
      expect(heroImg!.hasAttribute('data-deferred-src')).toBe(false);
      expect(heroImg!.getAttribute('data-image-revealed')).toBe('true');
      expect(
        heroEl!.querySelector('button[data-reader-hero-placeholder="true"]'),
      ).toBeNull();

      // Reveal linked inline image -> restores src, marks revealed, moves focus to parent anchor
      let anchorFocused = false;
      anchorNode!.focus = () => {
        anchorFocused = true;
      };
      const linkedPlaceholder = inlinePlaceholders.find((btn) =>
        btn.textContent?.includes('Linked offline image'),
      )!;
      linkedPlaceholder.click();
      expect(anchorNode!.querySelector('img')?.getAttribute('src')).toBe(
        'https://example.com/thumb.jpg',
      );
      expect(
        anchorNode!.querySelector('img')?.getAttribute('data-image-revealed'),
      ).toBe('true');
      expect(anchorFocused).toBe(true);

      // Toggling hideImages off via storage event restores all remaining deferred sources cleanly
      localMap.set(
        'feed-me-maybe:reader-typography',
        JSON.stringify({ hideImages: false }),
      );
      env.fakeWindow.dispatch('storage', {
        type: 'storage',
        key: 'feed-me-maybe:reader-typography',
      });
      expect(bodyEl!.hasAttribute('data-hide-images')).toBe(false);
      expect(heroEl!.hasAttribute('data-hide-images')).toBe(false);
      expect(bodyEl!.querySelectorAll('img[src]').length).toBe(3);
      expect(bodyEl!.querySelectorAll('img[data-deferred-src]').length).toBe(0);
      expect(
        bodyEl!.querySelector('picture source')?.getAttribute('srcset'),
      ).toBe('https://example.com/photo-2x.webp');
      expect(
        bodyEl!.querySelectorAll('[data-reader-image-placeholder="true"]')
          .length,
      ).toBe(0);
    });
  });

  describe('post-login service worker registration and immutable chunk pruning', () => {
    it('suppresses registration on /login, unauthenticated, and synthetic offline sessions', () => {
      expect(isServiceWorkerRegistrationAllowed(undefined, '/')).toBe(false);
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/login')).toBe(
        false,
      );
      expect(isServiceWorkerRegistrationAllowed('offline', '/')).toBe(false);
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/')).toBe(true);
    });

    it('prunes stale build chunks and precached entries from runtime chunk cache and skips waiting only when all clients match', async () => {
      const buildBUrls = [
        '/_app/immutable/entry/start.buildB.js',
        '/_app/immutable/nodes/13.buildB.js',
      ];
      const storedEntries = new Map<string, Request>([
        [
          'https://reader.example/_app/immutable/entry/start.buildB.js',
          new Request(
            'https://reader.example/_app/immutable/entry/start.buildB.js',
          ),
        ],
        [
          'https://reader.example/_app/immutable/nodes/13.buildA.js',
          new Request(
            'https://reader.example/_app/immutable/nodes/13.buildA.js',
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
        async delete(request: Request) {
          return storedEntries.delete(request.url);
        },
      } as unknown as Cache;
      const fakeStorage = {
        async keys() {
          return storedEntries.size > 0 ? [IMMUTABLE_CHUNKS_CACHE_NAME] : [];
        },
        async open() {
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

      const verifiedClientIds = new Set<string>();
      expect(
        shouldSkipWaitingForUpgradedClients({
          sourceClientId: 'client-1',
          reportedAssetPaths: ['/_app/immutable/entry/start.buildB.js'],
          currentBuildUrls: buildBUrls,
          verifiedClientIds,
          openWindowClientIds: ['client-1', 'client-2'],
        }),
      ).toBe(false);
      expect(
        shouldSkipWaitingForUpgradedClients({
          sourceClientId: 'client-2',
          reportedAssetPaths: ['/_app/immutable/nodes/13.buildB.js'],
          currentBuildUrls: buildBUrls,
          verifiedClientIds,
          openWindowClientIds: ['client-1', 'client-2'],
        }),
      ).toBe(true);

      expect(
        collectCurrentDocumentImmutablePaths(
          {
            querySelectorAll() {
              return [
                {
                  getAttribute: (attr: string) =>
                    attr === 'href'
                      ? '/_app/immutable/assets/0.hash1.css'
                      : null,
                },
              ] as unknown as NodeListOf<Element>;
            },
          },
          'https://reader.example',
          'https://reader.example/_app/immutable/chunks/pwa.hash1.js',
        ),
      ).toEqual([
        '/_app/immutable/assets/0.hash1.css',
        '/_app/immutable/chunks/pwa.hash1.js',
      ]);

      const idleCallbacks = new Map<number, () => void>();
      let nextIdleId = 1;
      const registerSpy = vi.fn(async () => ({
        waiting: null,
        installing: null,
        update: vi.fn(async () => undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      vi.stubGlobal('window', {
        location: { origin: 'https://reader.example' },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        requestIdleCallback: vi.fn((cb: () => void) => {
          const id = nextIdleId++;
          idleCallbacks.set(id, cb);
          return id;
        }),
        cancelIdleCallback: vi.fn((id: number) => idleCallbacks.delete(id)),
      });
      vi.stubGlobal('document', {
        readyState: 'complete',
        visibilityState: 'visible',
        querySelectorAll: () => [],
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('navigator', {
        onLine: true,
        serviceWorker: {
          register: registerSpy,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });
      const cleanup = registerAuthenticatedServiceWorker({
        enabled: true,
        sessionId: 'sess-1',
        pathname: '/',
      });
      expect(registerSpy).not.toHaveBeenCalled();
      const [, runIdle] = [...idleCallbacks.entries()][0]!;
      runIdle();
      await Promise.resolve();
      expect(registerSpy).toHaveBeenCalledWith('/service-worker.js', {
        scope: '/',
        type: 'classic',
        updateViaCache: 'none',
      });
      cleanup();
    });

    it('detects persistent waiting workers after debounce, triggers FEED_ME_MAYBE_SKIP_WAITING reload once when online, and suppresses offline or initial-install prompts', async () => {
      vi.useFakeTimers();
      try {
        const { addToast, getToasts, removeToast } =
          await import('#lib/stores/toast.svelte.ts');
        while (getToasts().length > 0) {
          removeToast(getToasts()[0].id);
        }

        const createEventTarget = () => {
          const listeners = new Map<string, Set<(event?: any) => void>>();
          return {
            addEventListener: vi.fn(
              (type: string, cb: (event?: any) => void) => {
                let set = listeners.get(type);
                if (!set) {
                  set = new Set();
                  listeners.set(type, set);
                }
                set.add(cb);
              },
            ),
            removeEventListener: vi.fn(
              (type: string, cb: (event?: any) => void) => {
                listeners.get(type)?.delete(cb);
              },
            ),
            dispatch: (type: string, event?: any) => {
              for (const cb of [...(listeners.get(type) ?? [])]) {
                cb(event);
              }
            },
          };
        };

        const createWaitingWorker = () => {
          const events = createEventTarget();
          return {
            state: 'installed' as ServiceWorkerState,
            postMessage: vi.fn(),
            addEventListener: events.addEventListener,
            removeEventListener: events.removeEventListener,
            dispatch: events.dispatch,
          };
        };

        const setupHarness = (opts: {
          hasController: boolean;
          onLine?: boolean;
          waitingWorker: ReturnType<typeof createWaitingWorker> | null;
        }) => {
          const idleCallbacks = new Map<number, () => void>();
          let nextIdleId = 1;
          const windowEvents = createEventTarget();
          const documentEvents = createEventTarget();
          const swEvents = createEventTarget();
          const regEvents = createEventTarget();
          const reloadSpy = vi.fn();
          const registration: {
            waiting: ReturnType<typeof createWaitingWorker> | null;
            installing: ReturnType<typeof createWaitingWorker> | null;
            update: ReturnType<typeof vi.fn>;
            addEventListener: ReturnType<typeof vi.fn>;
            removeEventListener: ReturnType<typeof vi.fn>;
          } = {
            waiting: opts.waitingWorker,
            installing: null,
            update: vi.fn(async () => undefined),
            addEventListener: regEvents.addEventListener,
            removeEventListener: regEvents.removeEventListener,
          };
          const nav = {
            onLine: opts.onLine ?? true,
            serviceWorker: {
              controller: opts.hasController ? ({} as ServiceWorker) : null,
              register: vi.fn(async () => registration),
              addEventListener: swEvents.addEventListener,
              removeEventListener: swEvents.removeEventListener,
            },
          };
          vi.stubGlobal('window', {
            location: { origin: 'https://reader.example', reload: reloadSpy },
            addEventListener: windowEvents.addEventListener,
            removeEventListener: windowEvents.removeEventListener,
            requestIdleCallback: vi.fn((cb: () => void) => {
              const id = nextIdleId++;
              idleCallbacks.set(id, cb);
              return id;
            }),
            cancelIdleCallback: vi.fn((id: number) => idleCallbacks.delete(id)),
          });
          vi.stubGlobal('document', {
            readyState: 'complete',
            visibilityState: 'visible',
            querySelectorAll: () => [],
            addEventListener: documentEvents.addEventListener,
            removeEventListener: documentEvents.removeEventListener,
          });
          vi.stubGlobal('navigator', nav);
          return {
            idleCallbacks,
            windowEvents,
            documentEvents,
            swEvents,
            regEvents,
            registration,
            nav,
            reloadSpy,
          };
        };

        // 1. Initial install (controller === null) must never show update toast.
        {
          const waitingWorker = createWaitingWorker();
          const h = setupHarness({ hasController: false, waitingWorker });
          const onWaitingUpdate = vi.fn();
          const cleanup = registerAuthenticatedServiceWorker({
            enabled: true,
            sessionId: 'sess-1',
            pathname: '/',
            waitingConfirmMs: 300,
            onWaitingUpdate,
          });
          const [, runIdle] = [...h.idleCallbacks.entries()][0]!;
          runIdle();
          await Promise.resolve();
          vi.advanceTimersByTime(1_000);
          expect(onWaitingUpdate).not.toHaveBeenCalled();
          cleanup();
        }

        // 2. Waiting worker that activates before debounce window does not trigger prompt.
        {
          const waitingWorker = createWaitingWorker();
          const h = setupHarness({ hasController: true, waitingWorker });
          const onWaitingUpdate = vi.fn();
          const onWaitingCleared = vi.fn();
          const cleanup = registerAuthenticatedServiceWorker({
            enabled: true,
            sessionId: 'sess-1',
            pathname: '/',
            waitingConfirmMs: 300,
            onWaitingUpdate,
            onWaitingCleared,
          });
          const [, runIdle] = [...h.idleCallbacks.entries()][0]!;
          runIdle();
          await Promise.resolve();
          vi.advanceTimersByTime(150);
          h.registration.waiting = null;
          h.swEvents.dispatch('controllerchange');
          vi.advanceTimersByTime(500);
          expect(onWaitingUpdate).not.toHaveBeenCalled();
          expect(onWaitingCleared).toHaveBeenCalled();
          expect(h.reloadSpy).not.toHaveBeenCalled();
          cleanup();
        }

        // 3. Persistent waiting worker triggers onWaitingUpdate once across focus/visibilitychange,
        //    wires persistent toast, posts FEED_ME_MAYBE_SKIP_WAITING when online, and reloads once.
        {
          const waitingWorker = createWaitingWorker();
          const h = setupHarness({ hasController: true, waitingWorker });
          const captured: { apply: (() => void) | null } = { apply: null };
          let updateToastId: number | null = null;
          const onWaitingUpdate = vi.fn((applyUpdate: () => void) => {
            captured.apply = applyUpdate;
            if (
              updateToastId === null ||
              !getToasts().some((t) => t.id === updateToastId)
            ) {
              updateToastId = addToast(
                'Update available',
                'info',
                0,
                { label: 'Reload', run: applyUpdate },
                { persistent: true },
              );
            }
          });
          const onWaitingCleared = vi.fn(() => {
            if (updateToastId !== null) {
              removeToast(updateToastId);
              updateToastId = null;
            }
          });
          const cleanup = registerAuthenticatedServiceWorker({
            enabled: true,
            sessionId: 'sess-1',
            pathname: '/',
            waitingConfirmMs: 300,
            onWaitingUpdate,
            onWaitingCleared,
          });
          const [, runIdle] = [...h.idleCallbacks.entries()][0]!;
          runIdle();
          await Promise.resolve();

          vi.advanceTimersByTime(299);
          expect(onWaitingUpdate).not.toHaveBeenCalled();
          vi.advanceTimersByTime(1);
          expect(onWaitingUpdate).toHaveBeenCalledTimes(1);
          expect(getToasts().map((t) => t.message)).toEqual([
            'Update available',
          ]);

          // Repeated focus and visibilitychange checks never stack duplicate update toasts.
          h.windowEvents.dispatch('focus');
          h.documentEvents.dispatch('visibilitychange');
          vi.advanceTimersByTime(6_000);
          expect(onWaitingUpdate).toHaveBeenCalledTimes(1);
          expect(getToasts().map((t) => t.message)).toEqual([
            'Update available',
          ]);

          // Going offline suppresses reload and clears the update toast.
          h.nav.onLine = false;
          h.windowEvents.dispatch('offline');
          expect(onWaitingCleared).toHaveBeenCalledTimes(1);
          expect(getToasts()).toHaveLength(0);
          captured.apply?.();
          expect(waitingWorker.postMessage).not.toHaveBeenCalledWith({
            type: 'FEED_ME_MAYBE_SKIP_WAITING',
          });
          h.swEvents.dispatch('controllerchange');
          expect(h.reloadSpy).not.toHaveBeenCalled();

          // Returning online re-confirms waiting worker; applying update posts SKIP_WAITING
          // and reloads exactly once on controllerchange.
          h.nav.onLine = true;
          h.windowEvents.dispatch('online');
          vi.advanceTimersByTime(300);
          expect(onWaitingUpdate).toHaveBeenCalledTimes(2);
          expect(getToasts().map((t) => t.message)).toEqual([
            'Update available',
          ]);

          captured.apply?.();
          expect(waitingWorker.postMessage).toHaveBeenCalledWith({
            type: 'FEED_ME_MAYBE_SKIP_WAITING',
          });
          h.swEvents.dispatch('controllerchange');
          h.swEvents.dispatch('controllerchange');
          expect(h.reloadSpy).toHaveBeenCalledTimes(1);
          expect(getToasts()).toHaveLength(0);
          cleanup();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns devalue-compatible offline __data.json envelopes from data-envelope for stream, search, feeds, and feed detail routes with activeScope userId', async () => {
      const { unflatten } = await import('devalue');
      const buildFallback = (url: URL, scope: string) =>
        buildOfflineDataEnvelope(url, { scope });

      const homeJson = buildFallback(
        new URL(
          'http://localhost/__data.json?category=Systems&sort=newest&x-sveltekit-invalidated=11',
        ),
        'user-42',
      );
      expect(homeJson).not.toBeNull();
      const homeLayout = unflatten(
        homeJson!.nodes[0]!.data as unknown[],
      ) as Record<string, unknown>;
      expect(homeLayout).toMatchObject({
        offlineFallback: true,
        userId: 'user-42',
        feeds: [],
      });
      expect('sessionId' in homeLayout).toBe(false);
      expect(unflatten(homeJson!.nodes[1]!.data as unknown[])).toEqual({
        category: 'Systems',
        sort: 'newest',
        articles: [],
        page: 1,
        totalPages: 1,
        totalArticles: 0,
        initialHasMore: false,
        snapshotAt: 0,
        offlineFallback: true,
      });

      const searchJson = buildFallback(
        new URL(
          'http://localhost/search/__data.json?q=category%3ASystems&x-sveltekit-invalidated=11',
        ),
        'user-42',
      );
      expect(unflatten(searchJson!.nodes[0]!.data as unknown[])).toMatchObject({
        userId: 'user-42',
      });
      expect(unflatten(searchJson!.nodes[1]!.data as unknown[])).toEqual({
        savedSearches: [],
        offlineFallback: true,
      });

      const feedsJson = buildFallback(
        new URL(
          'http://localhost/feeds/__data.json?x-sveltekit-invalidated=01',
        ),
        'user-42',
      );
      expect(feedsJson!.nodes[0]).toBeNull();
      expect(feedsJson!.nodes[1]!.uses).toEqual({ url: 1 });
      expect(unflatten(feedsJson!.nodes[1]!.data as unknown[])).toEqual({
        feeds: [],
        userId: 'user-42',
        initialSubscribeUrl: '',
        offlineFallback: true,
      });

      const feedsSubscribeJson = buildFallback(
        new URL(
          'http://localhost/feeds/__data.json?subscribe=https%3A%2F%2Fexample.com%2Ffeed.xml&x-sveltekit-invalidated=01',
        ),
        'user-42',
      );
      expect(feedsSubscribeJson!.nodes[1]!.uses).toEqual({ url: 1 });
      expect(
        unflatten(feedsSubscribeJson!.nodes[1]!.data as unknown[]),
      ).toEqual({
        feeds: [],
        userId: 'user-42',
        initialSubscribeUrl: 'https://example.com/feed.xml',
        offlineFallback: true,
      });

      const feedsShareUrlJson = buildFallback(
        new URL(
          'http://localhost/feeds/__data.json?share_url=https%3A%2F%2Fblog.example.org%2Frss&share_title=Blog&x-sveltekit-invalidated=01',
        ),
        'user-42',
      );
      expect(feedsShareUrlJson!.nodes[1]!.uses).toEqual({ url: 1 });
      expect(unflatten(feedsShareUrlJson!.nodes[1]!.data as unknown[])).toEqual(
        {
          feeds: [],
          userId: 'user-42',
          initialSubscribeUrl: 'https://blog.example.org/rss',
          offlineFallback: true,
        },
      );

      const detailJson = buildFallback(
        new URL(
          'http://localhost/feeds/feed%20alpha/__data.json?unread=1&sort=oldest',
        ),
        'user-42',
      );
      expect(unflatten(detailJson!.nodes[1]!.data as unknown[])).toEqual({
        feed: {
          id: 'feed alpha',
          error_count: 0,
          enabled: true,
          saved_count: 0,
          default_sort: null,
        },
        articles: [],
        page: 1,
        totalPages: 1,
        hiddenContentLimit: null,
        showHiddenContent: false,
        unreadOnly: true,
        sort: 'oldest',
        snapshotAt: 0,
        feedId: 'feed alpha',
        proxyAvailable: false,
        offlineFallback: true,
      });

      const digestJson = buildFallback(
        new URL(
          'http://localhost/digest/__data.json?category=Tech&x-sveltekit-invalidated=01',
        ),
        'user-42',
      );
      expect(digestJson!.nodes[0]).toBeNull();
      expect(unflatten(digestJson!.nodes[1]!.data as unknown[])).toEqual({
        windowDays: 7,
        category: 'Tech',
        feedId: null,
        offlineFallback: true,
      });
    });

    it('applies saved global sort and unread defaults in static/offline.js when stream URL parameters are omitted and honors explicit overrides', async () => {
      const offlineHtml = readFileSync(
        resolve(root, 'static/offline.html'),
        'utf8',
      );
      const offlineScript = readFileSync(
        resolve(root, 'static/offline.js'),
        'utf8',
      );
      const runOfflineView = async (
        pathname: string,
        search: string,
        metaEntries: Array<{ key: string; value: string }>,
        articleOverrides: Record<string, unknown> = {},
      ) => {
        const {
          document,
          Element,
          HTMLElement,
          HTMLAnchorElement,
          HTMLInputElement,
          Node,
          DOMParser,
        } = parseHTML(offlineHtml);
        const results = document.getElementById('results')!;
        const articles = [
          {
            key: 'admin\u0000older-ranked',
            id: 'older-ranked',
            scope: 'admin',
            cacheVersion: 'v1',
            title: 'Older High Ranked Story',
            url: 'https://example.com/older',
            feed_id: 'feed-1',
            feed_title: 'Alpha',
            feed_enabled: true,
            published_at: 1000,
            fetched_at: 1000,
            updatedAt: 1000,
            offline_rank_score: 99,
            read: false,
            hidden: false,
            ...articleOverrides,
          },
          {
            key: 'admin\u0000newer-unread',
            id: 'newer-unread',
            scope: 'admin',
            cacheVersion: 'v1',
            title: 'Newer Chronological Story',
            url: 'https://example.com/newer',
            feed_id: 'feed-1',
            feed_title: 'Alpha',
            feed_enabled: true,
            published_at: 5000,
            fetched_at: 5000,
            updatedAt: 5000,
            offline_rank_score: 10,
            read: false,
            hidden: false,
          },
          {
            key: 'admin\u0000read-newest',
            id: 'read-newest',
            scope: 'admin',
            cacheVersion: 'v1',
            title: 'Read Latest Story',
            url: 'https://example.com/read',
            feed_id: 'feed-1',
            feed_title: 'Alpha',
            feed_enabled: true,
            published_at: 9000,
            fetched_at: 9000,
            updatedAt: 9000,
            offline_rank_score: 50,
            read: true,
            hidden: false,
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
                        result:
                          name === 'meta'
                            ? metaEntries
                            : name === 'articles'
                              ? articles
                              : [],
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

        const fakeLocation = {
          pathname,
          search,
          origin: 'http://localhost:4173',
          reload: () => undefined,
        };
        const SafeURL = class extends URL {
          constructor(input: string | URL, base?: string | URL) {
            super(input, base ?? 'http://localhost:4173');
          }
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
          { location: fakeLocation, addEventListener: () => undefined },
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
        await new Promise((r) => setTimeout(r, 20));
        return Array.from(
          results.querySelectorAll('a[href^="/articles/"]'),
        ).map((link) => link.textContent?.trim());
      };

      const savedMeta = [
        { key: 'active-scope', value: 'admin' },
        { key: 'default-article-sort:admin', value: 'newest' },
        { key: 'default-feed-filter:admin', value: 'unread' },
      ];

      expect(await runOfflineView('/feeds/feed-1', '', savedMeta)).toEqual([
        'Newer Chronological Story',
        'Older High Ranked Story',
      ]);
      // Per-feed default_sort from layout-feed-summary overrides global default sort on /feeds/<id>,
      // while global / stream stays on global default and explicit ?sort= overrides per-feed default.
      const perFeedMeta = [
        ...savedMeta,
        {
          key: 'layout-feed-summary:admin',
          value: JSON.stringify({
            totalFeeds: 1,
            pausedFeeds: 0,
            feedCategories: [],
            feeds: [
              {
                id: 'feed-1',
                title: 'Alpha',
                icon_url: null,
                category: null,
                unread_count: 2,
                default_sort: 'oldest',
              },
            ],
          }),
        },
      ];
      expect(await runOfflineView('/feeds/feed-1', '', perFeedMeta)).toEqual([
        'Older High Ranked Story',
        'Newer Chronological Story',
      ]);
      expect(
        await runOfflineView('/feeds/feed-1', '?sort=newest', perFeedMeta),
      ).toEqual(['Newer Chronological Story', 'Older High Ranked Story']);
      expect(await runOfflineView('/', '', perFeedMeta)).toEqual([
        'Read Latest Story',
        'Newer Chronological Story',
        'Older High Ranked Story',
      ]);
      // When layout-feed-summary is absent, /feeds/<id> recovers feed_default_sort from cached articles.
      expect(
        await runOfflineView('/feeds/feed-1', '', savedMeta, {
          feed_default_sort: 'oldest',
        }),
      ).toEqual(['Older High Ranked Story', 'Newer Chronological Story']);
      expect(
        await runOfflineView(
          '/feeds/feed-1',
          '?unread=0&sort=ranked',
          savedMeta,
        ),
      ).toEqual([
        'Older High Ranked Story',
        'Newer Chronological Story',
        'Read Latest Story',
      ]);
    });

    it('blocks service worker registration on /login, /onboarding, and unconfigured sessions', () => {
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/', true)).toBe(
        true,
      );
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/saved')).toBe(true);
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/', false)).toBe(
        false,
      );
      expect(
        isServiceWorkerRegistrationAllowed('sess-1', '/onboarding', true),
      ).toBe(false);
      expect(
        isServiceWorkerRegistrationAllowed('sess-1', '/onboarding/step-2'),
      ).toBe(false);
      expect(isServiceWorkerRegistrationAllowed('sess-1', '/login', true)).toBe(
        false,
      );
      expect(isServiceWorkerRegistrationAllowed('offline', '/', true)).toBe(
        false,
      );
    });

    it('invokes onWaitingCleared on cleanup, returns boolean status from applyUpdate, and scopes dismissal per waiting worker', async () => {
      vi.useFakeTimers();
      try {
        const { addToast, getToasts, removeToast } =
          await import('#lib/stores/toast.svelte.ts');
        while (getToasts().length > 0) {
          removeToast(getToasts()[0].id);
        }

        const createEventTarget = () => {
          const listeners = new Map<string, Set<(event?: any) => void>>();
          return {
            addEventListener: vi.fn(
              (type: string, cb: (event?: any) => void) => {
                let set = listeners.get(type);
                if (!set) {
                  set = new Set();
                  listeners.set(type, set);
                }
                set.add(cb);
              },
            ),
            removeEventListener: vi.fn(
              (type: string, cb: (event?: any) => void) => {
                listeners.get(type)?.delete(cb);
              },
            ),
            dispatch: (type: string, event?: any) => {
              for (const cb of [...(listeners.get(type) ?? [])]) {
                cb(event);
              }
            },
          };
        };

        const createWaitingWorker = (label: string) => {
          const events = createEventTarget();
          return {
            scriptURL: `https://reader.example/service-worker.js?v=${label}`,
            state: 'installed' as ServiceWorkerState,
            postMessage: vi.fn(),
            addEventListener: events.addEventListener,
            removeEventListener: events.removeEventListener,
            dispatch: events.dispatch,
          };
        };

        const setupHarness = (
          initialWaiting: ReturnType<typeof createWaitingWorker> | null,
        ) => {
          const idleCallbacks = new Map<number, () => void>();
          let nextIdleId = 1;
          const windowEvents = createEventTarget();
          const documentEvents = createEventTarget();
          const swEvents = createEventTarget();
          const regEvents = createEventTarget();
          const reloadSpy = vi.fn();
          const registration: {
            waiting: ReturnType<typeof createWaitingWorker> | null;
            installing: ReturnType<typeof createWaitingWorker> | null;
            update: ReturnType<typeof vi.fn>;
            addEventListener: ReturnType<typeof vi.fn>;
            removeEventListener: ReturnType<typeof vi.fn>;
          } = {
            waiting: initialWaiting,
            installing: null,
            update: vi.fn(async () => undefined),
            addEventListener: regEvents.addEventListener,
            removeEventListener: regEvents.removeEventListener,
          };
          const registerSpy = vi.fn(async () => registration);
          const nav = {
            onLine: true,
            serviceWorker: {
              controller: {} as ServiceWorker,
              register: registerSpy,
              addEventListener: swEvents.addEventListener,
              removeEventListener: swEvents.removeEventListener,
            },
          };
          vi.stubGlobal('window', {
            location: { origin: 'https://reader.example', reload: reloadSpy },
            addEventListener: windowEvents.addEventListener,
            removeEventListener: windowEvents.removeEventListener,
            requestIdleCallback: vi.fn((cb: () => void) => {
              const id = nextIdleId++;
              idleCallbacks.set(id, cb);
              return id;
            }),
            cancelIdleCallback: vi.fn((id: number) => idleCallbacks.delete(id)),
          });
          vi.stubGlobal('document', {
            readyState: 'complete',
            visibilityState: 'visible',
            querySelectorAll: () => [],
            addEventListener: documentEvents.addEventListener,
            removeEventListener: documentEvents.removeEventListener,
          });
          vi.stubGlobal('navigator', nav);
          return {
            idleCallbacks,
            windowEvents,
            documentEvents,
            swEvents,
            regEvents,
            registration,
            registerSpy,
            nav,
            reloadSpy,
          };
        };

        // 1. Cleanup calls onWaitingCleared('dispose'), removes stale toast, and disposed applyUpdate returns false.
        {
          const worker1 = createWaitingWorker('build-1');
          const h = setupHarness(worker1);
          let updateToastId: number | null = null;
          let pendingApply: (() => boolean) | null = null;
          const onWaitingCleared = vi.fn(() => {
            pendingApply = null;
            if (updateToastId !== null) {
              removeToast(updateToastId);
              updateToastId = null;
            }
          });
          const cleanup = registerAuthenticatedServiceWorker({
            enabled: true,
            sessionId: 'sess-1',
            pathname: '/',
            waitingConfirmMs: 300,
            onWaitingUpdate: (applyUpdate) => {
              pendingApply = applyUpdate;
              updateToastId = addToast(
                'Update available',
                'info',
                0,
                { label: 'Reload', run: () => void pendingApply?.() },
                { persistent: true },
              );
            },
            onWaitingCleared,
          });
          const [, runIdle] = [...h.idleCallbacks.entries()][0]!;
          runIdle();
          await Promise.resolve();
          vi.advanceTimersByTime(300);

          expect(getToasts().map((t) => t.message)).toEqual([
            'Update available',
          ]);
          expect(pendingApply).not.toBeNull();
          const capturedApply = pendingApply!;

          // Offline or throwing postMessage returns false.
          h.nav.onLine = false;
          expect(capturedApply()).toBe(false);
          h.nav.onLine = true;
          worker1.postMessage.mockImplementationOnce(() => {
            throw new Error('transient');
          });
          expect(capturedApply()).toBe(false);
          worker1.postMessage.mockClear();

          // Genuine teardown clears waiting toast and marks applyUpdate disposed.
          cleanup();
          expect(onWaitingCleared).toHaveBeenCalledTimes(1);
          expect(onWaitingCleared).toHaveBeenCalledWith('dispose');
          expect(getToasts()).toHaveLength(0);
          expect(pendingApply).toBeNull();
          expect(capturedApply()).toBe(false);
          expect(worker1.postMessage).not.toHaveBeenCalledWith({
            type: 'FEED_ME_MAYBE_SKIP_WAITING',
          });

          // Repeated cleanup is idempotent.
          cleanup();
          expect(onWaitingCleared).toHaveBeenCalledTimes(1);
        }

        // 2. Dismissing a waiting worker suppresses re-prompts for that worker across
        //    focus, visibilitychange, and offline -> online, but a newer waiting worker
        //    resets dismissal and displays a fresh persistent toast.
        {
          const worker1 = createWaitingWorker('build-1');
          const worker2 = createWaitingWorker('build-2');
          const h = setupHarness(worker1);
          const state: {
            updateToastId: number | null;
            activeWaitingWorker: ServiceWorker | null;
            dismissedUpdateWorker: ServiceWorker | null;
            pendingApply: (() => boolean) | null;
          } = {
            updateToastId: null,
            activeWaitingWorker: null,
            dismissedUpdateWorker: null,
            pendingApply: null,
          };

          const showOrSkip = (
            applyUpdate: () => boolean,
            waitingWorker: ServiceWorker,
          ) => {
            if (
              state.dismissedUpdateWorker &&
              state.dismissedUpdateWorker !== waitingWorker
            ) {
              state.dismissedUpdateWorker = null;
            }
            state.activeWaitingWorker = waitingWorker;
            state.pendingApply = applyUpdate;
            if (
              state.dismissedUpdateWorker === waitingWorker ||
              !h.nav.onLine
            ) {
              return;
            }
            if (
              state.updateToastId !== null &&
              getToasts().some((t) => t.id === state.updateToastId)
            ) {
              return;
            }
            state.updateToastId = addToast(
              'Update available',
              'info',
              0,
              { label: 'Reload', run: () => void state.pendingApply?.() },
              { persistent: true },
            );
          };

          const onWaitingUpdate = vi.fn(showOrSkip);
          const onWaitingCleared = vi.fn((reason?: string) => {
            state.pendingApply = null;
            state.activeWaitingWorker = null;
            if (reason === 'controllerchange') {
              state.dismissedUpdateWorker = null;
            }
            if (state.updateToastId !== null) {
              removeToast(state.updateToastId);
              state.updateToastId = null;
            }
          });

          const cleanup = registerAuthenticatedServiceWorker({
            enabled: true,
            sessionId: 'sess-1',
            pathname: '/',
            waitingConfirmMs: 300,
            onWaitingUpdate,
            onWaitingCleared,
          });
          const [, runIdle] = [...h.idleCallbacks.entries()][0]!;
          runIdle();
          await Promise.resolve();
          vi.advanceTimersByTime(300);

          expect(onWaitingUpdate).toHaveBeenCalledTimes(1);
          expect(onWaitingUpdate).toHaveBeenLastCalledWith(
            expect.any(Function),
            worker1,
          );
          expect(getToasts().map((t) => t.message)).toEqual([
            'Update available',
          ]);

          // User dismisses toast for worker1.
          state.dismissedUpdateWorker = state.activeWaitingWorker;
          removeToast(state.updateToastId!);
          state.updateToastId = null;
          expect(getToasts()).toHaveLength(0);

          // Same worker does not re-prompt on focus, visibilitychange, or offline -> online.
          h.windowEvents.dispatch('focus');
          h.documentEvents.dispatch('visibilitychange');
          vi.advanceTimersByTime(500);
          expect(getToasts()).toHaveLength(0);

          h.nav.onLine = false;
          h.windowEvents.dispatch('offline');
          h.nav.onLine = true;
          h.windowEvents.dispatch('online');
          vi.advanceTimersByTime(300);
          expect(getToasts()).toHaveLength(0);
          expect(state.dismissedUpdateWorker).toBe(worker1);

          // Newer waiting worker (worker2) replaces worker1 and shows a fresh toast.
          worker1.state = 'redundant';
          worker1.dispatch('statechange');
          h.registration.installing = worker2;
          h.registration.waiting = worker2;
          h.regEvents.dispatch('updatefound');
          vi.advanceTimersByTime(300);

          expect(onWaitingUpdate).toHaveBeenLastCalledWith(
            expect.any(Function),
            worker2,
          );
          expect(state.dismissedUpdateWorker).toBeNull();
          expect(getToasts().map((t) => t.message)).toEqual([
            'Update available',
          ]);

          // Applying update posts SKIP_WAITING to worker2, returns true, and reloads once.
          expect(state.pendingApply?.()).toBe(true);
          expect(worker2.postMessage).toHaveBeenCalledWith({
            type: 'FEED_ME_MAYBE_SKIP_WAITING',
          });
          h.swEvents.dispatch('controllerchange');
          expect(onWaitingCleared).toHaveBeenCalledWith('controllerchange');
          expect(state.dismissedUpdateWorker).toBeNull();
          expect(h.reloadSpy).toHaveBeenCalledTimes(1);
          expect(getToasts()).toHaveLength(0);

          cleanup();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves live SW registration across allowed route navigation and clears toasts on /login, /onboarding, and sign-out', async () => {
      vi.useFakeTimers();
      try {
        const layoutSvelte = readFileSync(
          resolve(root, 'src/routes/+layout.svelte'),
          'utf8',
        );
        expect(layoutSvelte).toContain(
          'const serviceWorkerRegistrationAllowed = $derived(',
        );
        expect(layoutSvelte).toContain('isServiceWorkerRegistrationAllowed(');
        expect(layoutSvelte).toContain(
          'pathname: untrack(() => page.url.pathname)',
        );
        expect(layoutSvelte).not.toContain('updateToastDismissed');
        expect(layoutSvelte).toContain('dismissedUpdateWorker');
        expect(layoutSvelte).toContain(
          'const applied = pendingUpdateApply?.() ?? false;',
        );

        const { addToast, getToasts, removeToast } =
          await import('#lib/stores/toast.svelte.ts');
        while (getToasts().length > 0) {
          removeToast(getToasts()[0].id);
        }

        const createEventTarget = () => {
          const listeners = new Map<string, Set<(event?: any) => void>>();
          return {
            addEventListener: vi.fn(
              (type: string, cb: (event?: any) => void) => {
                let set = listeners.get(type);
                if (!set) {
                  set = new Set();
                  listeners.set(type, set);
                }
                set.add(cb);
              },
            ),
            removeEventListener: vi.fn(
              (type: string, cb: (event?: any) => void) => {
                listeners.get(type)?.delete(cb);
              },
            ),
            dispatch: (type: string, event?: any) => {
              for (const cb of [...(listeners.get(type) ?? [])]) {
                cb(event);
              }
            },
          };
        };

        const worker = {
          state: 'installed' as ServiceWorkerState,
          postMessage: vi.fn(),
          ...createEventTarget(),
        };
        const idleCallbacks = new Map<number, () => void>();
        let nextIdleId = 1;
        const swEvents = createEventTarget();
        const reloadSpy = vi.fn();
        const registration = {
          waiting: worker,
          installing: null,
          update: vi.fn(async () => undefined),
          ...createEventTarget(),
        };
        const registerSpy = vi.fn(async () => registration);

        vi.stubGlobal('window', {
          location: { origin: 'https://reader.example', reload: reloadSpy },
          ...createEventTarget(),
          requestIdleCallback: vi.fn((cb: () => void) => {
            const id = nextIdleId++;
            idleCallbacks.set(id, cb);
            return id;
          }),
          cancelIdleCallback: vi.fn((id: number) => idleCallbacks.delete(id)),
        });
        vi.stubGlobal('document', {
          readyState: 'complete',
          visibilityState: 'visible',
          querySelectorAll: () => [],
          ...createEventTarget(),
        });
        vi.stubGlobal('navigator', {
          onLine: true,
          serviceWorker: {
            controller: {} as ServiceWorker,
            register: registerSpy,
            addEventListener: swEvents.addEventListener,
            removeEventListener: swEvents.removeEventListener,
          },
        });

        // Mirror +layout.svelte's derived eligibility + effect lifecycle across route transitions.
        const state: {
          updateToastId: number | null;
          activeWaitingWorker: ServiceWorker | null;
          dismissedUpdateWorker: ServiceWorker | null;
          pendingUpdateApply: (() => boolean) | null;
        } = {
          updateToastId: null,
          activeWaitingWorker: null,
          dismissedUpdateWorker: null,
          pendingUpdateApply: null,
        };
        let lastAllowed: boolean | null = null;
        let lastSessionId: string | undefined;
        let effectCleanup: (() => void) | undefined;

        const syncLayoutSwEffect = (
          sessionId: string | undefined,
          pathname: string,
          setupComplete = true,
        ) => {
          const allowed = isServiceWorkerRegistrationAllowed(
            sessionId,
            pathname,
            setupComplete,
          );
          if (allowed === lastAllowed && sessionId === lastSessionId) {
            return;
          }
          effectCleanup?.();
          effectCleanup = undefined;
          lastAllowed = allowed;
          lastSessionId = sessionId;

          if (!allowed) {
            state.pendingUpdateApply = null;
            state.activeWaitingWorker = null;
            if (!sessionId || sessionId === 'offline') {
              state.dismissedUpdateWorker = null;
            }
            if (state.updateToastId !== null) {
              removeToast(state.updateToastId);
              state.updateToastId = null;
            }
            return;
          }

          effectCleanup = registerAuthenticatedServiceWorker({
            enabled: true,
            sessionId,
            pathname,
            setupComplete,
            waitingConfirmMs: 300,
            onWaitingUpdate: (applyUpdate, waitingWorker) => {
              if (
                state.dismissedUpdateWorker &&
                state.dismissedUpdateWorker !== waitingWorker
              ) {
                state.dismissedUpdateWorker = null;
              }
              state.activeWaitingWorker = waitingWorker;
              state.pendingUpdateApply = applyUpdate;
              if (state.dismissedUpdateWorker === waitingWorker) return;
              state.updateToastId = addToast(
                'Update available',
                'info',
                0,
                {
                  label: 'Reload',
                  run: () => void state.pendingUpdateApply?.(),
                },
                { persistent: true },
              );
            },
            onWaitingCleared: (reason) => {
              state.pendingUpdateApply = null;
              state.activeWaitingWorker = null;
              if (reason === 'controllerchange') {
                state.dismissedUpdateWorker = null;
              }
              if (state.updateToastId !== null) {
                removeToast(state.updateToastId);
                state.updateToastId = null;
              }
            },
          });
        };

        // Navigating across /, /saved, and /inbox does not dispose or re-register.
        syncLayoutSwEffect('sess-1', '/');
        [...idleCallbacks.values()].pop()!();
        await Promise.resolve();
        vi.advanceTimersByTime(300);
        expect(registerSpy).toHaveBeenCalledTimes(1);
        expect(getToasts().map((t) => t.message)).toEqual(['Update available']);

        syncLayoutSwEffect('sess-1', '/saved');
        syncLayoutSwEffect('sess-1', '/inbox');
        expect(registerSpy).toHaveBeenCalledTimes(1);
        expect(getToasts().map((t) => t.message)).toEqual(['Update available']);
        expect(state.pendingUpdateApply?.()).toBe(true);
        expect(worker.postMessage).toHaveBeenCalledWith({
          type: 'FEED_ME_MAYBE_SKIP_WAITING',
        });
        swEvents.dispatch('controllerchange');
        expect(reloadSpy).toHaveBeenCalledTimes(1);

        // Navigating to /login clears the active update toast and pendingUpdateApply.
        syncLayoutSwEffect('sess-1', '/login');
        syncLayoutSwEffect('sess-1', '/');
        [...idleCallbacks.values()].pop()!();
        await Promise.resolve();
        vi.advanceTimersByTime(300);
        expect(getToasts().map((t) => t.message)).toEqual(['Update available']);
        syncLayoutSwEffect('sess-1', '/login');
        expect(getToasts()).toHaveLength(0);
        expect(state.pendingUpdateApply).toBeNull();

        // Navigating to /onboarding clears the active update toast and pendingUpdateApply.
        syncLayoutSwEffect('sess-1', '/');
        [...idleCallbacks.values()].pop()!();
        await Promise.resolve();
        vi.advanceTimersByTime(300);
        expect(getToasts().map((t) => t.message)).toEqual(['Update available']);
        syncLayoutSwEffect('sess-1', '/onboarding');
        expect(getToasts()).toHaveLength(0);
        expect(state.pendingUpdateApply).toBeNull();

        // Signing out clears the toast, pendingUpdateApply, and dismissed worker reference.
        syncLayoutSwEffect('sess-1', '/');
        [...idleCallbacks.values()].pop()!();
        await Promise.resolve();
        vi.advanceTimersByTime(300);
        state.dismissedUpdateWorker = state.activeWaitingWorker;
        syncLayoutSwEffect(undefined, '/login');
        expect(getToasts()).toHaveLength(0);
        expect(state.pendingUpdateApply).toBeNull();
        expect(state.dismissedUpdateWorker).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
