import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

const mockPage = vi.hoisted(() => ({
  url: new URL('http://localhost/search'),
  state: {} as Record<string, unknown>,
  data: {
    userId: 'admin',
    sessionId: 'test-session',
    pinnedSearches: [],
  } as Record<string, unknown>,
}));

const navMocks = vi.hoisted(() => ({
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  invalidate: vi.fn(),
  refreshAll: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: mockPage,
}));

vi.mock('$app/navigation', () => navMocks);

import MemoryPage from './settings/memory/+page.svelte';
import RecoveryPage from './recovery/+page.svelte';
import SearchPage from './search/+page.svelte';

function renderDom(component: any, props: Record<string, unknown> = {}) {
  const { body } = render(component, { props });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  return document;
}

describe('Search and Recovery initial disclosure and ARIA contracts', () => {
  beforeEach(() => {
    mockPage.url = new URL('http://localhost/search');
    mockPage.data = {
      userId: 'admin',
      sessionId: 'test-session',
      pinnedSearches: [
        {
          id: 'ss-a11y',
          name: 'Accessibility',
          query: 'accessibility',
          sort: 'relevance',
          pinned: true,
          unreadCount: 1,
          totalCount: 4,
        },
      ],
    };
  });

  it('wires #save-search-form hidden by default alongside #saved-search-edit-{id} triggers on /search', () => {
    const doc = renderDom(SearchPage);
    const details = doc.querySelector('details[aria-label="Saved searches"]');
    expect(details).not.toBeNull();
    expect(details?.hasAttribute('open')).toBe(true);

    const saveForm = doc.getElementById('save-search-form');
    expect(saveForm).not.toBeNull();
    expect(saveForm?.hasAttribute('hidden')).toBe(true);

    const nameInput = doc.getElementById('saved-search-name');
    expect(nameInput).not.toBeNull();

    const editBtn = doc.getElementById('saved-search-edit-ss-a11y');
    expect(editBtn).not.toBeNull();
    expect(editBtn?.getAttribute('aria-label')).toBe(
      'Edit saved search Accessibility',
    );
  });

  it('renders /recovery heading with programmatic focus tabindex and search fallback input', () => {
    mockPage.url = new URL('http://localhost/recovery');
    const doc = renderDom(RecoveryPage);

    const heading = doc.querySelector('h1.section-title');
    expect(heading?.textContent?.trim()).toBe('Recovery');
    expect(heading?.getAttribute('tabindex')).toBe('-1');

    const searchInput = doc.getElementById('recovery-search');
    expect(searchInput).not.toBeNull();

    expect(
      hasExactVisibleLabelPrefix('Restore Hidden Article', 'Restore'),
    ).toBe(true);
    expect(
      hasExactVisibleLabelPrefix('Restoring… Hidden Article', 'Restoring…'),
    ).toBe(true);
  });

  it('renders /settings/memory heading tabindex and archived restore controls with exact visible label prefixes', () => {
    mockPage.url = new URL('http://localhost/settings/memory');
    const doc = renderDom(MemoryPage, {
      data: {
        preferences: [
          {
            id: 'pref-1',
            polarity: 'positive',
            type: 'topic',
            label: 'topic:distributed_systems',
            displayLabel: 'Distributed Systems',
            displayType: 'Topic',
            strength: 0.85,
            evidence_count: 3,
          },
        ],
        archivedPreferences: [
          {
            id: 'arch-1',
            polarity: 'negative',
            type: 'author',
            label: 'author:jane_doe',
            displayLabel: 'Jane Doe',
            displayType: 'Author',
            strength: 0.7,
            evidence_count: 2,
            archive_reason: 'user_deleted',
          },
          {
            id: 'arch-2',
            polarity: 'positive',
            type: 'topic',
            label: 'topic:sqlite',
            displayLabel: 'SQLite',
            displayType: 'Topic',
            strength: 0.9,
            evidence_count: 4,
            archive_reason: 'reset_training',
          },
        ],
      },
    });

    const heading = doc.getElementById('memory-preferences-heading');
    expect(heading?.getAttribute('tabindex')).toBe('-1');

    const restoreAllBtn = doc.getElementById('restore-all-archived-prefs');
    expect(restoreAllBtn?.textContent?.trim()).toBe('Restore all (2)');

    const restoreFirst = doc.getElementById('restore-pref-arch-1');
    expect(restoreFirst).not.toBeNull();
    expect(
      hasExactVisibleLabelPrefix(
        restoreFirst?.getAttribute('aria-label') ?? '',
        restoreFirst?.textContent?.trim() ?? '',
      ),
    ).toBe(true);
  });

  it('renders grouped mixed-polarity and Balanced archive cards with net strength, opposing counts, and accessible Restore labels on /settings/memory', () => {
    mockPage.url = new URL('http://localhost/settings/memory');
    const doc = renderDom(MemoryPage, {
      data: {
        preferences: [],
        archivedPreferences: [
          {
            id: 'arch-obit',
            polarity: 'positive',
            type: 'negative_filter',
            label: 'negative_filter:obituary',
            displayLabel: 'Obituary',
            displayType: 'Content Filter (Allowed)',
            strength: 0.25,
            evidence_count: 5,
            opposing_evidence_count: 3,
            explanation: 'Boosted tributes while downvoting routine notices.',
            archive_reason: 'user_deleted',
          },
          {
            id: 'arch-crypto',
            polarity: 'neutral',
            type: 'topic',
            label: 'topic:crypto',
            displayLabel: 'Crypto',
            displayType: 'Topic',
            strength: 0,
            evidence_count: 2,
            opposing_evidence_count: 2,
            archive_reason: 'reset_training',
          },
          {
            id: 'arch-clickbait',
            polarity: 'negative',
            type: 'signal',
            label: 'signal:clickbait',
            displayLabel: 'Clickbait',
            displayType: 'Quality Signal',
            strength: 0.4,
            evidence_count: 4,
            opposing_evidence_count: 1,
            archive_reason: 'user_deleted',
          },
        ],
      },
    });

    const archivedSection = doc.querySelector(
      'section[aria-labelledby="archived-preferences-heading"]',
    );
    expect(archivedSection).not.toBeNull();
    const text = (archivedSection?.textContent ?? '').replace(/\s+/g, ' ');

    expect(text).toContain('Archived Preferences (3)');
    expect(text).toContain('Restore all (3)');
    expect(text).toContain('Preferred');
    expect(text).toContain('Content Filter (Allowed)');
    expect(text).toContain('25% net strength · 5 positive · 3 negative');
    expect(text).toContain('Balanced');
    expect(text).toContain('0% net strength · 2 positive · 2 negative');
    expect(text).toContain('Avoided');
    expect(text).toContain('40% net strength · 4 negative · 1 positive');

    for (const [id, label] of [
      ['arch-obit', 'Obituary'],
      ['arch-crypto', 'Crypto'],
      ['arch-clickbait', 'Clickbait'],
    ] as const) {
      const btn = doc.getElementById(`restore-pref-${id}`);
      expect(btn).not.toBeNull();
      expect(btn?.getAttribute('aria-label')).toBe(
        `Restore preference "${label}"`,
      );
      expect(
        hasExactVisibleLabelPrefix(
          btn?.getAttribute('aria-label') ?? '',
          btn?.textContent?.trim() ?? '',
        ),
      ).toBe(true);
    }
  });
});

