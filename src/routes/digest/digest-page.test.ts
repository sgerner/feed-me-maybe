import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transformSync } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile, compileModule } from 'svelte/compiler';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  EMPTY_DIGEST_INCLUSION_COUNTS,
  type DigestArticle,
  type WeeklyDigestResult,
} from '#lib/digest-types.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  Page: unknown;
  cacheDigest: (
    scope: string,
    digest: { id: string; generatedAt?: number | null; payload: unknown },
  ) => Promise<void>;
  getCachedDigests: (scope: string, limit?: number) => Promise<unknown[]>;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'Element',
  'HTMLElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
  'HTMLInputElement',
  'HTMLAnchorElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

interface MemoryOfflineDb {
  stores: Map<string, Map<string, unknown>>;
  meta: Map<string, string | number>;
  reset: () => void;
}

function createMemoryOfflineDb(): MemoryOfflineDb {
  const stores = new Map<string, Map<string, unknown>>([
    ['articles', new Map()],
    ['digests', new Map()],
    ['outbox', new Map()],
  ]);
  const meta = new Map<string, string | number>();
  return {
    stores,
    meta,
    reset() {
      for (const map of stores.values()) map.clear();
      meta.clear();
    },
  };
}

function installLinkedomDom() {
  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of GLOBAL_DOM_KEYS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const parsed = parseHTML(
    '<!doctype html><html><head></head><body><div id="app"></div></body></html>',
  );
  const { window, document, Event, CustomEvent } = parsed;

  const nodeProto = window.Node.prototype;
  for (const prop of ['firstChild', 'nextSibling'] as const) {
    const getterCache = new Map<object, (() => Node | null) | null>();
    const resolveSubclassGetter = (
      proto: object | null,
    ): (() => Node | null) | null => {
      let current = proto;
      while (current && current !== nodeProto) {
        const desc = Object.getOwnPropertyDescriptor(current, prop);
        if (desc?.get) return desc.get;
        current = Object.getPrototypeOf(current);
      }
      return null;
    };

    Object.defineProperty(nodeProto, prop, {
      configurable: true,
      get(this: Node) {
        const proto = Object.getPrototypeOf(this) as object | null;
        if (!proto) return null;
        let getter = getterCache.get(proto);
        if (getter === undefined) {
          getter = resolveSubclassGetter(proto);
          getterCache.set(proto, getter);
        }
        return getter ? getter.call(this) : null;
      },
    });
  }

  // Ensure LinkeDOM <select> and <option> support standard DOM selectedIndex / options / value semantics
  const optionProto = window.HTMLOptionElement?.prototype as
    | {
        selected?: boolean;
        value?: string;
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, val: string) => void;
        removeAttribute: (name: string) => void;
        parentElement?: Element | null;
      }
    | undefined;
  if (optionProto) {
    Object.defineProperty(optionProto, 'selected', {
      configurable: true,
      get(this: typeof optionProto) {
        return this.getAttribute('selected') !== null;
      },
      set(this: typeof optionProto, flag: boolean) {
        const selectEl = this.parentElement;
        if (flag && selectEl?.tagName === 'SELECT') {
          for (const sibling of selectEl.querySelectorAll('option')) {
            if (sibling !== (this as unknown as Element)) {
              sibling.removeAttribute('selected');
            }
          }
        }
        if (flag) this.setAttribute('selected', '');
        else this.removeAttribute('selected');
      },
    });
  }

  const selectProto = window.HTMLSelectElement?.prototype as unknown as
    | {
        options?: HTMLOptionElement[];
        selectedIndex?: number;
        value?: string;
        querySelector: (sel: string) => HTMLOptionElement | null;
        querySelectorAll: (sel: string) => Iterable<HTMLOptionElement>;
      }
    | undefined;
  if (selectProto) {
    const origSelectQuerySelector = selectProto.querySelector;
    const origSelectQuerySelectorAll = selectProto.querySelectorAll;
    selectProto.querySelector = function (
      this: typeof selectProto,
      sel: string,
    ) {
      return origSelectQuerySelector.call(
        this,
        sel === ':checked' ? 'option[selected]' : sel,
      );
    };
    selectProto.querySelectorAll = function (
      this: typeof selectProto,
      sel: string,
    ) {
      return origSelectQuerySelectorAll.call(
        this,
        sel === ':checked' ? 'option[selected]' : sel,
      );
    };
    Object.defineProperty(selectProto, 'options', {
      configurable: true,
      get(this: typeof selectProto) {
        return [...this.querySelectorAll('option')];
      },
    });
    Object.defineProperty(selectProto, 'selectedIndex', {
      configurable: true,
      get(this: typeof selectProto) {
        const opts = [...this.querySelectorAll('option')];
        return opts.findIndex((opt) => opt.getAttribute('selected') !== null);
      },
      set(this: typeof selectProto, index: number) {
        const opts = [...this.querySelectorAll('option')];
        opts.forEach((opt, idx) => {
          if (idx === index) opt.setAttribute('selected', '');
          else opt.removeAttribute('selected');
        });
      },
    });
    Object.defineProperty(selectProto, 'value', {
      configurable: true,
      get(this: typeof selectProto) {
        const opts = [...this.querySelectorAll('option')];
        const selected = opts.find(
          (opt) => opt.getAttribute('selected') !== null,
        );
        return selected ? (selected.getAttribute('value') ?? '') : '';
      },
      set(this: typeof selectProto, nextVal: string) {
        const target = String(nextVal);
        const opts = [...this.querySelectorAll('option')];
        let matched = false;
        for (const opt of opts) {
          if (!matched && (opt.getAttribute('value') ?? '') === target) {
            opt.setAttribute('selected', '');
            matched = true;
          } else {
            opt.removeAttribute('selected');
          }
        }
      },
    });
  }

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
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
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
      typeof options === 'object' ? Boolean(options?.capture) : options;
    return origAdd.call(this, type, wrapped, capture);
  };

  eventTargetProto.removeEventListener = function (
    this: object,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) {
    const wrapped =
      typeof listener === 'function'
        ? (listenerMap.get(listener)?.get(this) ?? listener)
        : listener;
    const capture =
      typeof options === 'object' ? Boolean(options?.capture) : options;
    return origRemove.call(this, type, wrapped, capture);
  };

  const computedStyleStub = () => ({
    getPropertyValue: () => '',
    opacity: '1',
    transform: 'none',
  });
  (
    window as unknown as { getComputedStyle: typeof computedStyleStub }
  ).getComputedStyle = computedStyleStub;
  (
    window.Element.prototype as unknown as {
      animate?: () => {
        cancel: () => void;
        finish: () => void;
        onfinish: null;
        finished: Promise<void>;
      };
      scrollIntoView?: () => void;
    }
  ).animate ??= () => ({
    cancel() {},
    finish() {},
    onfinish: null,
    finished: Promise.resolve(),
  });
  (
    window.Element.prototype as unknown as { scrollIntoView?: () => void }
  ).scrollIntoView ??= () => {};

  Object.assign(globalThis, {
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLOptionElement: window.HTMLOptionElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLAnchorElement: window.HTMLAnchorElement,
    HTMLMediaElement:
      (window as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
      class HTMLMediaElement {},
    SVGElement: window.SVGElement,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Event,
    CustomEvent,
    MutationObserver: window.MutationObserver,
    getComputedStyle: computedStyleStub,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  });

  const target = document.getElementById('app') as unknown as HTMLElement;

  return {
    document: document as unknown as Document,
    Event: Event as unknown as typeof globalThis.Event,
    target,
    restore() {
      for (const key of GLOBAL_DOM_KEYS) {
        const desc = savedDescriptors.get(key);
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function assertAllVisibleLabelsMatchAccessibleNames(root: ParentNode) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      hidden.remove();
    }
    const visibleText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!visibleText) continue;
    expect(
      hasExactVisibleLabelPrefix(ariaLabel, visibleText),
      `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}"`,
    ).toBe(true);
  }
}

