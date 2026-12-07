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
      providersResponse?: () => Response | Promise<Response>;
      onPostConfig?: (
        body: Record<string, unknown>,
      ) => Record<string, unknown> | void;
      onPostTest?: (
        body: Record<string, unknown>,
      ) => Response | Promise<Response> | Record<string, unknown>;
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
          if (options.providersResponse) {
            return await options.providersResponse();
          }
          return Response.json({ providers });
        }
        if (init?.method === 'POST' && url.includes('/api/ai/test')) {
          const parsedBody = init.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};
          const outcome = await options.onPostTest?.(parsedBody);
          if (outcome instanceof Response) {
            return outcome;
          }
          return Response.json(
            outcome ?? {
              ok: true,
              status: 200,
              durationMs: 42,
              model: String(parsedBody.modelId ?? 'test-model'),
              error: null,
            },
          );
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

  it('isolates customBaseUrl across provider switches, restores savedCustomBaseUrl when returning, and sends confirmCustomBaseUrl when edited', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, mod, Event, typeQuery, pressKey } =
      await mountAiSettingsPage(createProvidersFixture(), {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-openai-gw',
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: 'https://openai-gateway.example/v1',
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
                id: 'cfg-updated',
                provider_id: body.providerId,
                model_id: body.modelId,
                custom_base_url:
                  typeof body.customBaseUrl === 'string' && body.customBaseUrl
                    ? body.customBaseUrl
                    : null,
                enabled: 1,
                has_api_key: true,
                model_available: true,
              },
            ],
          };
        },
      });

    const getCustomBaseInput = () =>
      Array.from(target.querySelectorAll('input[type="url"]'))[0] as
        HTMLInputElement | undefined;
    expect(getCustomBaseInput()?.value).toBe(
      'https://openai-gateway.example/v1',
    );

    // Switch to Anthropic: clears OpenAI's custom_base_url so it does not bleed across providers
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');
    expect(getCustomBaseInput()?.value).toBe('');

    // Switch back to OpenAI: restores OpenAI's saved custom_base_url
    typeQuery('gpt-model-02');
    pressKey('ArrowDown');
    pressKey('Enter');
    expect(getCustomBaseInput()?.value).toBe(
      'https://openai-gateway.example/v1',
    );

    // Switch to Anthropic again, enter credential + new custom URL, and save -> sends confirmCustomBaseUrl: true
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const envInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement;
    envInput.value = 'sk-ant-123';
    envInput.dispatchEvent(new Event('input', { bubbles: true }));

    const urlInput = getCustomBaseInput()!;
    urlInput.value = 'https://anthropic-proxy.example/v1';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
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
        config: { ANTHROPIC_API_KEY: 'sk-ant-123' },
        customBaseUrl: 'https://anthropic-proxy.example/v1',
        confirmCustomBaseUrl: true,
      },
    ]);
  });

  it('shows optional credential placeholders for loopback endpoints across API-key and env-var providers without missing-key warnings', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, mod, Event, typeQuery, pressKey } =
      await mountAiSettingsPage(createProvidersFixture(), {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-loopback-keyless',
              provider_id: 'openai',
              model_id: 'llama3.2:latest',
              custom_base_url: 'http://127.0.0.1:11434/v1',
              enabled: 1,
              has_api_key: false,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
        },
      });

    // Keyless loopback config shows optional placeholder and does NOT warn about missing stored credentials
    expect(target.textContent).not.toContain(
      'Stored credentials could not be read',
    );
    const openAiCredInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(openAiCredInput?.getAttribute('placeholder')).toBe(
      'Optional for loopback endpoints',
    );

    // Switching to Anthropic and typing a loopback URL updates env-var placeholder to Optional for loopback endpoints and saves without a key
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const anthropicCredInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement;
    expect(anthropicCredInput.getAttribute('placeholder')).toBe(
      'Enter value...',
    );

    const urlInput = target.querySelector(
      'input[type="url"]',
    ) as HTMLInputElement;
    urlInput.value = 'http://localhost:11434/v1';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    expect(anthropicCredInput.getAttribute('placeholder')).toBe(
      'Optional for loopback endpoints',
    );

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(postedBodies).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-3-5-haiku',
        config: {},
        customBaseUrl: 'http://localhost:11434/v1',
        confirmCustomBaseUrl: true,
      },
    ]);
  });

  it('supports custom model overrides without customBaseUrl and clears custom model input cleanly', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, mod, input, Event } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-custom-no-url',
              provider_id: 'openai',
              model_id: 'ft:gpt-4o-mini:acme:1',
              custom_base_url: null,
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
        },
      },
    );

    const customModelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement;
    expect(input.value).toBe('ft:gpt-4o-mini:acme:1');
    expect(customModelInput.value).toBe('ft:gpt-4o-mini:acme:1');

    // Editing custom model ID to a different unlisted model while customBaseUrl remains empty submits the new custom model ID
    customModelInput.value = 'ft:gpt-4o-mini:acme:2';
    customModelInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(postedBodies[0]).toEqual({
      providerId: 'openai',
      modelId: 'ft:gpt-4o-mini:acme:2',
      config: {},
      customBaseUrl: '',
    });
  });

  it('opens custom endpoint setup immediately during registry outage, renders neutral branding without cloud logos or docs links, probes Test Connection, and reports paused state on save', async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    const testedBodies: Array<Record<string, unknown>> = [];
    let testCallCount = 0;

    const { target, mod, Event } = await mountAiSettingsPage([], {
      providersResponse: () =>
        Response.json({
          providers: [
            {
              id: 'custom',
              name: 'Custom OpenAI-Compatible',
              baseUrl: '',
              requiredEnvVars: [],
              models: [],
            },
          ],
          degraded: true,
          error: 'Failed to fetch models.dev',
        }),
      configResponse: {
        aiEnabled: false,
        aiConfigured: false,
        configs: [],
      },
      onPostTest(body) {
        testedBodies.push(body);
        testCallCount += 1;
        if (testCallCount === 1) {
          return {
            ok: false,
            status: 401,
            durationMs: 18,
            model: null,
            error: 'AI provider returned HTTP 401: [REDACTED]',
          };
        }
        return {
          ok: true,
          status: 200,
          durationMs: 37,
          model: 'llama3.2:3b-instruct-q4_K_M',
          error: null,
        };
      },
      onPostConfig(body) {
        savedBodies.push(body);
        return {
          aiEnabled: false,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-custom-saved',
              provider_id: 'custom',
              model_id: body.modelId,
              custom_base_url: body.customBaseUrl,
              enabled: 1,
              has_api_key: false,
              model_available: true,
            },
          ],
        };
      },
    });

    // Registry error alert is displayed while custom endpoint action stays available
    expect(target.textContent).toContain(
      'Could not load the model registry. Try again.',
    );
    const customBtn = target.querySelector(
      '#ai-use-custom-endpoint',
    ) as HTMLButtonElement | null;
    expect(customBtn).not.toBeNull();
    customBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();

    // Neutral branding: no models.dev logo image and no cloud docs link
    expect(target.querySelector('img[src*="models.dev/logos"]')).toBeNull();
    expect(
      Array.from(target.querySelectorAll('a')).some((a) =>
        a.textContent?.includes('View Documentation'),
      ),
    ).toBe(false);

    const baseUrlInput = target.querySelector(
      '#ai-custom-base-url',
    ) as HTMLInputElement;
    const modelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement;
    expect(baseUrlInput).not.toBeNull();
    expect(modelInput).not.toBeNull();

    baseUrlInput.value = 'http://localhost:11434/v1';
    baseUrlInput.dispatchEvent(new Event('input', { bubbles: true }));
    modelInput.value = 'llama3.2:latest';
    modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    // First Test Connection call -> renders redacted HTTP 401 failure alert
    const testBtn = target.querySelector(
      '#ai-test-connection',
    ) as HTMLButtonElement;
    expect(testBtn).not.toBeNull();
    testBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    const failBanner = target.querySelector('#ai-test-result');
    expect(failBanner?.getAttribute('role')).toBe('alert');
    expect(failBanner?.textContent).toContain('HTTP 401');
    expect(failBanner?.textContent).toContain('[REDACTED]');

    // Second Test Connection call -> renders latency and resolved model status
    testBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    const okBanner = target.querySelector('#ai-test-result');
    expect(okBanner?.getAttribute('role')).toBe('status');
    expect(okBanner?.textContent).toContain('37 ms');
    expect(okBanner?.textContent).toContain('llama3.2:3b-instruct-q4_K_M');
    expect(testedBodies[1]).toEqual({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://localhost:11434/v1',
      confirmCustomBaseUrl: true,
    });

    // Saving while aiEnabled is false explicitly warns that background AI processing remains paused
    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(savedBodies).toEqual([
      {
        providerId: 'custom',
        modelId: 'llama3.2:latest',
        config: {},
        customBaseUrl: 'http://localhost:11434/v1',
        confirmCustomBaseUrl: true,
      },
    ]);
    expect(target.textContent).toContain(
      'Configuration saved. Background AI processing remains paused until you enable it above.',
    );
    expect(target.querySelector('img[src*="models.dev/logos"]')).toBeNull();
  });

  it('reports active background AI processing when saving with aiEnabled true', async () => {
    const { target, mod, Event } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: false,
          configs: [],
        },
        onPostConfig(body) {
          return {
            aiEnabled: true,
            aiConfigured: true,
            configs: [
              {
                id: 'cfg-active',
                provider_id: body.providerId,
                model_id: body.modelId,
                custom_base_url: body.customBaseUrl,
                enabled: 1,
                has_api_key: false,
                model_available: true,
              },
            ],
          };
        },
      },
    );

    const customBtn = target.querySelector(
      '#ai-use-custom-endpoint',
    ) as HTMLButtonElement;
    customBtn.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();

    const baseUrlInput = target.querySelector(
      '#ai-custom-base-url',
    ) as HTMLInputElement;
    const modelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement;
    baseUrlInput.value = 'http://127.0.0.1:11434/v1';
    baseUrlInput.dispatchEvent(new Event('input', { bubbles: true }));
    modelInput.value = 'qwen2.5:7b';
    modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    mod.flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    mod.flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    mod.flushSync();

    expect(target.textContent).toContain(
      'Configuration saved. Background AI processing is active.',
    );
  });
});