interface ClientNavBundleModule {
  mount: (
    component: unknown,
    options: {
      target: Element;
      props?: Record<string, unknown>;
    },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  settled: () => Promise<void>;
  setClientPageState: (next: {
    url?: string;
    state?: Record<string, unknown>;
    data?: Record<string, unknown>;
  }) => void;
  getClientPageSnapshot: () => {
    url: URL;
    state: Record<string, unknown>;
    data: Record<string, unknown>;
  };
  MemoryPageClient: unknown;
  SearchPageClient: unknown;
}

type FocusGuardsClientMocks = {
  afterNavigate: Mock<(...args: any[]) => any>;
  beforeNavigate: Mock<(...args: any[]) => any>;
  goto: Mock<(...args: any[]) => any>;
  invalidate: Mock<(...args: any[]) => any>;
  refreshAll: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  getCachedArticles: Mock<(...args: any[]) => any>;
};

declare global {
  var __focusGuardsClientMocks: FocusGuardsClientMocks | undefined;
}

function createStorageMock(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function createClientDomHarness(initialHref: string) {
  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content" tabindex="-1"></main></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;

  Object.defineProperty(window.Node.prototype, 'firstChild', {
    configurable: true,
    get(this: { childNodes?: unknown[] } | null) {
      return this?.childNodes?.[0] ?? null;
    },
  });
  Object.defineProperty(window.Node.prototype, 'nextSibling', {
    configurable: true,
    get(this: { parentNode?: { childNodes: unknown[] } | null } | null) {
      const parent = this?.parentNode;
      if (!parent) return null;
      const siblings = parent.childNodes;
      const index = siblings.indexOf(this);
      return index >= 0 ? (siblings[index + 1] ?? null) : null;
    },
  });

  const eventTargetProto = Object.getPrototypeOf(window.Node.prototype) as {
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => void;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const listenerMap = new WeakMap<
    EventListener,
    WeakMap<object, EventListener>
  >();

  eventTargetProto.addEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    listenerOptions?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, listenerOptions);
    }
    let byTarget = listenerMap.get(listener);
    if (!byTarget) {
      byTarget = new WeakMap();
      listenerMap.set(listener, byTarget);
    }
    let wrapped = byTarget.get(this);
    if (!wrapped) {
      wrapped = (ev: Event) => listener.call(this, ev);
      byTarget.set(this, wrapped);
    }
    const capture =
      typeof listenerOptions === 'object'
        ? Boolean(listenerOptions?.capture)
        : listenerOptions;
    return origAdd.call(this, type, wrapped, capture);
  };