function makeDigestArticle(
  id: string,
  feedId: string,
  feedTitle: string,
  title: string,
  rankScore: number,
  now = 1_700_000_000_000,
): DigestArticle {
  return {
    id,
    feed_id: feedId,
    feed_title: feedTitle,
    url: `https://example.com/${id}`,
    title,
    published_at: now - 3_600_000,
    fetched_at: now - 3_600_000,
    read: 0,
    saved: 0,
    hidden: 0,
    rank_score: rankScore,
  };
}

function makeBriefingFixture(
  overrides: Partial<WeeklyDigestResult> = {},
): WeeklyDigestResult {
  const now = overrides.generatedAt ?? 1_700_000_000_000;
  const windowDays = overrides.windowDays ?? 7;
  const a1 = makeDigestArticle(
    'art-1',
    'feed-alpha',
    'Alpha Systems',
    'Regional grid storage expands capacity',
    96,
    now,
  );
  const a2 = makeDigestArticle(
    'art-2',
    'feed-beta',
    'Beta Policy',
    'Regional grid storage expands capacity across states',
    88,
    now,
  );
  const a3 = makeDigestArticle(
    'art-3',
    'feed-gamma',
    'Gamma Research',
    'Compiler verification pass reduces latency',
    82,
    now,
  );
  const allArticles = overrides.allArticles ?? [a1, a2, a3];
  const headline = overrides.headline ?? `Briefing for ${windowDays}d`;
  const summary = overrides.summary ?? 'Calm synthesis across your feeds.';
  return {
    totalArticles: overrides.totalArticles ?? allArticles.length,
    totalFeeds: overrides.totalFeeds ?? 3,
    unreadArticles: allArticles.length,
    savedArticles: 0,
    windowStart: now - windowDays * 86_400_000,
    windowEnd: now,
    generatedAt: now,
    cacheHit: false,
    aiEnabled: true,
    aiGenerated: true,
    synthesisStatus: 'ai',
    windowDays,
    headline,
    summary,
    takeaways: ['Grid storage deployment accelerated across two feeds.'],
    themes: [
      {
        name: 'Grid Storage',
        summary: '2 articles centered on Grid Storage.',
        articles: [a1, a2],
      },
    ],
    topStories: [
      {
        article: a1,
        reason: 'Covered by two independent feeds.',
        status: 'ongoing',
        sourceCount: 2,
        relatedArticleIds: ['art-1', 'art-2'],
      },
    ],
    missedStories: [
      {
        article: a3,
        reason: 'Unread technical deep dive.',
        status: 'new',
        sourceCount: 1,
        relatedArticleIds: ['art-3'],
      },
    ],
    activeFeeds: [
      { feedId: 'feed-alpha', title: 'Alpha Systems', count: 1 },
      { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      { feedId: 'feed-gamma', title: 'Gamma Research', count: 1 },
    ],
    allArticles,
    totalPages: 1,
    limit: 60,
    briefing: {
      headline,
      summary,
      topSignal: [
        {
          article: a1,
          reason: 'Covered by two independent feeds.',
          status: 'ongoing',
          sourceCount: 2,
          relatedArticleIds: ['art-1', 'art-2'],
        },
      ],
      worthYourTime: [
        {
          article: a3,
          reason: 'Unread technical deep dive.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-3'],
        },
      ],
      whatChanged: [],
      uncertainty: [],
    },
    inclusionCounts: {
      ...EMPTY_DIGEST_INCLUSION_COUNTS,
      windowArticles: allArticles.length,
      eligibleArticles: allArticles.length,
      visibleUnread: allArticles.length,
      unread: allArticles.length,
      duplicateArticles: 1,
      deduplicatedArticles: 2,
    },
    history: [
      {
        generatedAt: now,
        windowDays,
        headline: `Briefing for ${windowDays}d`,
        totalArticles: allArticles.length,
        deduplicatedArticles: 2,
        signature: `sig-${windowDays}`,
      },
    ],
    deduplicatedArticles: 2,
    ...overrides,
  };
}

