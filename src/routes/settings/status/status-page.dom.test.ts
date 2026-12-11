import { parseHTML } from 'linkedom';
import { flushSync, mount, tick, unmount } from 'svelte';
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
import StatusPage from './+page.svelte';

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/navigation', () => ({
  refreshAll: (...args: unknown[]) =>
    globalThis.__statusPageTestMocks?.refreshAll(...args),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) =>
    globalThis.__statusPageTestMocks?.fetchWithCsrf(...args),
}));

vi.mock('#lib/client/auth.ts', () => ({
  redirectToLoginOnUnauthorized: (...args: unknown[]) =>
    globalThis.__statusPageTestMocks?.redirectToLoginOnUnauthorized(...args),
}));

vi.mock('#lib/feeds.ts', () => ({
  syncFeed: (...args: unknown[]) =>
    globalThis.__statusPageTestMocks?.syncFeed(...args),
  retryFailedCrawls: (...args: unknown[]) =>
    globalThis.__statusPageTestMocks?.retryFailedCrawls(...args),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) =>
    globalThis.__statusPageTestMocks?.addToast(...args),
}));

type StatusPageMocks = {
  refreshAll: Mock<(...args: any[]) => any>;
  fetchWithCsrf: Mock<(...args: any[]) => any>;
  redirectToLoginOnUnauthorized: Mock<(...args: any[]) => any>;
  syncFeed: Mock<(...args: any[]) => any>;
  retryFailedCrawls: Mock<(...args: any[]) => any>;
  addToast: Mock<(...args: any[]) => any>;
};

declare global {
  var __statusPageTestMocks: StatusPageMocks | undefined;
}

let resetActiveElement: () => void = () => {};

function createDomEnvironment() {
  const dom = parseHTML(
    '<!doctype html><html><head></head><body><main id="main-content" tabindex="-1"><div id="app"></div></main></body></html>',
  );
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
      return activeEl;
    },
    configurable: true,
  });

  const setActiveElement = (el: Element | null) => {
    activeEl = el;
  };
  const focusImpl = function (this: Element) {
    setActiveElement(this);
  };
  dom.HTMLElement.prototype.focus = focusImpl;
  (dom.Element.prototype as unknown as { focus: typeof focusImpl }).focus =
    focusImpl;

  return dom;
}

function stubDomGlobals(dom: ReturnType<typeof parseHTML>) {
  const globalsToStub: Record<string, unknown> = {
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator ?? { userAgent: 'node', onLine: true },
    HTMLElement: dom.HTMLElement,
    HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    Text: dom.Text,
    Comment: dom.Comment,
    DocumentFragment: dom.DocumentFragment,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent ?? dom.Event,
    MouseEvent: dom.MouseEvent ?? dom.Event,
    KeyboardEvent: dom.KeyboardEvent ?? dom.Event,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    },
    cancelAnimationFrame: () => {},
  };

  for (const [key, value] of Object.entries(globalsToStub)) {
    vi.stubGlobal(key, value);
  }
}

async function flushUi() {
  flushSync();
  await tick();
  await Promise.resolve();
  flushSync();
}

function findButtonByText(root: ParentNode, label: string): HTMLButtonElement {
  const buttons = Array.from(root.querySelectorAll('button'));
  const match = buttons.find(
    (btn) => btn.textContent?.replace(/\s+/g, ' ').trim() === label,
  );
  if (!match) {
    throw new Error(`Button with text "${label}" not found`);
  }
  return match as HTMLButtonElement;
}

