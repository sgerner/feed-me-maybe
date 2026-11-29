import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile } from 'svelte/compiler';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { AiModel, AiProvider } from '#lib/server/ai/types.ts';

interface ClientBundleModule {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  Page: unknown;
}

const GLOBAL_DOM_KEYS = [
  'window',
  'document',
  'Element',
  'HTMLElement',
  'HTMLMediaElement',
  'SVGElement',
  'Node',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

function createModel(id: string, name: string): AiModel {
  return {
    id,
    name,
    contextWindow: 128000,
    reasoning: false,
    toolCall: true,
    inputPrice: 2.5,
    outputPrice: 10,
  };
}

function createProvidersFixture(): AiProvider[] {
  const manyOpenAiModels = Array.from({ length: 57 }, (_, i) => {
    const num = String(i + 1).padStart(2, '0');
    return createModel(`gpt-model-${num}`, `GPT Model ${num}`);
  });

  return [
    {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      requiredEnvVars: [],
      models: manyOpenAiModels,
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      requiredEnvVars: ['ANTHROPIC_API_KEY'],
      models: [
        createModel('claude-3-5-haiku', 'Claude 3.5 Haiku'),
        createModel('claude-3-5-sonnet', 'Claude 3.5 Sonnet'),
        createModel('claude-3-7-sonnet', 'Claude 3.7 Sonnet'),
      ],
    },
  ];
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

describe('AI settings model search combobox and listbox accessibility', () => {
  let tempDir = '';
  let bundlePath = '';
  const cleanupFns: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-ai-page-test-'));
    bundlePath = join(tempDir, 'ai-page-bundle.mjs');
    const pagePath = resolve(
      process.cwd(),
      'src/routes/settings/ai/+page.svelte',
    );
    const wrapperSource = `
      import { mount, unmount, flushSync } from 'svelte';
      import Page from ${JSON.stringify(pagePath)};
      export { mount, unmount, flushSync, Page };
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
          name: 'svelte-client-compiler',
          setup(builder) {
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
              };
            });
          },
        },
      ],
    });

    writeFileSync(bundlePath, result.outputFiles[0].text, 'utf8');
  });

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function mountAiSettingsPage(
    providers: AiProvider[] = createProvidersFixture(),
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/ai/providers')) {
          return Response.json({ providers });
        }
        return Response.json({
          aiEnabled: true,
          aiConfigured: false,
          configs: [],
        });
      }),
    );

    const mod = (await import(
      `${pathToFileURL(bundlePath).href}?t=${Date.now()}-${Math.random()}`
    )) as ClientBundleModule;

    const instance = mod.mount(mod.Page, { target: dom.target });
    cleanupFns.push(() => mod.unmount(instance));
    mod.flushSync();

    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    const input = dom.target.querySelector(
      'input[role="combobox"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    function typeQuery(value: string) {
      input!.value = value;
      input!.dispatchEvent(new dom.Event('input', { bubbles: true }));
      mod.flushSync();
    }

    function pressKey(key: string) {
      const event = Object.assign(
        new dom.Event('keydown', { bubbles: true, cancelable: true }),
        { key },
      );
      input!.dispatchEvent(event);
      mod.flushSync();
      return event;
    }

    return {
      ...dom,
      mod,
      input: input!,
      typeQuery,
      pressKey,
    };
  }

  it('keeps the popup hidden in collapsed state, single-character queries, and Escape dismissal', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage();

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    expect(listbox).not.toBeNull();
    expect(listbox.getAttribute('role')).toBe('listbox');
    expect(listbox.getAttribute('aria-label')).toBe('Model suggestions');
    expect(input.getAttribute('aria-controls')).toBe('ai-model-options');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    const popupWrapper = listbox.parentElement as HTMLElement;
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);
    expect(popupWrapper.classList.contains('flex')).toBe(false);

    typeQuery('g');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);

    typeQuery('claude');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(popupWrapper.hidden).toBe(false);
    expect(popupWrapper.classList.contains('hidden')).toBe(false);
    expect(popupWrapper.classList.contains('flex')).toBe(true);

    pressKey('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'ai-model-option-0',
    );

    const escapeEvent = pressKey('Escape');
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);
  });

  it('keeps the listbox hidden and announces zero matches outside #ai-model-options', async () => {
    const { target, input, typeQuery } = await mountAiSettingsPage();

    typeQuery('zz-no-such-model');

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);
    expect(listbox.children.length).toBe(0);

    const statuses = Array.from(target.querySelectorAll('[role="status"]'));
    const zeroMatchStatus = statuses.find((el) =>
      el.textContent?.includes('No matching models found.'),
    );
    expect(zeroMatchStatus).toBeDefined();
    expect(listbox.contains(zeroMatchStatus!)).toBe(false);
  });

  it('renders non-truncated option sets with accurate set attributes and omits truncation status', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage();

    typeQuery('claude');

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(popupWrapper.hidden).toBe(false);

    const listboxChildren = Array.from(listbox.children);
    expect(listboxChildren).toHaveLength(3);
    for (const [index, child] of listboxChildren.entries()) {
      expect(child.getAttribute('role')).toBe('option');
      expect(child.getAttribute('aria-setsize')).toBe('3');
      expect(child.getAttribute('aria-posinset')).toBe(String(index + 1));
    }

    expect(popupWrapper.querySelector('[role="status"]')).toBeNull();

    pressKey('ArrowDown');
    expect(listboxChildren[0].getAttribute('aria-selected')).toBe('true');
    pressKey('Enter');

    expect(input.value).toBe('');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(target.textContent).toContain('Claude 3.5 Haiku');
  });

  it('keeps > 50 match truncation status outside #ai-model-options with valid option ownership and set counts', async () => {
    const { target, input, Event, typeQuery, pressKey } =
      await mountAiSettingsPage();

    typeQuery('gpt');

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(popupWrapper.hidden).toBe(false);
    expect(popupWrapper.classList.contains('flex')).toBe(true);

    // Every element inside role="listbox" must be role="option" (WAI-ARIA 1.2 listbox).
    const listboxChildren = Array.from(listbox.children);
    expect(listboxChildren).toHaveLength(50);
    expect(
      listboxChildren.every((el) => el.getAttribute('role') === 'option'),
    ).toBe(true);
    expect(listbox.querySelector('[role="status"]')).toBeNull();

    expect(listboxChildren[0].getAttribute('aria-setsize')).toBe('57');
    expect(listboxChildren[0].getAttribute('aria-posinset')).toBe('1');
    expect(listboxChildren[49].getAttribute('aria-setsize')).toBe('57');
    expect(listboxChildren[49].getAttribute('aria-posinset')).toBe('50');

    // Truncation footer is a sibling after #ai-model-options inside the outer wrapper.
    const statusFooter = listbox.nextElementSibling as HTMLElement | null;
    expect(statusFooter).not.toBeNull();
    expect(statusFooter?.parentElement).toBe(popupWrapper);
    expect(statusFooter?.getAttribute('role')).toBe('status');
    expect(statusFooter?.getAttribute('aria-live')).toBe('polite');
    expect(statusFooter?.getAttribute('aria-atomic')).toBe('true');
    expect(statusFooter?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Showing 50 of 57 matches — type to narrow',
    );

    // Mousedown on the truncation footer is canceled so focus stays on the combobox input.
    const mouseDownEvent = new Event('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    statusFooter!.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);

    // ArrowUp jumps to the 50th visible option (index 49) and ArrowDown wraps to index 0.
    pressKey('ArrowUp');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'ai-model-option-49',
    );
    expect(listboxChildren[49].getAttribute('aria-selected')).toBe('true');

    pressKey('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'ai-model-option-0',
    );
    expect(listboxChildren[0].getAttribute('aria-selected')).toBe('true');

    // Narrowing the query below 50 matches removes the truncation status and updates aria-setsize.
    typeQuery('gpt-model-5');
    expect(listbox.children).toHaveLength(8);
    expect(listbox.children[0].getAttribute('aria-setsize')).toBe('8');
    expect(listbox.nextElementSibling).toBeNull();
  });
});