describe('Calm Daily Briefing client controls and bounded offline behavior', () => {
  let tempDir = '';
  let bundlePath = '';
  const memoryOfflineDb = createMemoryOfflineDb();
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-digest-page-test-'));
    bundlePath = join(tempDir, 'digest-page-bundle.mjs');
    const pagePath = resolve(process.cwd(), 'src/routes/digest/+page.svelte');
    const offlineStorePath = resolve(process.cwd(), 'src/lib/offline/store.ts');
    const offlineDbPath = resolve(process.cwd(), 'src/lib/offline/db.ts');

    const wrapperSource = `
      import { mount, unmount, flushSync } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      import { cacheDigest, getCachedDigests } from ${JSON.stringify(offlineStorePath)};
      export { mount, unmount, flushSync, Page, cacheDigest, getCachedDigests };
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
          name: 'digest-page-stubs',
          setup(builder) {
            builder.onResolve({ filter: /^\$app\/state$/ }, () => ({
              path: '$app/state',
              namespace: 'app-stub',
            }));
            builder.onLoad(
              { filter: /^\$app\/state$/, namespace: 'app-stub' },
              () => ({
                contents: `
                  export const page = {
                    url: new URL('http://localhost/digest'),
                    data: { userId: 'reader' },
                  };
                `,
                loader: 'ts',
              }),
            );
            builder.onResolve({ filter: /^\$app\/navigation$/ }, () => ({
              path: '$app/navigation',
              namespace: 'app-stub',
            }));
            builder.onLoad(
              { filter: /^\$app\/navigation$/, namespace: 'app-stub' },
              () => ({
                contents: `
                  export const goto = async () => {};
                `,
                loader: 'ts',
              }),
            );
            builder.onLoad(
              {
                filter: new RegExp(
                  `^${offlineDbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
                ),
              },
              () => ({
                contents: `
                  const getBridge = () => globalThis.__digestOfflineMemory;
                  const keyFor = (record) => record?.key ?? record?.id ?? '';
                  export const OFFLINE_STORE_NAMES = ['meta', 'articles', 'digests', 'outbox'];
                  export const openOfflineDatabase = async () => null;
                  export const normalizeOfflineScope = (scope) => String(scope || '').trim();
                  export const scopedKey = (scope, id) => \`\${scope}\\u0000\${id}\`;
                  export async function getAllRecords(name) {
                    return [...(getBridge().stores.get(name)?.values() ?? [])];
                  }
                  export async function getMetaValue(key) {
                    return getBridge().meta.get(key);
                  }
                  export async function putMetaValue(key, value) {
                    getBridge().meta.set(key, value);
                  }
                  export async function clearOfflineStores() {
                    getBridge().reset();
                  }
                  export async function putRecords(name, records) {
                    const map = getBridge().stores.get(name);
                    for (const record of records) map.set(keyFor(record), record);
                  }
                  export async function replaceRecords(name, records, removed) {
                    const map = getBridge().stores.get(name);
                    for (const key of removed) map.delete(key);
                    for (const record of records) map.set(keyFor(record), record);
                  }
                  export async function settleOutboxReplay(updated, removedIds) {
                    const map = getBridge().stores.get('outbox');
                    for (const id of removedIds) map.delete(id);
                    for (const mutation of updated) {
                      if (map.has(mutation.id)) map.set(mutation.id, mutation);
                    }
                  }
                `,
                loader: 'js',
              }),
            );
            builder.onLoad({ filter: /\.svelte\.(js|ts)$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8');
              const stripped = args.path.endsWith('.ts')
                ? transformSync(source, { loader: 'ts', format: 'esm' }).code
                : source;
              const compiled = compileModule(stripped, {
                filename: args.path,
                generate: 'client',
              });
              return {
                contents: compiled.js.code,
                loader: 'js',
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
                contents: compiled.js.code,
                loader: 'js',
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
  });

  beforeEach(() => {
    memoryOfflineDb.reset();
    (
      globalThis as unknown as { __digestOfflineMemory: MemoryOfflineDb }
    ).__digestOfflineMemory = memoryOfflineDb;
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    Reflect.deleteProperty(globalThis, '__digestOfflineMemory');
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function settle(mod: ClientBundleModule) {
    await new Promise((r) => setTimeout(r, 25));
    mod.flushSync();
  }

  async function mountDigestPage(
    fetchHandler: (url: URL) => Promise<Response>,
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const parsed = new URL(String(input), 'http://localhost');
        return fetchHandler(parsed);
      }),
    );

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const instance = mod.mount(mod.Page, { target: dom.target });
    cleanupFns.push(() => mod.unmount(instance));
    mod.flushSync();

    return {
      ...dom,
      mod,
    };
  }

  it('displays "Past 7 days" immediately on mount, supports custom windows and interactive history, and omits zero-story history entries', async () => {
    let resolveInitial!: (res: Response) => void;
    const requestedUrls: string[] = [];

    const { target, mod, Event } = await mountDigestPage((url) => {
      requestedUrls.push(url.search);
      const days = Number(url.searchParams.get('days') || '7');
      if (requestedUrls.length === 1) {
        return new Promise<Response>((res) => {
          resolveInitial = res;
        });
      }
      return Promise.resolve(
        Response.json(
          makeBriefingFixture({
            windowDays: days,
            headline: `Custom ${days}-day briefing`,
          }),
        ),
      );
    });

    // Immediately on mount (before /api/digest resolves), #briefing-window has a valid selectedIndex and shows "Past 7 days"
    const select = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(select.selectedIndex).toBe(2);
    expect(select.value).toBe('7');
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 7 days',
    );

    resolveInitial(
      Response.json(
        makeBriefingFixture({
          windowDays: 7,
          history: [
            {
              generatedAt: 1_700_000_000_000,
              windowDays: 7,
              headline: 'Briefing for 7d',
              totalArticles: 3,
              deduplicatedArticles: 2,
              signature: 'sig-7',
            },
            {
              generatedAt: 1_699_990_000_000,
              windowDays: 1,
              headline: 'Empty 1d run',
              totalArticles: 0,
              deduplicatedArticles: 0,
              signature: 'sig-0',
            },
            {
              generatedAt: 1_699_980_000_000,
              windowDays: 5,
              headline: 'Custom five-day digest',
              totalArticles: 9,
              deduplicatedArticles: 7,
              signature: 'sig-5',
            },
          ],
        }),
      ),
    );
    await settle(mod);

    assertAllVisibleLabelsMatchAccessibleNames(target);
    expect(select.selectedIndex).toBe(2);
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 7 days',
    );

    // Zero-story history entry is excluded while non-empty entries render as interactive buttons
    const historyButtons = [
      ...target.querySelectorAll('button[data-history-window]'),
    ];
    expect(
      historyButtons.map((btn) => btn.getAttribute('data-history-window')),
    ).toEqual(['7', '5']);
    expect(target.textContent).not.toContain('Empty 1d run');

    // Clicking the custom 5-day history entry loads days=5 and injects "Past 5 days" into #briefing-window
    const fiveDayHistoryBtn = target.querySelector(
      'button[data-history-window="5"]',
    ) as HTMLButtonElement;
    fiveDayHistoryBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await settle(mod);

    expect(requestedUrls).toEqual(['?days=7', '?days=5']);
    expect(select.value).toBe('5');
    expect(select.selectedIndex).toBe(2); // [1, 3, 5, 7, 14, 30]
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 5 days',
    );
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Custom 5-day briefing',
    );
  });

  it('syncs #briefing-window, renders cross-window offline banner, retains tail cluster siblings, reconciles offline counts, and selects newer heuristic caches', async () => {
    const now = 1_700_000_000_000;
    // Build a 75-story 7-day online briefing where art-70 (ranked #70, outside top 60!) is a clustered sibling of art-1,
    // and feed-tail-empty only has stories ranked #65..#75 (except art-70 on feed-beta) so feed-tail-empty retains 0 stories offline.
    const manyArticles: DigestArticle[] = Array.from({ length: 75 }, (_, i) => {
      const idx = i + 1;
      const feedId =
        idx === 70 ? 'feed-beta' : idx > 60 ? 'feed-tail-empty' : 'feed-alpha';
      const feedTitle =
        feedId === 'feed-alpha'
          ? 'Alpha Systems'
          : feedId === 'feed-beta'
            ? 'Beta Policy'
            : 'Tail Only Weekly';
      return makeDigestArticle(
        `art-${idx}`,
        feedId,
        feedTitle,
        `Story ${idx} headline`,
        100 - idx,
        now,
      );
    });

    const onlineSevenDay = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now,
      totalArticles: 75,
      totalFeeds: 3,
      allArticles: manyArticles,
      activeFeeds: [
        { feedId: 'feed-alpha', title: 'Alpha Systems', count: 60 },
        { feedId: 'feed-tail-empty', title: 'Tail Only Weekly', count: 14 },
        { feedId: 'feed-beta', title: 'Beta Policy', count: 1 },
      ],
      topStories: [
        {
          article: manyArticles[0],
          reason: 'Clustered across Alpha and Beta.',
          status: 'ongoing',
          sourceCount: 2,
          relatedArticleIds: ['art-1', 'art-70'],
        },
      ],
      briefing: {
        headline: 'AI Seven Day Briefing',
        summary: 'Online AI synthesis.',
        topSignal: [
          {
            article: manyArticles[0],
            reason: 'Clustered across Alpha and Beta.',
            status: 'ongoing',
            sourceCount: 2,
            relatedArticleIds: ['art-1', 'art-70'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    let isOffline = false;
    let currentSevenDayPayload = onlineSevenDay;

    const { target, mod, Event } = await mountDigestPage(async (url) => {
      if (isOffline) {
        throw new TypeError('Failed to fetch');
      }
      const days = Number(url.searchParams.get('days') || '7');
      if (days === 7) {
        return Response.json(currentSevenDayPayload);
      }
      return Response.json(makeBriefingFixture({ windowDays: days }));
    });
    await settle(mod);

    // Online payload was not mutated by cacheDigest
    expect(onlineSevenDay.allArticles).toHaveLength(75);
    expect(onlineSevenDay.activeFeeds).toHaveLength(3);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();

    // Go offline and request uncached 30-day window -> falls back to cached 7-day window!
    isOffline = true;
    const select = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    select.value = '30';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    mod.flushSync();
    await settle(mod);

    // #briefing-window syncs back to "Past 7 days" and cross-window banner names both windows
    expect(select.value).toBe('7');
    expect(select.options[select.selectedIndex]?.textContent?.trim()).toBe(
      'Past 7 days',
    );
    const offlineBanner = target.querySelector('[data-offline-banner]');
    expect(offlineBanner).not.toBeNull();
    expect(offlineBanner?.textContent).toContain('Past 30 days');
    expect(offlineBanner?.textContent).toContain('Past 7 days');

    // Retained offline stories = 60 top-ranked (art-1..art-60) + 1 tail sibling (art-70) = 61
    const browseBtn = [
      ...target.querySelectorAll(
        'section[aria-labelledby="all-included"] button',
      ),
    ].find((btn) => btn.textContent?.includes('Browse')) as HTMLButtonElement;
    expect(browseBtn?.textContent?.trim()).toBe('Browse 61');

    // Zero-retained-story source ("Tail Only Weekly") is hidden; Alpha (60) + Beta (1) = 61
    expect(target.textContent).not.toContain('Tail Only Weekly');
    expect(
      target.querySelector(
        'button[aria-label="Alpha Systems, filter included stories by source (60 stories)"]',
      ),
    ).not.toBeNull();
    expect(
      target.querySelector(
        'button[aria-label="Beta Policy, filter included stories by source (1 story)"]',
      ),
    ).not.toBeNull();

    // Clicking the single cluster button offline shows BOTH art-1 and tail sibling art-70 in #all-included
    const clusterButtons = target.querySelectorAll(
      'article button[data-cluster-filter]',
    );
    expect(clusterButtons).toHaveLength(1);
    (clusterButtons[0] as HTMLButtonElement).dispatchEvent(
      new Event('click', { bubbles: true }),
    );
    mod.flushSync();

    const includedSection = target.querySelector(
      'section[aria-labelledby="all-included"]',
    )!;
    expect(includedSection.textContent).toContain('Story 1 headline');
    expect(includedSection.textContent).toContain('Story 70 headline');
    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Reconnect, disable AI, load fresh deterministic 7d briefing, then go offline again -> serves newer heuristic 7d briefing
    isOffline = false;
    currentSevenDayPayload = makeBriefingFixture({
      windowDays: 7,
      generatedAt: now + 50_000,
      aiEnabled: false,
      aiGenerated: false,
      synthesisStatus: 'heuristic',
      headline: 'Fresh Deterministic 7d',
      briefing: {
        headline: 'Fresh Deterministic 7d',
        summary: 'Deterministic summary after disabling AI.',
        topSignal: onlineSevenDay.briefing.topSignal,
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const refreshBtn = target.querySelector(
      'button[aria-label="Refresh briefing"]',
    ) as HTMLButtonElement;
    refreshBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await settle(mod);
    expect(target.querySelector('[data-offline-banner]')).toBeNull();
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );

    isOffline = true;
    refreshBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await settle(mod);

    expect(target.querySelector('[data-offline-banner]')).not.toBeNull();
    expect(target.querySelector('h1')?.textContent?.trim()).toBe(
      'Fresh Deterministic 7d',
    );
  });

  it('renders one cluster button per card, preserves active filters on Hide list, dismisses chips individually, and clears incompatible filters on window change', async () => {
    const sevenDay = makeBriefingFixture({ windowDays: 7 });
    const onlyGamma = makeDigestArticle(
      'art-gamma-only',
      'feed-gamma',
      'Gamma Research',
      'Fresh day-one compiler note',
      91,
    );
    const oneDay = makeBriefingFixture({
      windowDays: 1,
      allArticles: [onlyGamma],
      activeFeeds: [
        { feedId: 'feed-gamma', title: 'Gamma Research', count: 1 },
      ],
      topStories: [
        {
          article: onlyGamma,
          reason: 'Today only.',
          status: 'new',
          sourceCount: 1,
          relatedArticleIds: ['art-gamma-only'],
        },
      ],
      briefing: {
        headline: 'One Day Briefing',
        summary: 'Single feed window.',
        topSignal: [
          {
            article: onlyGamma,
            reason: 'Today only.',
            status: 'new',
            sourceCount: 1,
            relatedArticleIds: ['art-gamma-only'],
          },
        ],
        worthYourTime: [],
        whatChanged: [],
        uncertainty: [],
      },
    });

    const { target, mod, Event } = await mountDigestPage(async (url) => {
      const days = Number(url.searchParams.get('days') || '7');
      return Response.json(days === 1 ? oneDay : sevenDay);
    });
    await settle(mod);

    // 1. Multi-source story card renders exactly ONE cluster button (no duplicate "+1 related" button)
    const firstCard = target.querySelector(
      'section[aria-labelledby="start-here"] article',
    )!;
    expect(firstCard.querySelectorAll('[data-cluster-filter]')).toHaveLength(1);
    expect(firstCard.textContent).toContain('2 sources');
    expect(firstCard.textContent).not.toContain('+1 related');

    // Activate cluster filter + search query filter
    const clusterBtn = firstCard.querySelector(
      '[data-cluster-filter]',
    ) as HTMLButtonElement;
    clusterBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();

    const searchInput = target.querySelector(
      '#all-included-search',
    ) as HTMLInputElement;
    searchInput.value = 'Beta';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    assertAllVisibleLabelsMatchAccessibleNames(target);
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).not.toBeNull();

    const includedSection = target.querySelector(
      'section[aria-labelledby="all-included"]',
    )!;
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);

    // 2. Clicking "Hide list" collapses the article list while preserving active cluster + query filters!
    const toggleListBtn = [...includedSection.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Hide list',
    ) as HTMLButtonElement;
    expect(toggleListBtn).not.toBeNull();
    toggleListBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();

    expect(includedSection.querySelectorAll('article')).toHaveLength(0);
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).not.toBeNull();
    expect(searchInput.value).toBe('Beta');

    // Re-expanding restores the filtered list with both filters intact
    toggleListBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);

    // 3. Individual chip dismissal: dismiss Filter: chip first -> Cluster: chip stays active (2 clustered articles shown)
    (
      target.querySelector('[data-filter-chip="query"]') as HTMLButtonElement
    ).dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="query"]')).toBeNull();
    expect(searchInput.value).toBe('');
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(2);

    // Dismiss Cluster: chip individually -> all 3 articles shown
    (
      target.querySelector('[data-filter-chip="cluster"]') as HTMLButtonElement
    ).dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="cluster"]')).toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(3);

    // 4. Individual Source: chip dismissal + Hide list preserving active Source: filter + Clear all
    const alphaSourceBtn = target.querySelector(
      'button[aria-label^="Alpha Systems, filter included stories"]',
    ) as HTMLButtonElement;
    alphaSourceBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);

    // Collapsing Hide list preserves Source: filter as well
    toggleListBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(includedSection.querySelectorAll('article')).toHaveLength(0);
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();
    toggleListBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);

    // Dismiss Source: chip individually
    (
      target.querySelector('[data-filter-chip="source"]') as HTMLButtonElement
    ).dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="source"]')).toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(3);

    // Clear all clears combined Source + Filter chips together
    alphaSourceBtn.dispatchEvent(new Event('click', { bubbles: true }));
    searchInput.value = 'Alpha';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).not.toBeNull();
    (
      target.querySelector('[data-clear-all-filters]') as HTMLButtonElement
    ).dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="source"]')).toBeNull();
    expect(target.querySelector('[data-filter-chip="query"]')).toBeNull();

    // 5. Activate Source: Alpha Systems filter, then switch to 1-day window where Alpha Systems has 0 stories -> clears stale source filter!
    alphaSourceBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="source"]')).not.toBeNull();

    const select = target.querySelector(
      '#briefing-window',
    ) as HTMLSelectElement;
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    mod.flushSync();
    await settle(mod);

    expect(select.value).toBe('1');
    expect(target.querySelector('[data-filter-chip="source"]')).toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);
    expect(includedSection.textContent).toContain(
      'Fresh day-one compiler note',
    );

    // Switch back to 7d, activate Cluster: filter (art-1, art-2), then switch to 1d where neither art-1 nor art-2 exists -> clears stale cluster filter!
    select.value = '7';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    mod.flushSync();
    await settle(mod);

    const refreshedClusterBtn = target.querySelector(
      'section[aria-labelledby="start-here"] article [data-cluster-filter]',
    ) as HTMLButtonElement;
    refreshedClusterBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(target.querySelector('[data-filter-chip="cluster"]')).not.toBeNull();

    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    mod.flushSync();
    await settle(mod);
    expect(target.querySelector('[data-filter-chip="cluster"]')).toBeNull();
    expect(includedSection.querySelectorAll('article')).toHaveLength(1);
  });
});
