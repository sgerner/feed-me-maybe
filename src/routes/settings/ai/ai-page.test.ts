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
  (document as unknown as { cookie?: string }).cookie ??= '';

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
    options: {
      configResponse?: Record<string, unknown>;
      onPostConfig?: (
        body: Record<string, unknown>,
      ) => Record<string, unknown> | void;
    } = {},
  ) {
    const dom = installLinkedomDom();
    cleanupFns.push(() => dom.restore());

    let currentConfigResponse: Record<string, unknown> =
      options.configResponse ?? {
        aiEnabled: true,
        aiConfigured: false,
        configs: [],
      };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/ai/providers')) {
          return Response.json({ providers });
        }
        if (init?.method === 'POST' && url.includes('/api/ai/config')) {
          const parsedBody = init.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};
          const nextConfig = options.onPostConfig?.(parsedBody);
          if (nextConfig) {
            currentConfigResponse = nextConfig;
          } else if (parsedBody.clear) {
            currentConfigResponse = {
              aiEnabled: true,
              aiConfigured: false,
              configs: [],
            };
          }
          return Response.json({ success: true });
        }
        return Response.json(currentConfigResponse);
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
    const { target, mod, Event, input, typeQuery, pressKey } =
      await mountAiSettingsPage();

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

    const searchLabel = target.querySelector(
      'label[for="ai-model-search"]',
    ) as HTMLLabelElement | null;
    expect(searchLabel).not.toBeNull();
    expect(input.id).toBe('ai-model-search');

    pressKey('ArrowDown');
    expect(listboxChildren[0].getAttribute('aria-selected')).toBe('true');
    pressKey('Enter');

    expect(input.value).toBe('Claude 3.5 Haiku');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(target.textContent).toContain('Claude 3.5 Haiku');

    const politeStatus = target.querySelector(
      'p.sr-only[role="status"][aria-live="polite"]',
    );
    expect(politeStatus?.textContent?.trim()).toBe(
      'Selected Claude 3.5 Haiku (Anthropic).',
    );

    // Clearing an unsaved selection resets searchQuery immediately without confirmation.
    const clearTrigger = target.querySelector(
      'button[aria-label="Clear saved model configuration"]',
    ) as HTMLButtonElement | null;
    expect(clearTrigger).not.toBeNull();
    clearTrigger!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    expect(input.value).toBe('');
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

  it('populates searchQuery from saved models, exposes single aria-selected on configured models, and clears searchQuery when cleared', async () => {
    const { target, mod, input, Event, typeQuery, pressKey } =
      await mountAiSettingsPage(createProvidersFixture(), {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-1',
              provider_id: 'anthropic',
              model_id: 'claude-3-5-sonnet',
              custom_base_url: null,
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
      });

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    // Initial load populates the saved model's display name while keeping suggestions dismissed.
    expect(input.value).toBe('Claude 3.5 Sonnet');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);

    // Typing a matching query reopens suggestions and marks only the configured model aria-selected="true".
    typeQuery('claude');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const options = Array.from(listbox.children);
    expect(options).toHaveLength(3);
    expect(options.map((el) => el.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
    ]);

    // Arrow navigation moves single-select aria-selected="true" exclusively to activeModelIndex.
    pressKey('ArrowDown');
    expect(options.map((el) => el.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
      'false',
    ]);

    // Clearing the saved configuration resets input.value to empty.
    const clearTrigger = target.querySelector(
      'button[aria-label="Clear saved model configuration"]',
    ) as HTMLButtonElement | null;
    expect(clearTrigger).not.toBeNull();
    clearTrigger!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();

    const confirmButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Confirm clear',
    ) as HTMLButtonElement | undefined;
    expect(confirmButton).toBeDefined();
    confirmButton!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(input.value).toBe('');
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });

  it('falls back to effectiveModelId for saved custom models without announcing zero matches', async () => {
    const { target, input } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-custom',
              provider_id: 'openai',
              model_id: 'llama3.1:8b-local',
              custom_base_url: 'http://localhost:11434/v1',
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
      },
    );

    expect(input.value).toBe('llama3.1:8b-local');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(target.textContent).not.toContain('No matching models found.');
  });

  it('scopes stored-credential status and placeholders to the saved provider across provider switches', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-openai',
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: null,
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
      },
    );

    const storedNotice =
      'Credentials are stored securely. Leave blank to keep them unchanged.';
    expect(target.textContent).toContain(storedNotice);
    const openAiInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(openAiInput?.getAttribute('placeholder')).toBe(
      'Stored securely — leave blank to keep',
    );

    // Switch to unconfigured Anthropic provider: clears stored-credential notice and uses unconfigured placeholder.
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('Claude 3.5 Haiku');
    expect(target.textContent).not.toContain(storedNotice);
    const anthropicInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    expect(anthropicInput).not.toBeNull();
    expect(anthropicInput?.getAttribute('placeholder')).toBe('Enter value...');

    // Switch back to configured OpenAI provider: restores stored-credential notice and placeholder.
    typeQuery('gpt-model-02');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('GPT Model 02');
    expect(target.textContent).toContain(storedNotice);
    const restoredOpenAiInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(restoredOpenAiInput?.getAttribute('placeholder')).toBe(
      'Stored securely — leave blank to keep',
    );
  });

  it('binds aria-describedby for credential help and custom model help outside labels', async () => {
    const { target, typeQuery, pressKey } = await mountAiSettingsPage();

    // Select OpenAI (requiredEnvVars: [])
    typeQuery('gpt-model-01');
    pressKey('ArrowDown');
    pressKey('Enter');

    const apiKeyInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    const credentialHelp = target.querySelector('#ai-credential-help');
    expect(apiKeyInput?.getAttribute('aria-describedby')).toBe(
      'ai-credential-help',
    );
    expect(credentialHelp?.textContent).toContain(
      'Credentials are encrypted on this server.',
    );

    const customModelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement | null;
    const customModelLabel = target.querySelector(
      'label[for="ai-custom-model-id"]',
    );
    const customModelHelp = target.querySelector('#ai-custom-model-help');
    expect(customModelInput?.getAttribute('aria-describedby')).toBe(
      'ai-custom-model-help',
    );
    expect(customModelHelp?.tagName.toLowerCase()).toBe('p');
    expect(customModelHelp?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
      'Use this when your compatible endpoint serves a model that is not listed in the registry.',
    );
    expect(customModelLabel?.contains(customModelHelp!)).toBe(false);
    expect(customModelLabel?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Custom model ID (optional)',
    );

    // Switch to Anthropic (requiredEnvVars: ['ANTHROPIC_API_KEY'])
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const envVarInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    expect(envVarInput?.getAttribute('aria-describedby')).toBe(
      'ai-credential-help',
    );
    expect(target.querySelectorAll('#ai-credential-help')).toHaveLength(1);
  });

  it('clears cross-provider customBaseUrl while preserving combobox announcements and provider-scoped credential status, then restores on switch back', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, mod, Event, input, typeQuery, pressKey } =
      await mountAiSettingsPage(createProvidersFixture(), {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-openai-proxy',
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: 'https://proxy.example/v1',
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
          return {
            aiEnabled: true,
            aiConfigured: true,
            configs: [
              {
                id: 'cfg-anthropic',
                provider_id: String(body.providerId),
                model_id: String(body.modelId),
                custom_base_url: body.customBaseUrl
                  ? String(body.customBaseUrl)
                  : null,
                enabled: 1,
                has_api_key: true,
                model_available: true,
              },
            ],
          };
        },
      });

    const storedNotice =
      'Credentials are stored securely. Leave blank to keep them unchanged.';
    const customBaseUrlInput = () =>
      target.querySelector('#ai-custom-base-url') as HTMLInputElement | null;

    expect(input.value).toBe('GPT Model 01');
    expect(customBaseUrlInput()?.value).toBe('https://proxy.example/v1');
    expect(target.textContent).toContain(storedNotice);

    // Switch to Anthropic via combobox: clears customBaseUrl and stored notice, collapses listbox, announces selection.
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('Claude 3.5 Haiku');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(customBaseUrlInput()?.value).toBe('');
    expect(target.textContent).not.toContain(storedNotice);
    const politeStatus = target.querySelector(
      'p.sr-only[role="status"][aria-live="polite"]',
    );
    expect(politeStatus?.textContent?.trim()).toBe(
      'Selected Claude 3.5 Haiku (Anthropic).',
    );

    // Switch back to OpenAI: restores saved customBaseUrl and stored-credential notice.
    typeQuery('gpt-model-02');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('GPT Model 02');
    expect(customBaseUrlInput()?.value).toBe('https://proxy.example/v1');
    expect(target.textContent).toContain(storedNotice);

    // Switch to Anthropic again and save without editing customBaseUrl: posts empty customBaseUrl without confirmCustomBaseUrl.
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const anthropicCredentialInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    expect(anthropicCredentialInput).not.toBeNull();
    anthropicCredentialInput!.value = 'sk-ant-fresh';
    anthropicCredentialInput!.dispatchEvent(
      new Event('input', { bubbles: true }),
    );
    mod.flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Save Configuration'),
    ) as HTMLButtonElement | undefined;
    expect(saveButton).toBeDefined();
    saveButton!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(postedBodies).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-3-5-haiku',
        config: { ANTHROPIC_API_KEY: 'sk-ant-fresh' },
        customBaseUrl: '',
      },
    ]);
    expect(postedBodies[0]).not.toHaveProperty('confirmCustomBaseUrl');
  });

  it('shows optional loopback credential guidance without missing-key warnings and supports custom model IDs without customBaseUrl', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, mod, Event, input, typeQuery, pressKey } =
      await mountAiSettingsPage(createProvidersFixture(), {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-loopback-keyless',
              provider_id: 'openai',
              model_id: 'llama3.2:3b',
              custom_base_url: 'http://localhost:11434/v1',
              enabled: 1,
              has_api_key: false,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
          return {
            aiEnabled: true,
            aiConfigured: true,
            configs: [
              {
                id: 'cfg-saved-custom-model',
                provider_id: String(body.providerId),
                model_id: String(body.modelId),
                custom_base_url: body.customBaseUrl
                  ? String(body.customBaseUrl)
                  : null,
                enabled: 1,
                has_api_key: true,
                model_available: true,
              },
            ],
          };
        },
      });

    // 1. Keyless loopback config renders optional placeholder + loopback help text without missing-credential warning.
    expect(input.value).toBe('llama3.2:3b');
    expect(target.textContent).not.toContain(
      'Add new credentials below and save again',
    );
    const openAiCredInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(openAiCredInput?.getAttribute('placeholder')).toBe(
      'Optional for loopback endpoints',
    );
    expect(
      target
        .querySelector('#ai-credential-help')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toContain(
      'loopback endpoints (localhost, 127.0.0.1, ::1) may omit API keys, while public endpoints require a key.',
    );

    // 2. Switch to Anthropic catalog model (clears cross-provider loopback URL), then enter a custom model ID with blank customBaseUrl.
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('ArrowDown');
    pressKey('Enter');
    expect(input.value).toBe('Claude 3.5 Sonnet');

    const customBaseUrlInput = target.querySelector(
      '#ai-custom-base-url',
    ) as HTMLInputElement | null;
    expect(customBaseUrlInput?.value).toBe('');

    const customModelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement | null;
    expect(customModelInput).not.toBeNull();
    customModelInput!.value = 'claude-3-7-sonnet-preview';
    customModelInput!.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    // Filtering catalog options while customModelId is active marks none of the catalog options aria-selected="true".
    expect(input.value).toBe('Claude 3.5 Sonnet');
    typeQuery('claude');
    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const optionSelectedStates = Array.from(listbox.children).map((el) =>
      el.getAttribute('aria-selected'),
    );
    expect(optionSelectedStates).toEqual(['false', 'false', 'false']);
    pressKey('Escape');

    const anthropicCredInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    anthropicCredInput!.value = 'sk-ant-custom-model';
    anthropicCredInput!.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Save Configuration'),
    ) as HTMLButtonElement | undefined;
    saveButton!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(postedBodies).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-3-7-sonnet-preview',
        config: { ANTHROPIC_API_KEY: 'sk-ant-custom-model' },
        customBaseUrl: '',
      },
    ]);
    expect(input.value).toBe('claude-3-7-sonnet-preview');
  });

  it('restores inactive provider credentials and customBaseUrl from savedProviders when switching back', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, mod, Event, input, typeQuery, pressKey } =
      await mountAiSettingsPage(createProvidersFixture(), {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-openai-active',
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: 'https://openai-proxy.example/v1',
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
          savedProviders: [
            {
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: 'https://openai-proxy.example/v1',
              enabled: 1,
              has_api_key: true,
            },
            {
              provider_id: 'anthropic',
              model_id: 'claude-3-5-sonnet',
              custom_base_url: 'https://anthropic-proxy.example/v1',
              enabled: 0,
              has_api_key: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
          return {
            aiEnabled: true,
            aiConfigured: true,
            configs: [
              {
                id: 'cfg-anthropic-active',
                provider_id: String(body.providerId),
                model_id: String(body.modelId),
                custom_base_url: body.customBaseUrl
                  ? String(body.customBaseUrl)
                  : null,
                enabled: 1,
                has_api_key: true,
                model_available: true,
              },
            ],
            savedProviders: [
              {
                provider_id: 'openai',
                model_id: 'gpt-model-01',
                custom_base_url: 'https://openai-proxy.example/v1',
                enabled: 0,
                has_api_key: true,
              },
              {
                provider_id: 'anthropic',
                model_id: String(body.modelId),
                custom_base_url: body.customBaseUrl
                  ? String(body.customBaseUrl)
                  : null,
                enabled: 1,
                has_api_key: true,
              },
            ],
          };
        },
      });

    const storedNotice =
      'Credentials are stored securely. Leave blank to keep them unchanged.';
    const customBaseUrlInput = () =>
      target.querySelector('#ai-custom-base-url') as HTMLInputElement | null;

    expect(input.value).toBe('GPT Model 01');
    expect(customBaseUrlInput()?.value).toBe('https://openai-proxy.example/v1');
    expect(target.textContent).toContain(storedNotice);

    // Switch to previously saved inactive Anthropic provider: restores Anthropic's saved customBaseUrl and stored credential notice.
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('Claude 3.5 Sonnet');
    expect(customBaseUrlInput()?.value).toBe(
      'https://anthropic-proxy.example/v1',
    );
    expect(target.textContent).toContain(storedNotice);

    // Saving Anthropic with blank credential input posts config: {} and preserves Anthropic's saved customBaseUrl.
    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('Save Configuration'),
    ) as HTMLButtonElement | undefined;
    saveButton!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(postedBodies).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-3-5-sonnet',
        config: {},
        customBaseUrl: 'https://anthropic-proxy.example/v1',
      },
    ]);
  });
});
