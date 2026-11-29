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
});
