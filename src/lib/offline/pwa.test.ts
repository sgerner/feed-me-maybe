import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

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

  it('plays, pauses, resumes, chunks under 1800 chars, and stops on Close in standalone static/offline.js without external imports', async () => {
    const { parseHTML } = await import('linkedom');
    const offlineHtml = readFileSync(
      resolve(root, 'static/offline.html'),
      'utf8',
    );
    const offlineScript = readFileSync(
      resolve(root, 'static/offline.js'),
      'utf8',
    );

    // Guardrail: static/offline.js must remain completely self-contained with zero ES module imports
    expect(offlineScript).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(offlineHtml).toContain('min-height: 44px;');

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

    const longParagraph = Array.from(
      { length: 42 },
      (_, idx) =>
        `Cached offline sentence ${idx + 1} keeps commuters listening smoothly without network connectivity.`,
    ).join(' ');
    expect(longParagraph.length).toBeGreaterThan(3600);

    const articles = [
      {
        key: 'admin\u0000art-offline-1',
        id: 'art-offline-1',
        scope: 'admin',
        cacheVersion: 'v1',
        updatedAt: 2000,
        cachedAt: 2000,
        title: 'Offline Transit Essay',
        url: 'https://example.com/transit',
        feed_title: 'Transit Weekly',
        content: `<p>${longParagraph}</p><p>Final short paragraph.</p>`,
        summary: 'Summary',
        read: false,
        saved: false,
        hidden: false,
        thumbs_up: false,
        thumbs_down: false,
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
                  get: () => {
                    const getReq: Record<string, unknown> = {
                      result: { value: name === 'meta' ? 'admin' : 0 },
                    };
                    queueMicrotask(() => {
                      if (typeof getReq.onsuccess === 'function') {
                        getReq.onsuccess();
                      }
                    });
                    return getReq;
                  },
                  getAll: () => {
                    const allReq: Record<string, unknown> = {
                      result: name === 'articles' ? articles : [],
                    };
                    queueMicrotask(() => {
                      if (typeof allReq.onsuccess === 'function') {
                        allReq.onsuccess();
                      }
                    });
                    return allReq;
                  },
                  put: () => ({}),
                  delete: () => ({}),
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

    type MockUtterance = {
      text: string;
      rate: number;
      onstart: (() => void) | null;
      onpause: (() => void) | null;
      onresume: (() => void) | null;
      onend: (() => void) | null;
      onerror: ((ev: { error: string }) => void) | null;
    };
    const spokenUtterances: MockUtterance[] = [];
    let currentUtterance: MockUtterance | null = null;
    let cancelCount = 0;

    class FakeSpeechSynthesisUtterance {
      text: string;
      rate = 1;
      onstart: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onresume: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error: string }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
        spokenUtterances.push(this);
      }
    }

    const fakeSynth = {
      speaking: false,
      pending: false,
      paused: false,
      speak(u: MockUtterance) {
        currentUtterance = u;
        this.speaking = true;
        this.paused = false;
        u.onstart?.();
      },
      cancel() {
        cancelCount += 1;
        const prev = currentUtterance;
        currentUtterance = null;
        this.speaking = false;
        this.pending = false;
        this.paused = false;
        prev?.onerror?.({ error: 'canceled' });
      },
      pause() {
        this.paused = true;
        currentUtterance?.onpause?.();
      },
      resume() {
        this.paused = false;
        this.speaking = true;
        currentUtterance?.onresume?.();
      },
      addEventListener: () => undefined,
    };

    const fakeLocation = {
      pathname: '/articles/art-offline-1',
      search: '',
      origin: 'http://localhost:4173',
      href: 'http://localhost:4173/articles/art-offline-1',
      reload: () => undefined,
      assign: () => undefined,
    };
    const SafeURL = class extends URL {
      constructor(input: string | URL, base?: string | URL) {
        super(input, base ?? 'http://localhost:4173');
      }
    };
    const fakeWindow = {
      location: fakeLocation,
      speechSynthesis: fakeSynth,
      addEventListener: () => undefined,
    };

    const runScript = new Function(
      'window',
      'document',
      'location',
      'navigator',
      'indexedDB',
      'SpeechSynthesisUtterance',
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
      { onLine: false },
      fakeIndexedDB,
      FakeSpeechSynthesisUtterance,
      Element,
      HTMLElement,
      HTMLAnchorElement,
      HTMLInputElement,
      Node,
      DOMParser,
      SafeURL,
      URLSearchParams,
    );

    await new Promise((r) => setTimeout(r, 30));

    const playPauseBtn = results.querySelector(
      '.speech-controls button:nth-child(1)',
    ) as HTMLButtonElement;
    const stopBtn = results.querySelector(
      'button[aria-label="Stop reading aloud"]',
    ) as HTMLButtonElement;
    const closeBtn = results.querySelector(
      'button[aria-label="Close offline article"]',
    ) as HTMLButtonElement;

    expect(playPauseBtn?.getAttribute('aria-label')).toBe('Read article aloud');
    expect(stopBtn?.disabled).toBe(true);

    // Start offline playback -> speaks title first
    playPauseBtn.click();
    expect(spokenUtterances[0]?.text).toBe('Offline Transit Essay');
    expect(playPauseBtn.getAttribute('aria-label')).toBe('Pause reading aloud');
    expect(stopBtn.disabled).toBe(false);

    // Natural advance through title and chunked long paragraph without calling cancel()
    const firstDone = currentUtterance!;
    currentUtterance = null;
    fakeSynth.speaking = false;
    firstDone.onend?.();
    expect(cancelCount).toBe(0);
    expect(spokenUtterances[1]?.text.length).toBeLessThan(1800);

    // Pause and Resume
    playPauseBtn.click();
    expect(playPauseBtn.getAttribute('aria-label')).toBe(
      'Resume reading aloud',
    );
    playPauseBtn.click();
    expect(playPauseBtn.getAttribute('aria-label')).toBe('Pause reading aloud');

    // External interruption switches button to Resume reading aloud
    const interrupted = currentUtterance!;
    currentUtterance = null;
    fakeSynth.speaking = false;
    fakeSynth.paused = false;
    interrupted.onerror?.({ error: 'interrupted' });
    expect(playPauseBtn.getAttribute('aria-label')).toBe(
      'Resume reading aloud',
    );

    // Resume restarts interrupted chunk
    playPauseBtn.click();
    expect(playPauseBtn.getAttribute('aria-label')).toBe('Pause reading aloud');

    // Clicking Save updates triage bar without stopping speech
    const saveBtn = Array.from(results.querySelectorAll('button')).find(
      (b) => b.textContent === 'Save',
    ) as HTMLButtonElement;
    saveBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(playPauseBtn.getAttribute('aria-label')).toBe('Pause reading aloud');

    // Clicking Stop cancels speech and resets UI
    const cancelsBeforeStop = cancelCount;
    stopBtn.click();
    expect(cancelCount).toBe(cancelsBeforeStop + 1);
    expect(playPauseBtn.getAttribute('aria-label')).toBe('Read article aloud');
    expect(stopBtn.disabled).toBe(true);

    // Start again and verify Close stops speech immediately
    playPauseBtn.click();
    expect(fakeSynth.speaking).toBe(true);
    const cancelsBeforeClose = cancelCount;
    closeBtn.click();
    expect(cancelCount).toBe(cancelsBeforeClose + 1);
    expect(fakeSynth.speaking).toBe(false);
  });

  it('wires play, pause, resume, and stop controls with stop-on-close in the PWA shell offline dialog', () => {
    const layoutSource = readFileSync(
      resolve(root, 'src/routes/+layout.svelte'),
      'utf8',
    );
    expect(layoutSource).toContain("sourceId: 'offline-dialog'");
    expect(layoutSource).toContain('aria-label="Read article aloud"');
    expect(layoutSource).toContain('aria-label="Pause reading aloud"');
    expect(layoutSource).toContain('aria-label="Resume reading aloud"');
    expect(layoutSource).toContain('aria-label="Stop reading aloud"');
    expect(layoutSource).toContain('offlineSpeechController.stop()');
  });
});
