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

  it('guards worker replay while offline and wires automatic reconnect sync in offline.js', () => {
    const serviceWorker = readFileSync(resolve(root, 'src/sw.ts'), 'utf8');
    const offlinePage = readFileSync(
      resolve(root, 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(root, 'static/offline.js'),
      'utf8',
    );

    expect(serviceWorker).toContain('self.navigator.onLine === false');
    expect(offlinePage).toContain('<script src="/offline.js"></script>');
    expect(offlineScript).toContain('feed-me-maybe-outbox-v1');
    expect(offlineScript).toContain('FEED_ME_MAYBE_REPLAY_OUTBOX');
    expect(offlineScript).toContain('FEED_ME_MAYBE_OUTBOX_RESULT');
  });

  it('queues an action in offline.html while disconnected and replays outbox automatically on online', async () => {
    const offlineHtml = readFileSync(
      resolve(root, 'static/offline.html'),
      'utf8',
    );
    const scriptContent = readFileSync(
      resolve(root, 'static/offline.js'),
      'utf8',
    );
    const { window, document } = parseHTML(offlineHtml);
    for (const link of document.querySelectorAll('a[href]')) {
      const raw = link.getAttribute('href') || '/';
      link.setAttribute('href', new URL(raw, 'http://localhost').toString());
    }
    expect(document.querySelector('script')?.getAttribute('src')).toBe(
      '/offline.js',
    );
    expect(scriptContent.length).toBeGreaterThan(0);

    // Lightweight IndexedDB v1 shim for offline.html
    const stores = new Map<string, Map<string, Record<string, unknown>>>([
      [
        'meta',
        new Map([['active-scope', { key: 'active-scope', value: 'user-1' }]]),
      ],
      [
        'articles',
        new Map([
          [
            'user-1\u0000story-1',
            {
              key: 'user-1\u0000story-1',
              id: 'story-1',
              scope: 'user-1',
              cacheVersion: 'v1',
              title: 'Cached Offline Story',
              url: 'https://example.com/story-1',
              summary: 'Summary text',
              read: false,
              saved: false,
              hidden: false,
              thumbs_down: false,
            },
          ],
        ]),
      ],
      ['digests', new Map()],
      ['outbox', new Map()],
    ]);
    const keyPaths = new Map<string, string>([
      ['meta', 'key'],
      ['articles', 'key'],
      ['digests', 'key'],
      ['outbox', 'id'],
    ]);

    const fakeDatabase = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      createObjectStore: (name: string, options: { keyPath: string }) => {
        if (!stores.has(name)) stores.set(name, new Map());
        keyPaths.set(name, options.keyPath);
        return { createIndex: vi.fn() };
      },
      transaction: (_names: string | string[], _mode?: string) => {
        let pendingOps = 0;
        let finished = false;
        const tx: {
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          error: null;
          objectStore: (name: string) => Record<string, unknown>;
        } = {
          oncomplete: null,
          onerror: null,
          error: null,
          objectStore: (name: string) => {
            const store = stores.get(name)!;
            const keyPath = keyPaths.get(name)!;
            const makeReq = <T>(compute: () => T) => {
              pendingOps += 1;
              const req: {
                result: T | undefined;
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = {
                result: undefined,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                req.result = compute();
                req.onsuccess?.();
                pendingOps -= 1;
                if (pendingOps === 0 && !finished) {
                  finished = true;
                  queueMicrotask(() => tx.oncomplete?.());
                }
              });
              return req;
            };
            return {
              get: (key: string) =>
                makeReq(() => {
                  const found = store.get(key);
                  return found ? structuredClone(found) : undefined;
                }),
              getAll: () =>
                makeReq(() =>
                  [...store.values()].map((item) => structuredClone(item)),
                ),
              put: (record: Record<string, unknown>) =>
                makeReq(() => {
                  const key = String(record[keyPath]);
                  store.set(key, structuredClone(record));
                  return key;
                }),
              delete: (key: string) =>
                makeReq(() => {
                  store.delete(key);
                }),
            };
          },
        };
        queueMicrotask(() => {
          if (pendingOps === 0 && !finished) {
            finished = true;
            tx.oncomplete?.();
          }
        });
        return tx;
      },
    };

    const fakeIndexedDB = {
      open: () => {
        const req: {
          result: typeof fakeDatabase;
          onupgradeneeded: (() => void) | null;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
        } = {
          result: fakeDatabase,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };

    let isOnline = false;
    const swMessageListeners = new Set<(event: { data: unknown }) => void>();
    const syncRegisterSpy = vi.fn(async () => undefined);
    const workerPostMessageSpy = vi.fn(
      (msg: { type?: string; scope?: string }) => {
        if (msg.type === 'FEED_ME_MAYBE_REPLAY_OUTBOX' && isOnline) {
          // Simulate sw.ts replayForClients draining outbox and posting result back
          const outboxStore = stores.get('outbox')!;
          const syncedCount = outboxStore.size;
          outboxStore.clear();
          queueMicrotask(() => {
            for (const listener of swMessageListeners) {
              listener({
                data: {
                  type: 'FEED_ME_MAYBE_OUTBOX_RESULT',
                  scope: msg.scope,
                  result: {
                    state: 'idle',
                    synced: syncedCount,
                    retried: 0,
                    blocked: 0,
                    conflicts: 0,
                    remaining: 0,
                    nextAttemptAt: null,
                  },
                },
              });
            }
          });
        }
      },
    );

    const windowListeners = new Map<string, Set<() => void>>();
    const fakeNavigator = {
      get onLine() {
        return isOnline;
      },
      serviceWorker: {
        controller: { postMessage: workerPostMessageSpy },
        getRegistration: async () => ({
          sync: { register: syncRegisterSpy },
          active: { postMessage: workerPostMessageSpy },
        }),
        addEventListener: (
          event: string,
          cb: (event: { data: unknown }) => void,
        ) => {
          if (event === 'message') swMessageListeners.add(cb);
        },
      },
    };

    const sandboxLocation = new URL('http://localhost/');
    const sandboxWindow = {
      location: sandboxLocation,
      navigator: fakeNavigator,
      indexedDB: fakeIndexedDB,
      addEventListener: (event: string, cb: () => void) => {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set());
        windowListeners.get(event)!.add(cb);
      },
    };

    vm.runInNewContext(scriptContent, {
      window: sandboxWindow,
      document,
      navigator: fakeNavigator,
      location: sandboxWindow.location,
      indexedDB: fakeIndexedDB,
      URL,
      URLSearchParams,
      DOMParser: window.DOMParser,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      HTMLAnchorElement: window.HTMLAnchorElement,
      HTMLInputElement: window.HTMLInputElement,
      Node: window.Node,
      AbortSignal,
      fetch: vi.fn(),
      setTimeout,
      clearTimeout,
      Date,
      Math,
    });

    await vi.waitFor(() => {
      expect(document.querySelectorAll('button').length).toBeGreaterThan(1);
    });

    const buttons = [...document.querySelectorAll('button')];
    const saveButton = buttons.find((btn) => btn.textContent === 'Save');
    expect(saveButton).toBeDefined();
    saveButton!.click();

    await vi.waitFor(() => {
      expect(stores.get('outbox')!.size).toBe(1);
    });
    expect(document.getElementById('status')?.textContent).toBe(
      'Action queued for sync when online.',
    );
    expect(syncRegisterSpy).toHaveBeenCalledWith('feed-me-maybe-outbox-v1');
    expect(workerPostMessageSpy).not.toHaveBeenCalled();

    // Restore connectivity
    isOnline = true;
    for (const listener of windowListeners.get('online') ?? []) {
      listener();
    }

    await vi.waitFor(() => {
      expect(stores.get('outbox')!.size).toBe(0);
      expect(document.getElementById('status')?.textContent).toContain(
        '1 offline action synced.',
      );
    });
    expect(workerPostMessageSpy).toHaveBeenCalledWith({
      type: 'FEED_ME_MAYBE_REPLAY_OUTBOX',
      scope: 'user-1',
    });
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
      cookie?: string;
      withServiceWorker?: boolean;
      articles?: Array<Record<string, unknown>>;
      fetchImpl?: typeof fetch;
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
      const fakeNavigator: Record<string, unknown> = {
        onLine: options.onLine ?? false,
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
          const headers =
            init?.headers && typeof init.headers === 'object'
              ? (init.headers as Record<string, string>)
              : {};
          const body = JSON.parse(String(init?.body || '{}')) as {
            articleId: string;
            type: string;
          };
          const csrfHeader = headers['x-csrf-token'] ?? null;
          seenCalls.push({
            articleId: body.articleId,
            type: body.type,
            csrfHeader,
            idempotencyKey: headers['X-Offline-Idempotency-Key'] ?? null,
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
        'Some offline actions need attention. Reload online to review.',
      );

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
          const headers =
            init?.headers && typeof init.headers === 'object'
              ? (init.headers as Record<string, string>)
              : {};
          const body = JSON.parse(String(init?.body || '{}')) as {
            articleId: string;
            type: string;
          };
          const csrfHeader = headers['x-csrf-token'] ?? null;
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
  });
});