  eventTargetProto.removeEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    listenerOptions?: boolean | EventListenerOptions,
  ) {
    const wrapped =
      typeof listener === 'function'
        ? (listenerMap.get(listener)?.get(this) ?? listener)
        : listener;
    const capture =
      typeof listenerOptions === 'object'
        ? Boolean(listenerOptions?.capture)
        : listenerOptions;
    return origRemove.call(this, type, wrapped, capture);
  };

  const focusState: { current: Element | null } = { current: null };
  const htmlProto = window.HTMLElement.prototype as unknown as {
    focus: () => void;
    blur: () => void;
    click: () => void;
  };
  htmlProto.focus = function (this: Element) {
    if (!document.contains(this)) return;
    if ((this as HTMLButtonElement).disabled || this.hasAttribute('disabled')) {
      return;
    }
    focusState.current = this;
  };
  htmlProto.blur = function (this: Element) {
    if (focusState.current === this) {
      focusState.current = null;
    }
  };
  htmlProto.click = function (this: HTMLElement) {
    if ((this as HTMLButtonElement).disabled || this.hasAttribute('disabled')) {
      return;
    }
    const ev = new Event('click', { bubbles: true, cancelable: true });
    const notCancelled = this.dispatchEvent(ev);
    if (
      notCancelled &&
      this.tagName.toUpperCase() === 'BUTTON' &&
      (this.getAttribute('type') ?? 'submit').toLowerCase() === 'submit'
    ) {
      const form = this.closest('form');
      if (form) {
        form.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      }
    }
  };

  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get() {
      const current = focusState.current;
      if (
        current &&
        document.contains(current) &&
        !(current as HTMLButtonElement).disabled &&
        !current.hasAttribute('disabled')
      ) {
        return current;
      }
      return document.body;
    },
  });

  if (!window.Element.prototype.getClientRects) {
    window.Element.prototype.getClientRects = function (this: Element) {
      if (!document.contains(this)) return [] as unknown as DOMRectList;
      return [{ width: 100, height: 24 }] as unknown as DOMRectList;
    };
  }

  const selectProto = Object.getPrototypeOf(
    document.createElement('select'),
  ) as object;
  Object.defineProperty(selectProto, 'value', {
    configurable: true,
    get(this: HTMLSelectElement) {
      return (
        this.getAttribute('value') ??
        this.querySelector('option')?.getAttribute('value') ??
        ''
      );
    },
    set(this: HTMLSelectElement, next: unknown) {
      this.setAttribute('value', next == null ? '' : String(next));
    },
  });

  const optionProto = Object.getPrototypeOf(
    document.createElement('option'),
  ) as object;
  if (!Object.getOwnPropertyDescriptor(optionProto, 'value')?.set) {
    Object.defineProperty(optionProto, 'value', {
      configurable: true,
      get(this: HTMLOptionElement) {
        return this.getAttribute('value') ?? this.textContent ?? '';
      },
      set(this: HTMLOptionElement, next: unknown) {
        this.setAttribute('value', next == null ? '' : String(next));
      },
    });
  }

  const localStorage = createStorageMock();
  const sessionStorage = createStorageMock();
  let locationObj = new URL(initialHref);

  Object.defineProperty(window, 'location', {
    configurable: true,
    get: () => locationObj,
    set: (next: URL) => {
      locationObj = next;
    },
  });

  const computedStyleStub = () => ({
    getPropertyValue: () => '',
    opacity: '1',
    transform: 'none',
  });

  Object.assign(window, {
    getComputedStyle: computedStyleStub,
    localStorage,
    sessionStorage,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });

  const globalsToStub: Record<string, unknown> = {
    window,
    document,
    localStorage,
    sessionStorage,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement:
      (window as unknown as { HTMLButtonElement?: unknown })
        .HTMLButtonElement ?? window.HTMLElement,
    HTMLDetailsElement:
      (window as unknown as { HTMLDetailsElement?: unknown })
        .HTMLDetailsElement ?? window.HTMLElement,
    HTMLFormElement:
      (window as unknown as { HTMLFormElement?: unknown }).HTMLFormElement ??
      window.HTMLElement,
    HTMLFieldSetElement:
      (window as unknown as { HTMLFieldSetElement?: unknown })
        .HTMLFieldSetElement ?? window.HTMLElement,
    HTMLDialogElement:
      (window as unknown as { HTMLDialogElement?: unknown })
        .HTMLDialogElement ?? window.HTMLElement,
    HTMLInputElement:
      (window as unknown as { HTMLInputElement?: unknown }).HTMLInputElement ??
      window.HTMLElement,
    HTMLMediaElement:
      (window as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      window.HTMLElement,
    HTMLSelectElement:
      (window as unknown as { HTMLSelectElement?: unknown })
        .HTMLSelectElement ?? window.HTMLElement,
    HTMLOptionElement:
      (window as unknown as { HTMLOptionElement?: unknown })
        .HTMLOptionElement ?? window.HTMLElement,
    HTMLTextAreaElement:
      (window as unknown as { HTMLTextAreaElement?: unknown })
        .HTMLTextAreaElement ?? window.HTMLElement,
    SVGElement: window.SVGElement,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Event,
    CustomEvent,
    KeyboardEvent: window.KeyboardEvent ?? Event,
    MouseEvent: window.MouseEvent ?? Event,
    MutationObserver: window.MutationObserver,
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  const applyGlobals = () => {
    for (const [key, value] of Object.entries(globalsToStub)) {
      vi.stubGlobal(key, value);
    }
  };
  applyGlobals();

  const mainEl = document.getElementById(
    'main-content',
  ) as unknown as HTMLElement;

  return {
    window: window as unknown as Window & typeof globalThis,
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
    localStorage,
    sessionStorage,
    prepareMount(href: string) {
      applyGlobals();
      focusState.current = null;
      localStorage.clear();
      sessionStorage.clear();
      locationObj = new URL(href);
      mainEl.innerHTML = '';
      const target = document.createElement('div') as unknown as HTMLElement;
      mainEl.appendChild(target);
      return target;
    },
    setLocation(href: string) {
      locationObj = new URL(href);
    },
  };
}

describe('Memory and Search client navigation contracts', () => {
  let tempDir = '';
  let suiteDom: ReturnType<typeof createClientDomHarness>;
  let bundleMod: ClientNavBundleModule;
  const mountedComponents: Array<Record<string, unknown>> = [];

  async function flushAsyncWork() {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    await bundleMod.settled();
    bundleMod.flushSync();
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-focus-guards-nav-test-'));
    const bundlePath = join(tempDir, 'client-nav-bundle.mjs');
    const stateHelperPath = join(tempDir, 'state-helper.svelte.ts');
    const articleListStubPath = join(tempDir, 'ArticleListStub.svelte');
    const memoryPagePath = resolve(
      process.cwd(),
      'src/routes/settings/memory/+page.svelte',
    );
    const searchPagePath = resolve(
      process.cwd(),
      'src/routes/search/+page.svelte',
    );
    const realCsrfPath = resolve(process.cwd(), 'src/lib/client/csrf.ts');
    const realOfflineIndexPath = resolve(
      process.cwd(),
      'src/lib/offline/index.ts',
    );

    writeFileSync(
      stateHelperPath,
      `
        let currentUrl = $state(new URL('http://localhost/search'));
        let currentState = $state<Record<string, unknown>>({});
        let currentData = $state<Record<string, unknown>>({
          userId: 'admin',
          sessionId: 'test-session',
          pinnedSearches: [],
        });

        export const page = {
          get url() {
            return currentUrl;
          },
          get state() {
            return currentState;
          },
          get data() {
            return currentData;
          },
        };

        export function setClientPageState(next: {
          url?: string;
          state?: Record<string, unknown>;
          data?: Record<string, unknown>;
        }) {
          if (next.url !== undefined) currentUrl = new URL(next.url);
          if (next.state !== undefined) currentState = next.state;
          if (next.data !== undefined) currentData = next.data;
        }

        export function getClientPageSnapshot() {
          return {
            url: currentUrl,
            state: currentState,
            data: currentData,
          };
        }
      `,
      'utf8',
    );

    writeFileSync(
      articleListStubPath,
      `<script lang="ts">
        let { articles = [] }: { articles?: Array<{ id: string; title: string }> } = $props();
      </script>
      <div data-testid="search-results-stub">
        {#each articles as article (article.id)}
          <article data-article-id={article.id}>{article.title}</article>
        {/each}
      </div>`,
      'utf8',
    );

    const wrapperSource = `
      import { mount, unmount, flushSync, tick, settled } from 'svelte';
      import { setClientPageState, getClientPageSnapshot } from ${JSON.stringify(stateHelperPath)};
      import MemoryPageClient from ${JSON.stringify(memoryPagePath)};
      import SearchPageClient from ${JSON.stringify(searchPagePath)};
      export {
        mount,
        unmount,
        flushSync,
        tick,
        settled,
        setClientPageState,
        getClientPageSnapshot,
        MemoryPageClient,
        SearchPageClient,
      };
    `;

    const result = await build({
      stdin: {
        contents: wrapperSource,
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      conditions: ['browser', 'svelte'],
      plugins: [
        {
          name: 'focus-guards-virtual-mocks',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\/state$/ }, () => ({
              path: stateHelperPath,
            }));
            builder.onResolve({ filter: /^\$app\/navigation$/ }, () => ({
              path: 'virtual:app-navigation',
              namespace: 'virtual',
            }));
            builder.onResolve({ filter: /^svelte\/transition$/ }, () => ({
              path: 'virtual:svelte-transition',
              namespace: 'virtual',
            }));
            builder.onResolve({ filter: /^#lib\/client\/csrf\.ts$/ }, () => ({
              path: 'virtual:csrf',
              namespace: 'virtual',
            }));
            builder.onResolve({ filter: /^#lib\/offline\/index\.ts$/ }, () => ({
              path: 'virtual:offline-index',
              namespace: 'virtual',
            }));
            builder.onResolve(
              { filter: /^#lib\/components\/ArticleList\.svelte$/ },
              () => ({
                path: articleListStubPath,
              }),
            );

            builder.onLoad(
              { filter: /^virtual:app-navigation$/, namespace: 'virtual' },
              () => ({
                contents: `
                  export const afterNavigate = (...args) => globalThis.__focusGuardsClientMocks.afterNavigate(...args);
                  export const beforeNavigate = (...args) => globalThis.__focusGuardsClientMocks.beforeNavigate(...args);
                  export const disableScrollHandling = () => {};
                  export const goto = (...args) => globalThis.__focusGuardsClientMocks.goto(...args);
                  export const invalidate = (...args) => globalThis.__focusGuardsClientMocks.invalidate(...args);
                  export const onNavigate = () => {};
                  export const preloadCode = async () => {};
                  export const preloadData = async () => ({ type: 'loaded', status: 200, data: {} });
                  export const refreshAll = (...args) => globalThis.__focusGuardsClientMocks.refreshAll(...args);
                  export const snapshot = () => {};
                `,
                loader: 'js',
              }),
            );
            builder.onLoad(
              { filter: /^virtual:svelte-transition$/, namespace: 'virtual' },
              () => ({
                contents: `
                  export const fade = () => ({ duration: 0 });
                  export const fly = () => ({ duration: 0 });
                `,
                loader: 'js',
              }),
            );
            builder.onLoad(
              { filter: /^virtual:csrf$/, namespace: 'virtual' },
              () => ({
                contents: `
                  export * from ${JSON.stringify(realCsrfPath)};
                  export const fetchWithCsrf = (...args) => globalThis.__focusGuardsClientMocks.fetchWithCsrf(...args);
                `,
                loader: 'ts',
                resolveDir: process.cwd(),
              }),
            );
            builder.onLoad(
              { filter: /^virtual:offline-index$/, namespace: 'virtual' },
              () => ({
                contents: `
                  export * from ${JSON.stringify(realOfflineIndexPath)};
                  export const getCachedArticles = (...args) => globalThis.__focusGuardsClientMocks.getCachedArticles(...args);
                `,
                loader: 'ts',
                resolveDir: process.cwd(),
              }),
            );
          },
        },
        {
          name: 'svelte-client-compiler',
          setup(builder) {
            builder.onLoad({ filter: /\.svelte\.ts$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const compiled = compile(
                `<script module lang="ts">${source}</script>`,
                {
                  filename: args.path,
                  generate: 'client',
                },
              );
              return {
                contents: compiled.js.code,
                loader: 'js',
                resolveDir: args.path.startsWith(tempDir)
                  ? process.cwd()
                  : dirname(args.path),
              };
            });
            builder.onLoad({ filter: /\.svelte$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const compiled = compile(source, {
                filename: args.path,
                generate: 'client',
                css: 'injected',
              });
              return {
                contents: compiled.js.code.replaceAll('<!>', '<!---->'),
                loader: 'js',
                resolveDir: args.path.startsWith(tempDir)
                  ? process.cwd()
                  : dirname(args.path),
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
    suiteDom = createClientDomHarness('http://localhost/search');
    bundleMod = (await import(
      pathToFileURL(bundlePath).href
    )) as ClientNavBundleModule;
  });

  afterEach(async () => {
    while (mountedComponents.length > 0) {
      const instance = mountedComponents.pop();
      if (instance) await bundleMod.unmount(instance);
    }
    globalThis.__focusGuardsClientMocks = undefined;
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('omits deprecated invalidateAll and replaceState stubs from the $app/navigation mock', () => {
    expect('invalidateAll' in navMocks).toBe(false);
    expect('replaceState' in navMocks).toBe(false);
    expect(typeof navMocks.refreshAll).toBe('function');
    expect(typeof navMocks.goto).toBe('function');
  });

  it('awaits refreshAll() across /settings/memory delete, reset, single restore, and bulk restore while preserving page.state', async () => {
    const target = suiteDom.prepareMount('http://localhost/settings/memory');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: true });

    const fetchWithCsrf = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    navMocks.refreshAll.mockImplementation(async () => undefined);

    globalThis.__focusGuardsClientMocks = {
      ...navMocks,
      fetchWithCsrf,
      getCachedArticles: vi.fn(async () => []),
    };

    const preservedState = { filterDrawer: 'open' };
    bundleMod.setClientPageState({
      url: 'http://localhost/settings/memory',
      state: preservedState,
      data: { userId: 'admin', sessionId: 'test-session' },
    });

    const instance = bundleMod.mount(bundleMod.MemoryPageClient, {
      target,
      props: {
        data: {
          preferences: [
            {
              id: 'pref-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:distributed_systems',
              displayLabel: 'Distributed Systems',
              displayType: 'Topic',
              strength: 0.85,
              evidence_count: 3,
            },
            {
              id: 'pref-2',
              polarity: 'negative',
              type: 'author',
              label: 'author:spam_bot',
              displayLabel: 'Spam Bot',
              displayType: 'Author',
              strength: 0.6,
              evidence_count: 2,
            },
          ],
          archivedPreferences: [
            {
              id: 'arch-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:sqlite',
              displayLabel: 'SQLite',
              displayType: 'Topic',
              strength: 0.9,
              evidence_count: 4,
              archive_reason: 'user_deleted',
            },
            {
              id: 'arch-2',
              polarity: 'negative',
              type: 'signal',
              label: 'signal:clickbait',
              displayLabel: 'Clickbait',
              displayType: 'Quality Signal',
              strength: 0.5,
              evidence_count: 2,
              archive_reason: 'reset_training',
            },
          ],
        },
      },
    });
    mountedComponents.push(instance);
    bundleMod.flushSync();

    // 1. Delete single preference via updateTraining
    (
      suiteDom.document.getElementById('delete-pref-pref-1') as HTMLElement
    ).click();
    bundleMod.flushSync();
    await bundleMod.settled();
    (
      suiteDom.document.getElementById(
        'confirm-delete-pref-pref-1',
      ) as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference removed.');
    expect(bundleMod.getClientPageSnapshot().state).toEqual(preservedState);

    // 2. Reset all training via updateTraining
    (
      suiteDom.document.getElementById('reset-training-trigger') as HTMLElement
    ).click();
    bundleMod.flushSync();
    await bundleMod.settled();
    (
      suiteDom.document.getElementById('confirm-reset-training') as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(2);
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Training data reset.');
    expect(bundleMod.getClientPageSnapshot().state).toEqual(preservedState);

    // 3. Single restore via restorePreference
    (
      suiteDom.document.getElementById('restore-pref-arch-1') as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(3);
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference restored.');
    expect(bundleMod.getClientPageSnapshot().state).toEqual(preservedState);

    // 4. Bulk restore via restoreAllArchived
    (
      suiteDom.document.getElementById(
        'restore-all-archived-prefs',
      ) as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(4);
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toContain('preferences restored.');
    expect(bundleMod.getClientPageSnapshot().state).toEqual(preservedState);
    expect(fetchWithCsrf).toHaveBeenCalledTimes(4);
  });

  it('ignores rejected refreshAll() calls in /settings/memory outside an initialized router', async () => {
    const target = suiteDom.prepareMount('http://localhost/settings/memory');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: true });

    const fetchWithCsrf = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    navMocks.refreshAll.mockRejectedValue(
      new Error('Cannot call refreshAll(...) before router start'),
    );

    globalThis.__focusGuardsClientMocks = {
      ...navMocks,
      fetchWithCsrf,
      getCachedArticles: vi.fn(async () => []),
    };

    bundleMod.setClientPageState({
      url: 'http://localhost/settings/memory',
      state: { tab: 'memory' },
      data: { userId: 'admin', sessionId: 'test-session' },
    });

    const instance = bundleMod.mount(bundleMod.MemoryPageClient, {
      target,
      props: {
        data: {
          preferences: [
            {
              id: 'pref-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:rust',
              displayLabel: 'Rust',
              displayType: 'Topic',
              strength: 0.8,
              evidence_count: 2,
            },
          ],
          archivedPreferences: [
            {
              id: 'arch-1',
              polarity: 'positive',
              type: 'topic',
              label: 'topic:sqlite',
              displayLabel: 'SQLite',
              displayType: 'Topic',
              strength: 0.9,
              evidence_count: 4,
              archive_reason: 'user_deleted',
            },
            {
              id: 'arch-2',
              polarity: 'negative',
              type: 'author',
              label: 'author:jane_doe',
              displayLabel: 'Jane Doe',
              displayType: 'Author',
              strength: 0.7,
              evidence_count: 2,
              archive_reason: 'user_deleted',
            },
          ],
        },
      },
    });
    mountedComponents.push(instance);
    bundleMod.flushSync();

    (
      suiteDom.document.getElementById('delete-pref-pref-1') as HTMLElement
    ).click();
    bundleMod.flushSync();
    await bundleMod.settled();
    (
      suiteDom.document.getElementById(
        'confirm-delete-pref-pref-1',
      ) as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(suiteDom.document.querySelector('[role="alert"]')).toBeNull();
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference removed.');

    (
      suiteDom.document.getElementById('restore-pref-arch-1') as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(2);
    expect(suiteDom.document.querySelector('[role="alert"]')).toBeNull();
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('Preference restored.');

    (
      suiteDom.document.getElementById(
        'restore-all-archived-prefs',
      ) as HTMLElement
    ).click();
    await bundleMod.settled();
    bundleMod.flushSync();

    expect(navMocks.refreshAll).toHaveBeenCalledTimes(3);
    expect(suiteDom.document.querySelector('[role="alert"]')).toBeNull();
    expect(
      suiteDom.document.querySelector('[role="status"]')?.textContent?.trim(),
    ).toBe('2 preferences restored.');
  });

  it('syncs offline /search URLs with shallow goto({ state, shallow: true, replace: true }) without duplicate searches or snapshot writes', async () => {
    const target = suiteDom.prepareMount('http://localhost/search');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: false });
    const onlineFetchSpy = vi.fn(async () => {
      throw new Error('Unexpected network fetch while offline');
    });
    vi.stubGlobal('fetch', onlineFetchSpy);

    const beforeNavigateCallbacks: Array<
      (nav: { to: { url: URL } | null; shallow: boolean; type: string }) => void
    > = [];
    navMocks.beforeNavigate.mockImplementation((cb) => {
      beforeNavigateCallbacks.push(cb);
    });

    const initialState = { scrollAnchor: 'offline-shelf' };
    bundleMod.setClientPageState({
      url: 'http://localhost/search',
      state: initialState,
      data: {
        userId: 'admin',
        sessionId: 'test-session',
        pinnedSearches: [],
      },
    });

    navMocks.goto.mockImplementation(
      async (
        target: string | URL,
        opts?: {
          state?: Record<string, unknown>;
          shallow?: boolean;
          replace?: boolean;
        },
      ) => {
        const nextUrl = new URL(String(target), 'http://localhost');
        for (const cb of beforeNavigateCallbacks) {
          cb({
            to: { url: nextUrl },
            shallow: Boolean(opts?.shallow),
            type: 'goto',
          });
        }
        suiteDom.setLocation(nextUrl.href);
        bundleMod.setClientPageState({
          url: nextUrl.href,
          state: opts?.state ?? {},
        });
      },
    );

    const getCachedArticles = vi.fn(async () => [
      {
        id: 'art-sqlite-1',
        feed_id: 'feed-db',
        feed_title: 'Database Internals',
        url: 'https://example.com/sqlite-wal',
        title: 'SQLite WAL Internals',
        summary: 'Write-ahead logging deep dive.',
        content: 'Detailed notes on SQLite WAL checkpoints.',
        published_at: 1_700_000_000_000,
        fetched_at: 1_700_000_000_000,
        read: false,
        saved: true,
        hidden: false,
        rejected: false,
      },
    ]);

    globalThis.__focusGuardsClientMocks = {
      ...navMocks,
      fetchWithCsrf: vi.fn(),
      getCachedArticles,
    };

    const instance = bundleMod.mount(bundleMod.SearchPageClient, {
      target,
      props: {
        data: {
          savedSearches: [],
          feeds: [{ id: 'feed-db', title: 'Database Internals', enabled: 1 }],
        },
      },
    });
    mountedComponents.push(instance);
    bundleMod.flushSync();
    await bundleMod.settled();

    const input = suiteDom.document.getElementById(
      'search-query',
    ) as HTMLInputElement;
    input.value = 'sqlite';
    input.dispatchEvent(new suiteDom.Event('input', { bubbles: true }));
    bundleMod.flushSync();

    const form = input.closest('form') as HTMLFormElement;
    form.dispatchEvent(
      new suiteDom.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsyncWork();

    expect(onlineFetchSpy).not.toHaveBeenCalled();
    expect(navMocks.goto).toHaveBeenCalledTimes(1);
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/search?q=sqlite&sort=relevance',
      {
        state: initialState,
        shallow: true,
        replace: true,
      },
    );
    expect(getCachedArticles).toHaveBeenCalledTimes(1);
    expect(suiteDom.sessionStorage.length).toBe(0);
    expect(bundleMod.getClientPageSnapshot().state).toEqual(initialState);
    expect(
      suiteDom.document.querySelector('[data-article-id="art-sqlite-1"]')
        ?.textContent,
    ).toBe('SQLite WAL Internals');
    expect(
      suiteDom.document.querySelector('p[role="status"]')?.textContent?.trim(),
    ).toBe('Showing 1 cached match from your offline reading shelf.');
  });

  it('catches rejected shallow goto() calls during offline /search URL sync in non-router contexts', async () => {
    const target = suiteDom.prepareMount('http://localhost/search');
    vi.stubGlobal('navigator', { userAgent: 'Linkedom', onLine: false });

    const initialState = { preserved: true };
    bundleMod.setClientPageState({
      url: 'http://localhost/search',
      state: initialState,
      data: {
        userId: 'admin',
        sessionId: 'test-session',
        pinnedSearches: [],
      },
    });

    navMocks.goto.mockRejectedValueOnce(
      new Error('Cannot call goto(...) before router initialization'),
    );

    const getCachedArticles = vi.fn(async () => [
      {
        id: 'art-offline-2',
        feed_id: 'feed-db',
        feed_title: 'Database Internals',
        url: 'https://example.com/offline-fts',
        title: 'Offline FTS5 Ranking',
        summary: 'Local search fallback.',
        content: 'Cached offline story body.',
        published_at: 1_700_000_100_000,
        fetched_at: 1_700_000_100_000,
        read: false,
        saved: true,
        hidden: false,
        rejected: false,
      },
    ]);

    globalThis.__focusGuardsClientMocks = {
      ...navMocks,
      fetchWithCsrf: vi.fn(),
      getCachedArticles,
    };

    const instance = bundleMod.mount(bundleMod.SearchPageClient, {
      target,
      props: {
        data: {
          savedSearches: [],
          feeds: [{ id: 'feed-db', title: 'Database Internals', enabled: 1 }],
        },
      },
    });
    mountedComponents.push(instance);
    bundleMod.flushSync();
    await bundleMod.settled();

    const input = suiteDom.document.getElementById(
      'search-query',
    ) as HTMLInputElement;
    input.value = 'offline';
    input.dispatchEvent(new suiteDom.Event('input', { bubbles: true }));
    bundleMod.flushSync();

    const form = input.closest('form') as HTMLFormElement;
    form.dispatchEvent(
      new suiteDom.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushAsyncWork();

    expect(navMocks.goto).toHaveBeenCalledTimes(1);
    expect(navMocks.goto).toHaveBeenCalledWith(
      '/search?q=offline&sort=relevance',
      {
        state: initialState,
        shallow: true,
        replace: true,
      },
    );
    expect(
      suiteDom.document.querySelector('[data-article-id="art-offline-2"]')
        ?.textContent,
    ).toBe('Offline FTS5 Ranking');
    expect(suiteDom.document.body.textContent).not.toContain(
      'Offline search is unavailable right now.',
    );
    expect(
      suiteDom.document.querySelector('p[role="status"]')?.textContent?.trim(),
    ).toBe('Showing 1 cached match from your offline reading shelf.');
  });
});
