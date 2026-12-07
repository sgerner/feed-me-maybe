import { parseHTML } from 'linkedom';
import { mount, tick, unmount } from 'svelte';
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
import {
  REDDIT_COMMENT_SORTS,
  type RedditComment,
} from '#lib/reddit-comments.ts';
import {
  createFocusGuard,
  findElementById,
  restorePaginationFocus,
} from '#lib/utils/focus.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';
import RedditCommentsClient from './RedditComments.svelte';

const realFormatModule = await vi.importActual<{
  formatContent: (text: string, baseUrl?: string) => string;
}>('#lib/utils/format.ts');

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) =>
    globalThis.__redditCommentsTestMocks?.fetchWithCsrf(...args),
}));

vi.mock('#lib/utils/format.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('#lib/utils/format.ts')>();
  return {
    ...actual,
    formatContent: (...args: Parameters<typeof actual.formatContent>) =>
      globalThis.__redditCommentsTestMocks
        ? globalThis.__redditCommentsTestMocks.formatContent(...args)
        : actual.formatContent(...args),
  };
});

type RedditCommentsTestMocks = {
  REDDIT_COMMENT_SORTS: typeof REDDIT_COMMENT_SORTS;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  formatContent: Mock<(...args: any[]) => any>;
  createFocusGuard: typeof createFocusGuard;
  findElementById: typeof findElementById;
  restorePaginationFocus: typeof restorePaginationFocus;
};

type ObserverRecord = {
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  observed: Set<Element>;
  disconnected: boolean;
  trigger: (isIntersecting?: boolean) => void;
};

declare global {
  var __redditCommentsTestMocks: RedditCommentsTestMocks | undefined;
}

const svelteClient = { mount, unmount, tick };
let resetActiveElement: () => void = () => {};

function createDomEnvironment() {
  const dom = parseHTML('<!doctype html><html><body></body></html>');
  let activeEl: Element | null = dom.document.body;

  resetActiveElement = () => {
    activeEl = dom.document.body;
  };

  const nodeProto = dom.Node.prototype;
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
      configurable: true,
    });
  }

  Object.defineProperty(dom.document, 'activeElement', {
    get() {
      if (activeEl && activeEl.isConnected === false) {
        return dom.document.body;
      }
      return activeEl;
    },
    configurable: true,
  });

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };

  dom.HTMLElement.prototype.focus = function (this: HTMLElement) {
    const isDisabled =
      (this as unknown as { disabled?: boolean }).disabled === true ||
      this.hasAttribute('disabled');
    if (isDisabled || !this.isConnected) return;
    setActiveElement(this);
  };

  dom.HTMLElement.prototype.blur = function (this: HTMLElement) {
    if (activeEl === this) {
      activeEl = dom.document.body;
    }
  };

  const eventTargetProto = Object.getPrototypeOf(dom.Node.prototype) as {
    addEventListener: typeof EventTarget.prototype.addEventListener;
    removeEventListener: typeof EventTarget.prototype.removeEventListener;
  };
  const origAdd = eventTargetProto.addEventListener;
  const origRemove = eventTargetProto.removeEventListener;
  const boundListeners = new WeakMap<
    object,
    Map<string, WeakMap<EventListener, EventListener>>
  >();

  eventTargetProto.addEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origAdd.call(this, type, listener, options);
    }
    let byType = boundListeners.get(this);
    if (!byType) {
      byType = new Map();
      boundListeners.set(this, byType);
    }
    let byFn = byType.get(type);
    if (!byFn) {
      byFn = new WeakMap();
      byType.set(type, byFn);
    }
    let bound = byFn.get(listener);
    if (!bound) {
      bound = listener.bind(this);
      byFn.set(listener, bound);
    }
    return origAdd.call(this, type, bound, options);
  };

  eventTargetProto.removeEventListener = function (
    this: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (typeof listener !== 'function') {
      return origRemove.call(this, type, listener, options);
    }
    const bound =
      boundListeners.get(this)?.get(type)?.get(listener) ?? listener;
    return origRemove.call(this, type, bound, options);
  };

  Object.defineProperty(dom.window, 'innerHeight', {
    value: 800,
    writable: true,
    configurable: true,
  });

  return dom;
}