describe('settings status page interactive retry controls', () => {
  let dom: ReturnType<typeof parseHTML>;
  let mountedInstance: Record<string, unknown> | null = null;
  let mocks: StatusPageMocks;

  beforeAll(() => {
    dom = createDomEnvironment();
    stubDomGlobals(dom);
  });

  afterAll(() => {
    globalThis.__statusPageTestMocks = undefined;
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    stubDomGlobals(dom);
    dom.document.body.innerHTML =
      '<main id="main-content" tabindex="-1"><div id="app"></div></main>';
    resetActiveElement();
    mocks = {
      refreshAll: vi.fn().mockResolvedValue(undefined),
      fetchWithCsrf: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          action: 'retry',
          updated: 2,
          queued: 2,
        }),
      }),
      redirectToLoginOnUnauthorized: vi.fn().mockResolvedValue(undefined),
      syncFeed: vi.fn().mockResolvedValue('completed'),
      retryFailedCrawls: vi.fn().mockResolvedValue({ queuedCount: 1 }),
      addToast: vi.fn(),
    };
    globalThis.__statusPageTestMocks = mocks;
  });

  afterEach(async () => {
    if (mountedInstance) {
      await unmount(mountedInstance);
      mountedInstance = null;
    }
    vi.unstubAllGlobals();
  });

  function mountStatusPage(
    data: import('svelte').ComponentProps<typeof StatusPage>['data'],
  ) {
    const target = document.getElementById('app') as HTMLElement;
    mountedInstance = mount(StatusPage, {
      target,
      props: { data },
    });
    flushSync();
    return target;
  }

  it('allows retrying multiple failing feeds concurrently without locking sibling rows', async () => {
    let resolveFirst!: (value: string) => void;
    let resolveSecond!: (value: string) => void;
    mocks.syncFeed
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const target = mountStatusPage({
      feedCount: 2,
      articleCount: 10,
      jobCount: 0,
      failingFeeds: [
        {
          id: 'f-1',
          title: 'Lobsters',
          last_error: 'HTTP 503',
          error_count: 3,
        },
        {
          id: 'f-2',
          title: 'Daring Fireball',
          last_error: 'Timeout',
          error_count: 1,
        },
      ],
    });

    const firstBtn = target.querySelector(
      'button[aria-label="Retry Lobsters"]',
    ) as HTMLButtonElement;
    const secondBtn = target.querySelector(
      'button[aria-label="Retry Daring Fireball"]',
    ) as HTMLButtonElement;

    firstBtn.click();
    await flushUi();

    expect(mocks.syncFeed).toHaveBeenCalledTimes(1);
    expect(mocks.syncFeed).toHaveBeenCalledWith('f-1');
    expect(firstBtn.getAttribute('aria-busy')).toBe('true');
    expect(firstBtn.getAttribute('aria-disabled')).toBe('true');
    expect(secondBtn.getAttribute('aria-disabled')).toBe('false');

    secondBtn.click();
    await flushUi();

    expect(mocks.syncFeed).toHaveBeenCalledTimes(2);
    expect(mocks.syncFeed).toHaveBeenNthCalledWith(2, 'f-2');
    expect(secondBtn.getAttribute('aria-busy')).toBe('true');

    resolveFirst('completed');
    resolveSecond('completed');
    await flushUi();

    expect(firstBtn.getAttribute('aria-disabled')).toBe('false');
    expect(secondBtn.getAttribute('aria-disabled')).toBe('false');
    expect(mocks.refreshAll).toHaveBeenCalledTimes(2);
  });

  it('retries all failing and all retryable suspended feeds via POST /api/feeds/batch and handles zero-match and offline states', async () => {
    const target = mountStatusPage({
      feedCount: 5,
      articleCount: 40,
      jobCount: 0,
      failingFeeds: [
        {
          id: 'f-1',
          title: 'Lobsters',
          last_error: 'HTTP 503',
          error_count: 3,
        },
        {
          id: 'f-2',
          title: 'Daring Fireball',
          last_error: 'Timeout',
          error_count: 1,
        },
      ],
      suspendedFeeds: [
        {
          id: 's-1',
          title: 'Stratechery',
          last_error: 'HTTP 502',
          error_count: 6,
          poll_suspended_reason: 'error_limit',
        },
        {
          id: 's-2',
          title: 'Retired Blog',
          last_error: 'HTTP 410 Gone',
          error_count: 1,
          poll_suspended_reason: 'gone_410',
        },
      ],
    });

    const retryAllFailingBtn = findButtonByText(
      target,
      'Retry all failing (2)',
    );
    retryAllFailingBtn.focus();
    retryAllFailingBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'retry', statusFilter: 'errored' }),
        timeoutMs: null,
      }),
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Queued 2 failing feeds for retry',
      'success',
    );
    expect(mocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(retryAllFailingBtn);

    // Zero-match response for Retry all suspended
    mocks.fetchWithCsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        action: 'retry',
        updated: 0,
        queued: 0,
      }),
    });
    const retryAllSuspendedBtn = findButtonByText(
      target,
      'Retry all suspended (1)',
    );
    retryAllSuspendedBtn.click();
    await flushUi();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/feeds/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'retry', statusFilter: 'suspended' }),
        timeoutMs: null,
      }),
    );
    expect(mocks.addToast).toHaveBeenCalledWith(
      'No retryable suspended feeds to retry',
      'info',
    );
    expect(mocks.refreshAll).toHaveBeenCalledTimes(2);

    // Offline guard blocks network call and emits warning toast
    const originalOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    try {
      mocks.fetchWithCsrf.mockClear();
      retryAllFailingBtn.click();
      await flushUi();
      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'You are offline. Reconnect to retry feeds.',
        'warning',
      );
    } finally {
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => originalOnLine,
      });
    }
  });
});