function stubDomGlobals(
  dom: ReturnType<typeof parseHTML>,
  intersectionObserverCtor?: unknown,
) {
  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator ?? { userAgent: 'node' },
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    HTMLDivElement: dom.HTMLDivElement ?? dom.HTMLElement,
    HTMLLIElement: dom.HTMLLIElement ?? dom.HTMLElement,
    HTMLAnchorElement: dom.HTMLAnchorElement ?? dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    Text: dom.Text,
    Comment: dom.Comment,
    DocumentFragment: dom.DocumentFragment,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: dom.KeyboardEvent ?? dom.Event,
    MouseEvent: dom.MouseEvent ?? dom.Event,
    MutationObserver: dom.MutationObserver,
    IntersectionObserver: intersectionObserverCtor,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      clearTimeout(id),
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

function installObserverMock(records: ObserverRecord[]) {
  return class MockIntersectionObserver {
    private record: ObserverRecord;

    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      const observed = new Set<Element>();
      const record: ObserverRecord = {
        callback,
        options,
        observed,
        disconnected: false,
        trigger: (isIntersecting = true) => {
          if (record.disconnected) return;
          const entries = Array.from(observed).map(
            (target) =>
              ({
                target,
                isIntersecting,
                intersectionRatio: isIntersecting ? 1 : 0,
              }) as IntersectionObserverEntry,
          );
          callback(entries, this as unknown as IntersectionObserver);
        },
      };
      this.record = record;
      records.push(record);
    }

    observe(target: Element) {
      this.record.observed.add(target);
    }

    unobserve(target: Element) {
      this.record.observed.delete(target);
    }

    disconnect() {
      this.record.disconnected = true;
      this.record.observed.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  };
}

function makeComment(
  id: string,
  depth = 0,
  replies: RedditComment[] = [],
  author = `author_${id}`,
  overrides: Partial<RedditComment> = {},
): RedditComment {
  return {
    id,
    author,
    body: `Comment **${id}** with \`code\` and [link](/r/sveltejs)`,
    score: 10 + depth,
    createdAt: '2026-12-01T10:00:00.000Z',
    depth,
    replies,
    ...overrides,
  };
}

function makeLargeCommentTree(): {
  comments: RedditComment[];
  totalCount: number;
} {
  let totalCount = 0;
  // 25 top-level threads * (1 + 5 depth-1 * (1 + 7 depth-2)) = 25 * (1 + 40) = 1,025 comments
  const comments: RedditComment[] = [];
  for (let t = 0; t < 25; t++) {
    totalCount += 1;
    const depth1Replies: RedditComment[] = [];
    for (let r1 = 0; r1 < 5; r1++) {
      totalCount += 1;
      const depth2Replies: RedditComment[] = [];
      for (let r2 = 0; r2 < 7; r2++) {
        totalCount += 1;
        depth2Replies.push(makeComment(`t${t}-r${r1}-d${r2}`, 2));
      }
      depth1Replies.push(makeComment(`t${t}-r${r1}`, 1, depth2Replies));
    }
    comments.push(makeComment(`t${t}`, 0, depth1Replies));
  }
  return { comments, totalCount };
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

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await svelteClient.tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await svelteClient.tick();
}

describe('RedditComments deferred loading, bounded pagination, sorting, continuation, memoization, and accessibility', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: RedditCommentsTestMocks;
  let observers: ObserverRecord[] = [];

  beforeAll(() => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);
  });

  afterAll(() => {
    globalThis.__redditCommentsTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    observers = [];
    stubDomGlobals(dom, installObserverMock(observers));
    dom.document.body.innerHTML = '';
    resetActiveElement();

    mocks = {
      REDDIT_COMMENT_SORTS,
      fetchWithCsrf: vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ comments: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
      formatContent: vi
        .fn()
        .mockImplementation((text: string, baseUrl?: string) =>
          realFormatModule.formatContent(text, baseUrl),
        ),
      createFocusGuard,
      findElementById,
      restorePaginationFocus,
    };
    globalThis.__redditCommentsTestMocks = mocks;
  });

  afterEach(async () => {
    stubDomGlobals(dom, installObserverMock(observers));
    if (mountedInstance) {
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    }
    dom.document.body.innerHTML = '';
    resetActiveElement();
  });

  it('defers offscreen fetches with a 300px IntersectionObserver, hides count until loaded, and disconnects on trigger and unmount', async () => {
    const target = dom.document.createElement('main');
    target.id = 'main-content';
    dom.document.body.appendChild(target);

    mocks.fetchWithCsrf.mockImplementation(
      async () =>
        new Response(JSON.stringify({ comments: [makeComment('c1')] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/deferred/post/',
        useProxy: true,
      },
    });
    await flushAsync();

    // Deferred while offscreen: no network request, 0 comment <li> nodes, no false "0 top-level"
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(target.querySelectorAll('li')).toHaveLength(0);
    expect(target.textContent).not.toContain('top-level');
    expect(observers).toHaveLength(1);
    expect(observers[0]?.options?.rootMargin).toBe('300px 0px');
    expect(observers[0]?.options?.root).toBe(target);
    expect(observers[0]?.disconnected).toBe(false);

    // Non-intersecting callback does not trigger load
    observers[0]?.trigger(false);
    await flushAsync();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Intersecting within preload margin loads comments and disconnects observer
    observers[0]?.trigger(true);
    await flushAsync();

    expect(observers[0]?.disconnected).toBe(true);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/reddit/comments',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/sveltejs/comments/deferred/post/',
          useProxy: true,
          sort: 'confidence',
        }),
      }),
    );
    expect(target.querySelectorAll('li')).toHaveLength(1);
    expect(target.textContent).toContain('1 top-level');
    assertAllVisibleLabelsMatchAccessibleNames(target);
  });

  it('disconnects an active IntersectionObserver cleanly when unmounted before intersection', async () => {
    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/unmount/post/',
      },
    });
    await flushAsync();

    expect(observers).toHaveLength(1);
    expect(observers[0]?.disconnected).toBe(false);

    await svelteClient.unmount(mountedInstance);
    mountedInstance = null;

    expect(observers[0]?.disconnected).toBe(true);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
  });

  it('loads immediately when IntersectionObserver is unavailable, when starting near viewport, or on disclosure toggle', async () => {
    // 1. IntersectionObserver absent
    stubDomGlobals(dom, undefined);
    const noIoTarget = dom.document.createElement('div');
    dom.document.body.appendChild(noIoTarget);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target: noIoTarget,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/no-io/post/',
      },
    });
    await flushAsync();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    await svelteClient.unmount(mountedInstance);
    mountedInstance = null;

    // 2. Container starts within 300px preload margin of 800px viewport (top = 1050 <= 1100)
    mocks.fetchWithCsrf.mockClear();
    observers = [];
    stubDomGlobals(dom, installObserverMock(observers));
    const nearTarget = dom.document.createElement('div');
    dom.document.body.appendChild(nearTarget);
    const origRect = dom.HTMLElement.prototype.getBoundingClientRect;
    dom.HTMLElement.prototype.getBoundingClientRect = function () {
      return {
        top: 1050,
        bottom: 1080,
        left: 0,
        right: 600,
        width: 600,
        height: 30,
        x: 0,
        y: 1050,
        toJSON: () => ({}),
      } as DOMRect;
    };
    try {
      mountedInstance = svelteClient.mount(RedditCommentsClient, {
        target: nearTarget,
        props: {
          permalink: 'https://www.reddit.com/r/sveltejs/comments/near/post/',
        },
      });
      await flushAsync();
      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
      expect(observers).toHaveLength(0);
      await svelteClient.unmount(mountedInstance);
      mountedInstance = null;
    } finally {
      dom.HTMLElement.prototype.getBoundingClientRect = origRect;
    }

    // 3. Disclosure toggle while deferred offscreen triggers immediate load
    mocks.fetchWithCsrf.mockClear();
    observers = [];
    stubDomGlobals(dom, installObserverMock(observers));
    const toggleTarget = dom.document.createElement('div');
    dom.document.body.appendChild(toggleTarget);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target: toggleTarget,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/toggle/post/',
      },
    });
    await flushAsync();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    const disclosureBtn = toggleTarget.querySelector('button[aria-controls]')!;
    disclosureBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(observers[0]?.disconnected).toBe(true);
  });

  it('guards stale responses with requestSeq when unmounted or reloaded', async () => {
    let resolveFirst!: (res: Response) => void;
    mocks.fetchWithCsrf
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ comments: [makeComment('fresh')] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );

    stubDomGlobals(dom, undefined);
    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/old/post/',
      },
    });
    await Promise.resolve();
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);

    // Unmount before stale response resolves, then mount fresh instance
    await svelteClient.unmount(mountedInstance);
    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/new/post/',
      },
    });
    await flushAsync();

    resolveFirst(
      new Response(JSON.stringify({ comments: [makeComment('stale')] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushAsync();

    expect(target.textContent).toContain('u/author_fresh');
    expect(target.textContent).not.toContain('u/author_stale');
  });

  it('paginates 20 top-level threads and 3 depth-1 replies initially, memoizes formatContent in WeakMap, and restores focus on pagination', async () => {
    const { comments, totalCount } = makeLargeCommentTree();
    expect(totalCount).toBe(1025);

    mocks.fetchWithCsrf.mockImplementation(
      async () =>
        new Response(JSON.stringify({ comments }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/large/post/',
      },
    });
    await flushAsync();
    observers[0]?.trigger(true);
    await flushAsync();

    // 25 top-level reported in badge, 20 top-level + 20*3 depth-1 = 80 <li> rendered initially (0 depth-2)
    expect(target.textContent).toContain('25 top-level');
    const initialItems = target.querySelectorAll('li');
    expect(initialItems).toHaveLength(80);
    expect(mocks.formatContent).toHaveBeenCalledTimes(80);
    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Activate per-thread "Show 2 more replies" on thread t0 while focused -> reveals t0-r3 and t0-r4 and focuses t0-r3
    const moreDepth1Btn = Array.from(target.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-label') === 'Show 2 more replies to u/author_t0',
    ) as HTMLButtonElement | undefined;
    expect(moreDepth1Btn).toBeDefined();
    moreDepth1Btn!.focus();
    expect(dom.document.activeElement).toBe(moreDepth1Btn);

    moreDepth1Btn!.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    // Only the 2 newly revealed comments are formatted; existing 80 hit WeakMap cache!
    expect(target.querySelectorAll('li')).toHaveLength(82);
    expect(mocks.formatContent).toHaveBeenCalledTimes(82);
    expect((dom.document.activeElement as HTMLElement | null)?.id).toMatch(
      /-comment-t0-r3$/,
    );

    // Depth-1 reply t0-r0 initially shows "Show 7 replies" for depth-2 replies
    const depth2Btn = Array.from(target.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-label') === 'Show 7 replies to u/author_t0-r0',
    ) as HTMLButtonElement | undefined;
    expect(depth2Btn).toBeDefined();
    depth2Btn!.focus();
    depth2Btn!.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    expect(target.querySelectorAll('li')).toHaveLength(89);
    expect(mocks.formatContent).toHaveBeenCalledTimes(89);
    expect((dom.document.activeElement as HTMLElement | null)?.id).toMatch(
      /-comment-t0-r0-d0$/,
    );

    // Top-level PaginationControl shows remaining 5 top-level comments and focuses t20
    const topLevelPageBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) =>
        btn.textContent?.replace(/\s+/g, ' ').trim() === 'Show 5 more comments',
    ) as HTMLButtonElement | undefined;
    expect(topLevelPageBtn).toBeDefined();
    topLevelPageBtn!.focus();
    topLevelPageBtn!.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    // +5 top-level + 5*3 depth-1 = +20 comments -> 109 total <li> and 109 formatContent calls
    expect(target.querySelectorAll('li')).toHaveLength(109);
    expect(mocks.formatContent).toHaveBeenCalledTimes(109);
    expect((dom.document.activeElement as HTMLElement | null)?.id).toMatch(
      /-comment-t20$/,
    );
    assertAllVisibleLabelsMatchAccessibleNames(target);
  });

  it('switches comment sort tabs, renders OP badges, comment permalinks, and Reddit continuation links', async () => {
    const richComment = makeComment(
      'op1',
      0,
      [
        makeComment('deep1', 1, [], 'deep_user', {
          permalink:
            'https://www.reddit.com/r/rust/comments/post1/thread/deep1/',
          continueThread: true,
        }),
      ],
      'submitter_alice',
      {
        isSubmitter: true,
        permalink: 'https://www.reddit.com/r/rust/comments/post1/thread/op1/',
        moreCount: 5,
      },
    );

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            comments: [richComment],
            moreCount: 14,
            threadUrl: 'https://www.reddit.com/r/rust/comments/post1/thread/',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            comments: [makeComment('top_sorted', 0, [], 'bob')],
            threadUrl: 'https://www.reddit.com/r/rust/comments/post1/thread/',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    stubDomGlobals(dom, undefined);
    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/rust/comments/post1/thread/',
      },
    });
    await flushAsync();

    expect(target.textContent).toContain('OP');
    expect(target.textContent).toContain('Continue this thread on Reddit');
    expect(target.textContent).toContain('5 more replies on Reddit');
    expect(target.textContent).toContain('View 14 more comments on Reddit');

    const permalinkAnchors = Array.from(target.querySelectorAll('a')).filter(
      (a) => a.textContent?.trim() === 'Permalink',
    );
    expect(permalinkAnchors.map((a) => a.getAttribute('href'))).toEqual([
      'https://www.reddit.com/r/rust/comments/post1/thread/op1/',
      'https://www.reddit.com/r/rust/comments/post1/thread/deep1/',
    ]);
    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Switch sort tab to "Top"
    const topSortBtn = Array.from(
      target.querySelectorAll('button.feed-sort-tab'),
    ).find((btn) => btn.textContent?.trim() === 'Top')!;
    expect(topSortBtn.getAttribute('aria-pressed')).toBe('false');
    topSortBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    expect(topSortBtn.getAttribute('aria-pressed')).toBe('true');
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/reddit/comments',
      expect.objectContaining({
        body: JSON.stringify({
          url: 'https://www.reddit.com/r/rust/comments/post1/thread/',
          useProxy: false,
          sort: 'top',
        }),
      }),
    );
    expect(target.textContent).toContain('u/bob');
    assertAllVisibleLabelsMatchAccessibleNames(target);
  });

  it('hides collapsed subtrees in place via hidden + aria-controls without rebuilding DOM or re-running formatContent', async () => {
    const replies = Array.from({ length: 12 }, (_, idx) =>
      makeComment(`r${idx}`, 1),
    );
    const rootComment = makeComment('root', 0, replies, 'alice');

    mocks.fetchWithCsrf.mockImplementation(
      async () =>
        new Response(JSON.stringify({ comments: [rootComment] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );

    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/collapse/post/',
      },
    });
    await flushAsync();
    observers[0]?.trigger(true);
    await flushAsync();

    // Expand one extra reply page first (3 + 9 = 12 replies visible -> 13 <li> total)
    const showMoreBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-label') === 'Show 9 more replies to u/alice',
    )!;
    showMoreBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    expect(target.querySelectorAll('li')).toHaveLength(13);
    const formatCallsBeforeToggle = mocks.formatContent.mock.calls.length;
    expect(formatCallsBeforeToggle).toBe(13);

    const toggleBtn = target.querySelector(
      'button[aria-label="Collapse comment by alice"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    const bodyId = toggleBtn.getAttribute('aria-controls')!;
    expect(bodyId).toBeTruthy();
    const subtreeWrapper = dom.document.getElementById(bodyId)!;
    expect(subtreeWrapper).not.toBeNull();
    expect(subtreeWrapper.hasAttribute('hidden')).toBe(false);

    const replyNodesBefore = Array.from(subtreeWrapper.querySelectorAll('li'));
    expect(replyNodesBefore).toHaveLength(12);

    // Collapse thread: subtree stays in DOM with hidden="", 0 nodes destroyed
    toggleBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(toggleBtn.getAttribute('aria-label')).toBe(
      'Expand comment by alice (12 replies)',
    );
    expect(subtreeWrapper.hasAttribute('hidden')).toBe(true);
    expect(target.querySelectorAll('li')).toHaveLength(13);
    assertAllVisibleLabelsMatchAccessibleNames(target);

    // Re-expand thread: exact same DOM nodes preserved (0 rebuilt elements, 0 new formatContent calls, expanded reply count kept)
    toggleBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(subtreeWrapper.hasAttribute('hidden')).toBe(false);
    const replyNodesAfter = Array.from(subtreeWrapper.querySelectorAll('li'));
    expect(replyNodesAfter).toHaveLength(12);
    for (let i = 0; i < replyNodesBefore.length; i++) {
      expect(replyNodesAfter[i]).toBe(replyNodesBefore[i]);
    }
    expect(mocks.formatContent).toHaveBeenCalledTimes(formatCallsBeforeToggle);
    assertAllVisibleLabelsMatchAccessibleNames(target);
  });

  it('keeps focus on active sort tab with aria-disabled and blocks duplicate activations while loading', async () => {
    let resolveTopSort!: (value: Response) => void;
    const topSortPromise = new Promise<Response>((resolve) => {
      resolveTopSort = resolve;
    });

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            comments: [makeComment('best1', 0, [], 'alice')],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockImplementationOnce(() => topSortPromise);

    stubDomGlobals(dom, undefined);
    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/sort/post/',
      },
    });
    await flushAsync();

    const topSortBtn = Array.from(
      target.querySelectorAll('button.feed-sort-tab'),
    ).find((btn) => btn.textContent?.trim() === 'Top') as HTMLButtonElement;
    expect(topSortBtn).toBeDefined();
    topSortBtn.focus();
    expect(dom.document.activeElement).toBe(topSortBtn);

    topSortBtn.dispatchEvent(
      new dom.Event('click', { bubbles: true, cancelable: true }),
    );
    await svelteClient.tick();

    // Sort tab stays focused with aria-disabled="true" and aria-busy="true" (no native disabled)
    expect(topSortBtn.hasAttribute('disabled')).toBe(false);
    expect(topSortBtn.getAttribute('aria-disabled')).toBe('true');
    expect(topSortBtn.getAttribute('aria-busy')).toBe('true');
    expect(dom.document.activeElement).toBe(topSortBtn);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);

    // Duplicate click, Enter, and Space activations are blocked without issuing duplicate fetches
    const dupClick = new dom.Event('click', {
      bubbles: true,
      cancelable: true,
    });
    topSortBtn.dispatchEvent(dupClick);
    expect(dupClick.defaultPrevented).toBe(true);

    const dupEnter = Object.assign(
      new dom.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Enter' },
    );
    topSortBtn.dispatchEvent(dupEnter);
    expect(dupEnter.defaultPrevented).toBe(true);

    const dupSpace = Object.assign(
      new dom.Event('keydown', { bubbles: true, cancelable: true }),
      { key: ' ' },
    );
    topSortBtn.dispatchEvent(dupSpace);
    expect(dupSpace.defaultPrevented).toBe(true);

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    expect(dom.document.activeElement).toBe(topSortBtn);

    resolveTopSort(
      new Response(
        JSON.stringify({
          comments: [makeComment('top1', 0, [], 'bob')],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushAsync();

    expect(topSortBtn.getAttribute('aria-disabled')).toBeNull();
    expect(topSortBtn.getAttribute('aria-busy')).toBeNull();
    expect(dom.document.activeElement).toBe(topSortBtn);
  });

  it('guards Retry focus transitions across loading, repeated error, empty result, success, and tab-away', async () => {
    const createDeferred = () => {
      let resolve!: (value: Response) => void;
      const promise = new Promise<Response>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const reqRetryError = createDeferred();
    const reqRetryEmpty = createDeferred();
    const reqRetrySuccess = createDeferred();
    const reqRetryTabAway = createDeferred();

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(() => reqRetryError.promise)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Temporary failure' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(() => reqRetryEmpty.promise)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Another error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(() => reqRetrySuccess.promise)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Final error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(() => reqRetryTabAway.promise);

    stubDomGlobals(dom, undefined);
    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);

    mountedInstance = svelteClient.mount(RedditCommentsClient, {
      target,
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/retry/post/',
      },
    });
    await flushAsync();

    const disclosureBtn = target.querySelector(
      'button[aria-expanded]',
    ) as HTMLButtonElement;
    expect(disclosureBtn).not.toBeNull();

    const getRetryBtn = () =>
      Array.from(target.querySelectorAll('button')).find(
        (btn) => btn.textContent?.trim() === 'Retry',
      ) as HTMLButtonElement | undefined;

    // 1. Repeated error: interim focus moves to disclosureBtn, then restores to re-mounted Retry button
    const retryBtn1 = getRetryBtn()!;
    expect(retryBtn1).toBeDefined();
    retryBtn1.focus();
    expect(dom.document.activeElement).toBe(retryBtn1);

    retryBtn1.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await svelteClient.tick();
    await svelteClient.tick();
    expect(dom.document.activeElement).toBe(disclosureBtn);

    reqRetryError.resolve(
      new Response(JSON.stringify({ error: 'Still failing' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushAsync();

    const retryBtn2 = getRetryBtn()!;
    expect(retryBtn2).toBeDefined();
    expect(dom.document.activeElement).toBe(retryBtn2);

    // 2. Empty comments result: trigger a fresh error via sort change, then retry -> restores to disclosureBtn
    const topBtn = Array.from(
      target.querySelectorAll('button.feed-sort-tab'),
    ).find((btn) => btn.textContent?.trim() === 'Top') as HTMLButtonElement;
    topBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    const retryBtn3 = getRetryBtn()!;
    retryBtn3.focus();
    retryBtn3.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await svelteClient.tick();
    await svelteClient.tick();
    expect(dom.document.activeElement).toBe(disclosureBtn);

    reqRetryEmpty.resolve(
      new Response(JSON.stringify({ comments: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushAsync();
    expect(dom.document.activeElement).toBe(disclosureBtn);

    // 3. Success with comments: restores focus to first comment anchor
    const newBtn = Array.from(
      target.querySelectorAll('button.feed-sort-tab'),
    ).find((btn) => btn.textContent?.trim() === 'New') as HTMLButtonElement;
    newBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    const retryBtn4 = getRetryBtn()!;
    retryBtn4.focus();
    retryBtn4.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await svelteClient.tick();
    await svelteClient.tick();
    expect(dom.document.activeElement).toBe(disclosureBtn);

    reqRetrySuccess.resolve(
      new Response(
        JSON.stringify({
          comments: [makeComment('first_loaded', 0, [], 'alice')],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushAsync();
    expect((dom.document.activeElement as HTMLElement | null)?.id).toMatch(
      /-comment-first_loaded$/,
    );

    // 4. User moves focus away during retry load -> completion does not steal focus
    const oldBtn = Array.from(
      target.querySelectorAll('button.feed-sort-tab'),
    ).find((btn) => btn.textContent?.trim() === 'Old') as HTMLButtonElement;
    oldBtn.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await flushAsync();

    const retryBtn5 = getRetryBtn()!;
    retryBtn5.focus();
    retryBtn5.dispatchEvent(new dom.Event('click', { bubbles: true }));
    await svelteClient.tick();
    await svelteClient.tick();
    expect(dom.document.activeElement).toBe(disclosureBtn);

    oldBtn.focus();
    expect(dom.document.activeElement).toBe(oldBtn);

    reqRetryTabAway.resolve(
      new Response(
        JSON.stringify({
          comments: [makeComment('after_tab_away', 0, [], 'bob')],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushAsync();
    expect(dom.document.activeElement).toBe(oldBtn);
  });
});
