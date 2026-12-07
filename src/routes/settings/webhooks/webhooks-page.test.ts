import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { compile, preprocess } from 'svelte/compiler';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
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

interface WebhookFixture {
  id: string;
  name: string;
  url: string;
  has_secret: boolean | number;
  secret_unreadable?: boolean;
  last_error_at?: number | null;
  events: string[];
  enabled: boolean;
  last_error: string | null;
}

interface SvelteClientApi {
  mount: (
    component: unknown,
    options: { target: Element; props?: Record<string, unknown> },
  ) => Record<string, unknown>;
  unmount: (component: Record<string, unknown>) => Promise<void> | void;
  flushSync: (fn?: () => void) => void;
  tick: () => Promise<void>;
  settled: () => Promise<void>;
}

const mockFetchWithCsrf = vi.fn();
const mockRefreshAll = vi.fn(async () => undefined);
const mockAddToast = vi.fn();

let domDocument: Document;
let domWindow: Window & typeof globalThis;
let focusedElement: Element | null = null;
let compiledWarnings: unknown[] = [];
let compiledCss = '';
let svelteClient: SvelteClientApi;
let svelteInternal: { proxy: <T>(value: T) => T };
let WebhooksPage: unknown;
let mountedInstance: Record<string, unknown> | null = null;
let tempDir = '';

declare global {
  var __webhooksPageTestMocks:
    | {
        fetchWithCsrf: typeof mockFetchWithCsrf;
        refreshAll: typeof mockRefreshAll;
        addToast: typeof mockAddToast;
      }
    | undefined;
}

function createFixtures(): WebhookFixture[] {
  return [
    {
      id: 'hook-1',
      name: 'Research Sync',
      url: 'https://example.com/webhooks/research',
      has_secret: true,
      events: ['article.saved'],
      enabled: true,
      last_error: null,
    },
    {
      id: 'hook-2',
      name: 'Read Tracker',
      url: 'https://example.com/webhooks/read',
      has_secret: false,
      events: ['article.read', 'article.thumbs_up'],
      enabled: true,
      last_error: null,
    },
  ];
}

const DOM_GLOBAL_KEYS = [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLAudioElement',
  'HTMLButtonElement',
  'HTMLDivElement',
  'HTMLFormElement',
  'HTMLImageElement',
  'HTMLInputElement',
  'HTMLMediaElement',
  'HTMLOptGroupElement',
  'HTMLOptionElement',
  'HTMLScriptElement',
  'HTMLSelectElement',
  'HTMLSourceElement',
  'HTMLStyleElement',
  'HTMLTemplateElement',
  'HTMLTextAreaElement',
  'HTMLVideoElement',
  'SVGGElement',
  'MutationObserver',
  'Text',
  'Comment',
  'DocumentFragment',
  'Event',
  'CustomEvent',
] as const;

let domFallbackElementClass: typeof HTMLElement;

function stubDomGlobals(): void {
  const winRecord = domWindow as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBAL_KEYS) {
    vi.stubGlobal(key, winRecord[key] ?? domFallbackElementClass);
  }

  if (typeof globalThis.requestAnimationFrame !== 'function') {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  }
}

beforeAll(async () => {
  const parsed = parseHTML(
    '<!doctype html><html><head></head><body></body></html>',
  );
  domWindow = parsed.window as unknown as Window & typeof globalThis;
  domDocument = parsed.document as unknown as Document;

  const winRecord = domWindow as unknown as Record<string, unknown>;
  const BaseHtmlElement = winRecord.HTMLElement as typeof HTMLElement;
  domFallbackElementClass = class extends BaseHtmlElement {};
  stubDomGlobals();

  // LinkeDOM invokes bubbling listeners with `this === event.target` instead of
  // the registered EventTarget, breaking Svelte 5's `handle_event_propagation`.
  const patchEventTarget = (proto: EventTarget) => {
    const origAdd = proto.addEventListener;
    const origRemove = proto.removeEventListener;
    const perTargetListeners = new WeakMap<
      EventTarget,
      WeakMap<EventListenerOrEventListenerObject, EventListener>
    >();
    proto.addEventListener = function (type, listener, options) {
      if (!listener) return;
      let targetMap = perTargetListeners.get(this);
      if (!targetMap) {
        targetMap = new WeakMap();
        perTargetListeners.set(this, targetMap);
      }
      let wrapped = targetMap.get(listener);
      if (!wrapped) {
        wrapped = (ev: Event) => {
          if (typeof listener === 'function') {
            return listener.call(this, ev);
          }
          return listener.handleEvent.call(listener, ev);
        };
        targetMap.set(listener, wrapped);
      }
      return origAdd.call(this, type, wrapped, options);
    };
    proto.removeEventListener = function (type, listener, options) {
      if (!listener) return;
      const wrapped =
        perTargetListeners.get(this)?.get(listener) ??
        (listener as EventListener);
      return origRemove.call(this, type, wrapped, options);
    };
  };
  patchEventTarget(
    Object.getPrototypeOf(
      (winRecord.Node as { prototype: object }).prototype,
    ) as EventTarget,
  );

  const nodeProto = (winRecord.Node as { prototype: object }).prototype;
  const findSubclassGetter = (instance: object, prop: string) => {
    let proto = Object.getPrototypeOf(instance);
    while (proto && proto !== nodeProto) {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (desc?.get) return desc.get;
      proto = Object.getPrototypeOf(proto);
    }
    return null;
  };
  for (const prop of ['firstChild', 'nextSibling'] as const) {
    const baseGetter = Object.getOwnPropertyDescriptor(nodeProto, prop)?.get;
    if (baseGetter) {
      Object.defineProperty(nodeProto, prop, {
        configurable: true,
        get() {
          const getter = findSubclassGetter(this, prop);
          return getter ? getter.call(this) : baseGetter.call(this);
        },
      });
    }
  }

  const htmlProto = (
    winRecord.HTMLElement as {
      prototype: { focus?: () => void; blur?: () => void };
    }
  ).prototype;
  const setFocusedElement = (element: Element | null) => {
    focusedElement = element;
  };
  // Simulate native browser behavior (WCAG Failure F55): setting native `disabled`
  // on the currently focused element immediately blurs focus to BODY.
  const elementProto = (winRecord.Element as typeof Element).prototype;
  const origSetAttribute = elementProto.setAttribute;
  elementProto.setAttribute = function (
    this: Element,
    name: string,
    value: string,
  ) {
    origSetAttribute.call(this, name, value);
    if (name.toLowerCase() === 'disabled' && focusedElement === this) {
      focusedElement = null;
    }
  };
  const disabledDescriptor: PropertyDescriptor = {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute('disabled');
    },
    set(this: Element, value: boolean) {
      if (value) {
        this.setAttribute('disabled', '');
      } else {
        this.removeAttribute('disabled');
      }
    },
  };
  for (const ctorName of [
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
  ] as const) {
    const ctor = winRecord[ctorName] as { prototype?: object } | undefined;
    if (ctor?.prototype) {
      Object.defineProperty(ctor.prototype, 'disabled', disabledDescriptor);
    }
  }
  const selectProto = (
    winRecord.HTMLSelectElement as { prototype?: object } | undefined
  )?.prototype;
  if (selectProto) {
    const origValueGetter = Object.getOwnPropertyDescriptor(
      selectProto,
      'value',
    )?.get;
    Object.defineProperty(selectProto, 'value', {
      configurable: true,
      get(this: HTMLSelectElement) {
        return (
          this.getAttribute('value') ??
          (origValueGetter ? String(origValueGetter.call(this) ?? '') : '')
        );
      },
      set(this: HTMLSelectElement, next: string) {
        const str = String(next ?? '');
        this.setAttribute('value', str);
        for (const opt of Array.from(this.querySelectorAll('option'))) {
          opt.selected = opt.value === str;
        }
      },
    });
  }
  htmlProto.focus = function (this: Element) {
    if (!domDocument.contains(this)) return;
    if (this.hasAttribute('disabled')) return;
    setFocusedElement(this);
  };
  htmlProto.blur = function (this: Element) {
    if (focusedElement === this) {
      focusedElement = null;
    }
  };
  Object.defineProperty(domDocument, 'activeElement', {
    configurable: true,
    get() {
      if (
        focusedElement &&
        !focusedElement.hasAttribute('disabled') &&
        domDocument.contains(focusedElement)
      ) {
        return focusedElement;
      }
      return domDocument.body;
    },
  });

  globalThis.__webhooksPageTestMocks = {
    fetchWithCsrf: mockFetchWithCsrf,
    refreshAll: mockRefreshAll,
    addToast: mockAddToast,
  };
  const selectedState = new WeakMap<HTMLOptionElement, boolean>();
  const optionProto = Object.getPrototypeOf(
    domDocument.createElement('option'),
  ) as HTMLOptionElement;
  Object.defineProperty(optionProto, 'selected', {
    configurable: true,
    get(this: HTMLOptionElement) {
      return selectedState.get(this) ?? this.hasAttribute('selected');
    },
    set(this: HTMLOptionElement, next: boolean) {
      const flag = Boolean(next);
      const parentSelect = this.closest('select') as HTMLSelectElement | null;
      if (flag && parentSelect && !parentSelect.multiple) {
        for (const sibling of Array.from(
          parentSelect.querySelectorAll('option'),
        ) as HTMLOptionElement[]) {
          selectedState.set(sibling, sibling === this);
        }
      } else {
        selectedState.set(this, flag);
      }
    },
  });
  Object.defineProperty(optionProto, 'value', {
    configurable: true,
    get(this: HTMLOptionElement & { __value?: string }) {
      return (
        this.__value ?? this.getAttribute('value') ?? this.textContent ?? ''
      );
    },
    set(this: HTMLOptionElement, next: string) {
      this.setAttribute('value', String(next));
    },
  });

  const selectElementProto = Object.getPrototypeOf(
    domDocument.createElement('select'),
  ) as HTMLSelectElement;
  Object.defineProperty(selectElementProto, 'options', {
    configurable: true,
    get(this: HTMLSelectElement) {
      return Array.from(this.querySelectorAll('option'));
    },
  });
  Object.defineProperty(selectElementProto, 'value', {
    configurable: true,
    get(this: HTMLSelectElement) {
      const options = Array.from(
        this.querySelectorAll('option'),
      ) as HTMLOptionElement[];
      const selected =
        options.find((opt) => opt.selected) ?? options[0] ?? null;
      return selected ? selected.value : '';
    },
    set(this: HTMLSelectElement, next: string) {
      for (const opt of Array.from(
        this.querySelectorAll('option'),
      ) as HTMLOptionElement[]) {
        opt.selected = opt.value === String(next);
      }
    },
  });

  const repoRoot = process.cwd();
  const svelteClientUrl = pathToFileURL(
    path.join(repoRoot, 'node_modules/svelte/src/index-client.js'),
  ).href;
  const svelteInternalClientUrl = pathToFileURL(
    path.join(repoRoot, 'node_modules/svelte/src/internal/client/index.js'),
  ).href;
  const svelteInitOpsUrl = pathToFileURL(
    path.join(repoRoot, 'node_modules/svelte/src/internal/init-operations.js'),
  ).href;
  const svelteDiscloseUrl = pathToFileURL(
    path.join(repoRoot, 'node_modules/svelte/src/internal/disclose-version.js'),
  ).href;
  const focusModuleUrl = pathToFileURL(
    path.join(repoRoot, 'src/lib/utils/focus.ts'),
  ).href;

  await import(svelteInitOpsUrl);
  await import(svelteDiscloseUrl);
  svelteInternal = (await import(svelteInternalClientUrl)) as unknown as {
    proxy: <T>(value: T) => T;
  };
  svelteClient = (await import(svelteClientUrl)) as unknown as SvelteClientApi;

  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webhooks-page-test-'));
  const stubsPath = path.join(tempDir, 'stubs.mjs');
  fs.writeFileSync(
    stubsPath,
    [
      'export const fly = () => ({ duration: 0 });',
      'export const refreshAll = (...args) => globalThis.__webhooksPageTestMocks.refreshAll(...args);',
      'export const addToast = (...args) => globalThis.__webhooksPageTestMocks.addToast(...args);',
      'export const fetchWithCsrf = (...args) => globalThis.__webhooksPageTestMocks.fetchWithCsrf(...args);',
    ].join('\n'),
    'utf8',
  );
  const stubsUrl = pathToFileURL(stubsPath).href;

  const compileComponentToMjs = async (
    relPath: string,
    outFile: string,
    extraRewrites: Record<string, string> = {},
    captureMetadata = false,
  ) => {
    const fullPath = path.join(repoRoot, relPath);
    const rawSource = fs.readFileSync(fullPath, 'utf8');
    const preprocessed = await preprocess(rawSource, vitePreprocess(), {
      filename: fullPath,
    });
    const compiled = compile(preprocessed.code, {
      generate: 'client',
      filename: fullPath,
      css: 'external',
    });
    if (captureMetadata) {
      compiledWarnings = compiled.warnings;
      compiledCss = compiled.css?.code ?? '';
    }
    let rewrittenCode = compiled.js.code
      .replace(
        /from\s+['"]svelte\/internal\/init-operations['"]/g,
        `from ${JSON.stringify(svelteInitOpsUrl)}`,
      )
      .replace(
        /import\s+['"]svelte\/internal\/init-operations['"]/g,
        `import ${JSON.stringify(svelteInitOpsUrl)}`,
      )
      .replace(
        /import\s+['"]svelte\/internal\/disclose-version['"]/g,
        `import ${JSON.stringify(svelteDiscloseUrl)}`,
      )
      .replace(
        /from\s+['"]svelte\/internal\/client['"]/g,
        `from ${JSON.stringify(svelteInternalClientUrl)}`,
      )
      .replace(
        /from\s+['"]svelte['"]/g,
        `from ${JSON.stringify(svelteClientUrl)}`,
      )
      .replace(
        /from\s+['"]svelte\/transition['"]/g,
        `from ${JSON.stringify(stubsUrl)}`,
      )
      .replace(
        /from\s+['"]\$app\/navigation['"]/g,
        `from ${JSON.stringify(stubsUrl)}`,
      )
      .replace(
        /from\s+['"]#lib\/stores\/toast\.svelte\.ts['"]/g,
        `from ${JSON.stringify(stubsUrl)}`,
      )
      .replace(
        /from\s+['"]#lib\/client\/csrf\.ts['"]/g,
        `from ${JSON.stringify(stubsUrl)}`,
      )
      .replace(
        /from\s+['"]#lib\/utils\/focus\.ts['"]/g,
        `from ${JSON.stringify(focusModuleUrl)}`,
      );
    for (const [specifier, targetUrl] of Object.entries(extraRewrites)) {
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      rewrittenCode = rewrittenCode.replace(
        new RegExp(`from\\s+['"]${escaped}['"]`, 'g'),
        `from ${JSON.stringify(targetUrl)}`,
      );
    }
    const compiledPath = path.join(tempDir, outFile);
    fs.writeFileSync(compiledPath, rewrittenCode, 'utf8');
    return pathToFileURL(compiledPath).href;
  };

  const spinnerButtonUrl = await compileComponentToMjs(
    'src/lib/components/SpinnerButton.svelte',
    'SpinnerButton.mjs',
  );
  const webhooksPageUrl = await compileComponentToMjs(
    'src/routes/settings/webhooks/+page.svelte',
    'WebhooksPage.mjs',
    {
      '#lib/components/SpinnerButton.svelte': spinnerButtonUrl,
    },
    true,
  );
  const mod = (await import(webhooksPageUrl)) as {
    default: unknown;
  };
  WebhooksPage = mod.default;
});

afterAll(() => {
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
  globalThis.__webhooksPageTestMocks = undefined;
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchWithCsrf.mockReset();
  stubDomGlobals();
  mockRefreshAll.mockImplementation(async () => undefined);
  focusedElement = null;
  domDocument.body.innerHTML = '';
});

afterEach(async () => {
  if (mountedInstance) {
    if (typeof globalThis.document === 'undefined') {
      stubDomGlobals();
    }
    await svelteClient.unmount(mountedInstance);
    mountedInstance = null;
  }
  focusedElement = null;
  domDocument.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function renderPage(webhooks: WebhookFixture[] = createFixtures()) {
  const target = domDocument.createElement('div');
  domDocument.body.appendChild(target);
  const props = svelteInternal.proxy({
    data: { webhooks },
  });
  mountedInstance = svelteClient.mount(WebhooksPage, { target, props });
  svelteClient.flushSync();
  return { target, props };
}

async function flushUi() {
  svelteClient.flushSync();
  for (let i = 0; i < 10; i += 1) {
    await svelteClient.tick();
    await Promise.resolve();
  }
  await svelteClient.settled();
  svelteClient.flushSync();
}

function clickElement(element: Element) {
  element.dispatchEvent(
    new domWindow.Event('click', { bubbles: true, cancelable: true }),
  );
  svelteClient.flushSync();
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
  input.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
  svelteClient.flushSync();
}

function toggleCheckbox(checkbox: HTMLInputElement, checked: boolean) {
  checkbox.checked = checked;
  checkbox.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
  svelteClient.flushSync();
}

function setSelectValue(select: HTMLSelectElement, value: string) {
  select.value = value;
  select.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
  svelteClient.flushSync();
}

function pressEscape(target: EventTarget) {
  const event = Object.assign(
    new domWindow.Event('keydown', { bubbles: true, cancelable: true }),
    { key: 'Escape' },
  );
  target.dispatchEvent(event);
  return event;
}

function getEditFormInputs(form: HTMLElement) {
  const nameInput = form.querySelector(
    'input[type="text"]',
  ) as HTMLInputElement;
  const urlInput = form.querySelector('input[type="url"]') as HTMLInputElement;
  const secretInput = form.querySelector(
    'input[type="password"]',
  ) as HTMLInputElement;
  const checkboxes = Array.from(
    form.querySelectorAll('input[type="checkbox"]'),
  ) as HTMLInputElement[];
  return { nameInput, urlInput, secretInput, checkboxes };
}

describe('settings webhooks page disclosure and focus management', () => {
  it('compiles cleanly and wires aria-expanded, aria-controls, form region label, and name input id', async () => {
    expect(compiledWarnings).toEqual([]);
    expect(compiledCss).not.toContain('.glass-input');
    expect(compiledCss).not.toContain('rgba(var(--color-primary-500)');
    expect(compiledCss).toMatch(/code[^{]*\{[^}]*font-family:\s*ui-monospace/s);
    renderPage();

    const trigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    const trigger2 = domDocument.getElementById(
      'webhook-edit-trigger-hook-2',
    ) as HTMLButtonElement;

    expect(trigger1).toBeTruthy();
    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(trigger1.getAttribute('aria-controls')).toBe(
      'webhook-edit-form-hook-1',
    );
    expect(trigger1.getAttribute('aria-label')).toBe(
      'Edit webhook Research Sync',
    );
    expect(trigger2.getAttribute('aria-expanded')).toBe('false');
    expect(trigger2.getAttribute('aria-controls')).toBe(
      'webhook-edit-form-hook-2',
    );
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();

    trigger1.focus();
    clickElement(trigger1);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('true');
    expect(trigger2.getAttribute('aria-expanded')).toBe('false');

    const form1 = domDocument.getElementById(
      'webhook-edit-form-hook-1',
    ) as HTMLFormElement;
    expect(form1).toBeTruthy();
    expect(form1.getAttribute('aria-label')).toBe('Edit webhook Research Sync');

    const nameInput = domDocument.getElementById(
      'edit-hook-name-hook-1',
    ) as HTMLInputElement;
    expect(nameInput).toBeTruthy();
    expect(domDocument.activeElement).toBe(nameInput);
  });

  it('toggles collapse via Edit while preserving all four edited draft fields', async () => {
    renderPage();

    const trigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    trigger1.focus();
    clickElement(trigger1);
    await flushUi();

    const form1 = domDocument.getElementById(
      'webhook-edit-form-hook-1',
    ) as HTMLElement;
    const { nameInput, urlInput, secretInput, checkboxes } =
      getEditFormInputs(form1);

    setInputValue(nameInput, 'Draft Research Hook');
    setInputValue(urlInput, 'https://draft.example.com/hook-1');
    setInputValue(secretInput, 'rotated-secret-123');
    const ingestedCheckbox = checkboxes.find(
      (cb) => cb.value === 'article.ingested',
    )!;
    toggleCheckbox(ingestedCheckbox, true);

    // Re-clicking Edit collapses the disclosure and returns focus to trigger
    clickElement(trigger1);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();
    expect(domDocument.activeElement).toBe(trigger1);

    // Re-opening Edit restores all four edited draft fields and focuses Name
    clickElement(trigger1);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('true');
    const reopenedForm = domDocument.getElementById(
      'webhook-edit-form-hook-1',
    ) as HTMLElement;
    const reopened = getEditFormInputs(reopenedForm);

    expect(domDocument.activeElement).toBe(reopened.nameInput);
    expect(reopened.nameInput.value).toBe('Draft Research Hook');
    expect(reopened.urlInput.value).toBe('https://draft.example.com/hook-1');
    expect(reopened.secretInput.value).toBe('rotated-secret-123');
    expect(
      reopened.checkboxes.filter((cb) => cb.checked).map((cb) => cb.value),
    ).toEqual(['article.saved', 'article.ingested']);
  });

  it('caches drafts per row across switches and resets only the cancelled row on Cancel', async () => {
    renderPage();

    const trigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    const trigger2 = domDocument.getElementById(
      'webhook-edit-trigger-hook-2',
    ) as HTMLButtonElement;

    // Edit hook-1
    clickElement(trigger1);
    await flushUi();
    const inputs1 = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-1')!,
    );
    setInputValue(inputs1.nameInput, 'Unsaved Hook 1');
    setInputValue(inputs1.urlInput, 'https://example.com/unsaved-1');
    setInputValue(inputs1.secretInput, 'secret-one');

    // Switch directly to hook-2
    clickElement(trigger2);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(trigger2.getAttribute('aria-expanded')).toBe('true');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();

    const form2 = domDocument.getElementById('webhook-edit-form-hook-2')!;
    const inputs2 = getEditFormInputs(form2);
    expect(domDocument.activeElement).toBe(inputs2.nameInput);
    expect(inputs2.nameInput.value).toBe('Read Tracker');

    setInputValue(inputs2.nameInput, 'Unsaved Hook 2');

    // Switch back to hook-1: hook-1 draft is intact
    clickElement(trigger1);
    await flushUi();
    const restored1 = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-1')!,
    );
    expect(domDocument.activeElement).toBe(restored1.nameInput);
    expect(restored1.nameInput.value).toBe('Unsaved Hook 1');
    expect(restored1.urlInput.value).toBe('https://example.com/unsaved-1');
    expect(restored1.secretInput.value).toBe('secret-one');

    // Click Cancel on hook-1: clears hook-1 draft and focuses hook-1 Edit trigger
    const cancelButton = Array.from(
      domDocument
        .getElementById('webhook-edit-form-hook-1')!
        .querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel') as HTMLButtonElement;
    cancelButton.focus();
    clickElement(cancelButton);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();
    expect(domDocument.activeElement).toBe(trigger1);

    // Reopen hook-1: reset to server values
    clickElement(trigger1);
    await flushUi();
    const reset1 = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-1')!,
    );
    expect(reset1.nameInput.value).toBe('Research Sync');
    expect(reset1.urlInput.value).toBe('https://example.com/webhooks/research');
    expect(reset1.secretInput.value).toBe('');

    // Switch to hook-2: hook-2's draft is still cached
    clickElement(trigger2);
    await flushUi();
    const restored2 = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-2')!,
    );
    expect(restored2.nameInput.value).toBe('Unsaved Hook 2');
  });

  it('closes on Escape with focus restored and draft preserved, but stays open while editSaving is true', async () => {
    renderPage();

    const trigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    clickElement(trigger1);
    await flushUi();

    const form1 = domDocument.getElementById(
      'webhook-edit-form-hook-1',
    ) as HTMLFormElement;
    const inputs1 = getEditFormInputs(form1);
    setInputValue(inputs1.nameInput, 'Escaped Draft');

    // Escape closes form, moves focus to trigger, and keeps draft
    pressEscape(inputs1.nameInput);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();
    expect(domDocument.activeElement).toBe(trigger1);

    // Reopen to verify draft persisted, then submit a slow PATCH
    clickElement(trigger1);
    await flushUi();
    const reopenedForm = domDocument.getElementById(
      'webhook-edit-form-hook-1',
    ) as HTMLFormElement;
    const reopenedInputs = getEditFormInputs(reopenedForm);
    expect(reopenedInputs.nameInput.value).toBe('Escaped Draft');

    let resolvePatch!: (res: Response) => void;
    mockFetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolvePatch = resolve;
        }),
    );

    reopenedForm.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    // Pressing Escape while editSaving is true keeps form open
    pressEscape(reopenedInputs.nameInput);
    await flushUi();

    expect(trigger1.getAttribute('aria-expanded')).toBe('true');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeTruthy();

    // Finish PATCH request: closes form, clears draft, and focuses trigger
    resolvePatch(Response.json({ ok: true }));
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenCalledWith(
      '/api/webhooks/hook-1',
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(mockRefreshAll).toHaveBeenCalledOnce();
    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();
    expect(domDocument.activeElement).toBe(trigger1);

    // Reopening after Save changes loadshook values (draft cleared)
    clickElement(trigger1);
    await flushUi();
    const afterSaveInputs = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-1')!,
    );
    expect(afterSaveInputs.nameInput.value).toBe('Research Sync');
  });

  it('collapses open editor while keeping draft on promptDelete and deletes stale drafts on confirmDelete', async () => {
    const { props } = renderPage();

    const trigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    clickElement(trigger1);
    await flushUi();

    const inputs1 = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-1')!,
    );
    setInputValue(inputs1.nameInput, 'Draft Before Delete Prompt');

    const deleteTrigger1 = domDocument.querySelector(
      '[data-webhook-delete="hook-1"]',
    ) as HTMLButtonElement;
    clickElement(deleteTrigger1);
    await flushUi();

    // Editor collapsed and focus moved to Confirm delete button
    expect(trigger1.getAttribute('aria-expanded')).toBe('false');
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeNull();
    const confirmDeleteBtn = domDocument.querySelector(
      '[data-webhook-confirm-delete="hook-1"]',
    ) as HTMLButtonElement;
    expect(confirmDeleteBtn).toBeTruthy();
    expect(domDocument.activeElement).toBe(confirmDeleteBtn);

    // Cancel delete and reopen Edit: draft is still preserved
    const cancelDeleteBtn = domDocument.querySelector(
      'button[aria-label="Cancel delete webhook Research Sync"]',
    ) as HTMLButtonElement;
    clickElement(cancelDeleteBtn);
    await flushUi();

    clickElement(trigger1);
    await flushUi();
    expect(
      getEditFormInputs(domDocument.getElementById('webhook-edit-form-hook-1')!)
        .nameInput.value,
    ).toBe('Draft Before Delete Prompt');

    // Prompt delete again and confirm deletion: deletes stale draft
    const deleteTriggerAgain = domDocument.querySelector(
      '[data-webhook-delete="hook-1"]',
    ) as HTMLButtonElement;
    clickElement(deleteTriggerAgain);
    await flushUi();

    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    mockRefreshAll.mockImplementationOnce(async () => {
      props.data.webhooks = props.data.webhooks.filter(
        (h) => h.id !== 'hook-1',
      );
    });

    const confirmDeleteAgain = domDocument.querySelector(
      '[data-webhook-confirm-delete="hook-1"]',
    ) as HTMLButtonElement;
    clickElement(confirmDeleteAgain);
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenCalledWith('/api/webhooks/hook-1', {
      method: 'DELETE',
    });

    // Re-add a webhook with id hook-1 to verify stale draft was cleared
    props.data.webhooks = [
      {
        id: 'hook-1',
        name: 'Fresh Server Name',
        url: 'https://example.com/fresh',
        has_secret: false,
        events: ['article.saved'],
        enabled: true,
        last_error: null,
      },
      ...props.data.webhooks,
    ];
    await flushUi();

    const freshTrigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    clickElement(freshTrigger1);
    await flushUi();

    const freshInputs = getEditFormInputs(
      domDocument.getElementById('webhook-edit-form-hook-1')!,
    );
    expect(freshInputs.nameInput.value).toBe('Fresh Server Name');
  });

  it('renders Secret unreadable badge, persists clearSecret in edit drafts, and submits secret: null', async () => {
    const { target } = renderPage([
      {
        id: 'hook-unreadable',
        name: 'Restored Hook',
        url: 'https://example.com/restored',
        has_secret: 0,
        secret_unreadable: true,
        events: ['article.saved'],
        enabled: true,
        last_error:
          'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
        last_error_at: null,
      },
    ]);

    expect(target.textContent).toContain('Secret unreadable');
    expect(target.textContent).not.toContain('Delivery failed');

    const trigger = domDocument.getElementById(
      'webhook-edit-trigger-hook-unreadable',
    ) as HTMLButtonElement;
    clickElement(trigger);
    await flushUi();

    const form = domDocument.getElementById(
      'webhook-edit-form-hook-unreadable',
    ) as HTMLFormElement;
    const { secretInput, checkboxes } = getEditFormInputs(form);
    const clearSecretCheckbox = checkboxes[0]!;

    // Checking clear-secret clears any typed secret and persists across collapse/reopen
    setInputValue(secretInput, 'temp-secret');
    expect(clearSecretCheckbox.checked).toBe(false);
    toggleCheckbox(clearSecretCheckbox, true);
    expect(secretInput.value).toBe('');

    clickElement(trigger);
    await flushUi();
    clickElement(trigger);
    await flushUi();

    const reopenedForm = domDocument.getElementById(
      'webhook-edit-form-hook-unreadable',
    ) as HTMLFormElement;
    const reopenedInputs = getEditFormInputs(reopenedForm);
    expect(reopenedInputs.checkboxes[0]!.checked).toBe(true);

    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    reopenedForm.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenCalledWith(
      '/api/webhooks/hook-unreadable',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Restored Hook',
          url: 'https://example.com/restored',
          events: ['article.saved'],
          secret: null,
        }),
      }),
    );
  });

  it('confirms disabled webhook replays inline and clears unreadable headers when both groups are cleared', async () => {
    const { target } = renderPage([
      {
        id: 'hook-disabled-running',
        name: 'Disabled Linkding Hook',
        url: 'https://linkding.example.com/api/bookmarks/',
        preset: 'linkding',
        has_secret: 0,
        has_headers: 0,
        headers_unreadable: true,
        events: ['article.manual_save'],
        enabled: false,
        last_error:
          'Webhook headers are unreadable. Restore APP_SECRET or replace the encrypted headers.',
        last_error_at: null,
        deliveries: [
          {
            id: 'del-running-1',
            webhook_id: 'hook-disabled-running',
            event_type: 'article.manual_save',
            status: 'processing',
            attempts: 1,
            max_attempts: 4,
            response_status: null,
            duration_ms: null,
            error_message: '',
            next_retry_at: null,
            created_at: 1700000000000,
            updated_at: 1700000000000,
            completed_at: null,
            article_title: 'Running Story',
            article_url: 'https://example.com/running',
          },
        ],
      } as WebhookFixture & Record<string, unknown>,
    ]);

    expect(target.textContent).toContain('Disabled');
    expect(target.textContent).toContain('Headers unreadable');
    expect(target.textContent).toContain('processing');

    const replayBtn = domDocument.querySelector(
      '[data-delivery-replay="del-running-1"]',
    ) as HTMLButtonElement;
    expect(replayBtn).toBeTruthy();
    expect(replayBtn.disabled).toBe(false);

    // Clicking Replay on a disabled webhook prompts inline confirmation before sending
    clickElement(replayBtn);
    await flushUi();
    expect(mockFetchWithCsrf).not.toHaveBeenCalled();
    expect(target.textContent).toContain('Webhook disabled — send anyway?');

    const confirmBtn = domDocument.querySelector(
      '[data-delivery-confirm-replay="del-running-1"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();

    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        delivery: {
          status: 'delivered',
          response_status: 200,
          error_message: '',
        },
      }),
    );
    clickElement(confirmBtn);
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenCalledWith(
      '/api/webhooks/hook-disabled-running/deliveries/del-running-1/replay',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      },
    );

    const editTrigger = domDocument.getElementById(
      'webhook-edit-trigger-hook-disabled-running',
    ) as HTMLButtonElement;
    clickElement(editTrigger);
    await flushUi();

    const form = domDocument.getElementById(
      'webhook-edit-form-hook-disabled-running',
    ) as HTMLFormElement;
    const clearAuthCheckbox = form.querySelector(
      '[data-clear-auth-header="hook-disabled-running"]',
    ) as HTMLInputElement;
    const clearCustomCheckbox = form.querySelector(
      '[data-clear-custom-headers="hook-disabled-running"]',
    ) as HTMLInputElement;
    expect(clearAuthCheckbox).toBeTruthy();
    expect(clearCustomCheckbox).toBeTruthy();

    // Partial unreadable clear (only auth cleared) blocks submit with a clear validation message
    toggleCheckbox(clearAuthCheckbox, true);
    form.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();
    expect(form.textContent).toContain(
      'Stored encrypted headers are unreadable. Clear or replace both the Authorization token and custom headers.',
    );

    // Clearing both header groups submits authHeader: null and customHeaders: null
    toggleCheckbox(clearCustomCheckbox, true);
    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    form.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/webhooks/hook-disabled-running',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Disabled Linkding Hook',
          url: 'https://linkding.example.com/api/bookmarks/',
          events: ['article.manual_save'],
          authHeader: null,
          customHeaders: null,
        }),
      }),
    );
  });

  it('does not offer Retry all failed for disabled webhooks', () => {
    const { target } = renderPage([
      {
        id: 'hook-disabled-ui',
        name: 'Disabled Hook',
        url: 'https://example.com/hook',
        preset: 'json',
        has_secret: 0,
        secret_unreadable: false,
        has_headers: 0,
        headers_unreadable: false,
        header_count: 0,
        has_auth_header: false,
        custom_header_names: [],
        enabled: false,
        events: ['article.saved'],
        failed_deliveries_count: 1,
        retryable_failed_count: 1,
        paused_deliveries_count: 1,
        deliveries: [],
        last_error: null,
        last_error_at: null,
      } as WebhookFixture & Record<string, unknown>,
    ]);

    expect(target.textContent).not.toContain('Retry all failed');
    expect(
      domDocument.querySelector(
        '[data-webhook-retry-failed="hook-disabled-ui"]',
      ),
    ).toBeNull();
  });

  it('renders retained custom header chips, merges token/header edits, skips validation on hidden incomplete rows when clearing headers, and triggers Retry all failed', async () => {
    const { target } = renderPage([
      {
        id: 'hook-merge-ui',
        name: 'Readwise Proxy Hook',
        url: 'https://readwise.io/api/v3/save/',
        preset: 'readwise',
        has_secret: 1,
        has_headers: 1,
        header_count: 3,
        has_auth_header: true,
        custom_header_names: ['CF-Access-Client-Secret', 'X-Source-Instance'],
        headers_unreadable: false,
        events: ['article.saved', 'article.manual_save'],
        enabled: true,
        failed_deliveries_count: 2,
        retryable_failed_count: 2,
        paused_deliveries_count: 0,
        last_error: 'HTTP 401: Unauthorized',
        last_error_at: 1700000001000,
      } as WebhookFixture & Record<string, unknown>,
    ]);

    expect(target.textContent).toContain('Encrypted headers (3 stored)');
    expect(target.textContent).toContain('Retry all failed');

    // Trigger Retry all failed
    const retryAllBtn = domDocument.querySelector(
      '[data-webhook-retry-failed="hook-merge-ui"]',
    ) as HTMLButtonElement;
    expect(retryAllBtn).toBeTruthy();
    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        ok: true,
        retried: 2,
        delivered: 2,
        retrying: 0,
        failed: 0,
      }),
    );
    clickElement(retryAllBtn);
    await flushUi();
    expect(mockFetchWithCsrf).toHaveBeenCalledWith(
      '/api/webhooks/hook-merge-ui/deliveries/retry',
      { method: 'POST' },
    );
    expect(mockAddToast).toHaveBeenCalledWith(
      'Retried 2 failed deliveries for "Readwise Proxy Hook"',
      'success',
    );

    // Open inline editor: retained chips and auth helper appear
    const editTrigger = domDocument.getElementById(
      'webhook-edit-trigger-hook-merge-ui',
    ) as HTMLButtonElement;
    clickElement(editTrigger);
    await flushUi();

    let form = domDocument.getElementById(
      'webhook-edit-form-hook-merge-ui',
    ) as HTMLFormElement;
    expect(form.textContent).toContain(
      'Stored Authorization token kept when left blank.',
    );
    expect(
      form.querySelector('[data-retained-header="CF-Access-Client-Secret"]'),
    ).toBeTruthy();
    expect(
      form.querySelector('[data-retained-header="X-Source-Instance"]'),
    ).toBeTruthy();

    // 1. Rotate Readwise token + remove X-Source-Instance -> leaves CF-Access-Client-Secret untouched (omitted)
    const passwordInputs = Array.from(
      form.querySelectorAll('input[type="password"]'),
    ) as HTMLInputElement[];
    const authTokenInput = passwordInputs[1]!;
    setInputValue(authTokenInput, 'rotated-rdw-key');

    const removeStoredBtn = form.querySelector(
      'button[aria-label="Remove stored header X-Source-Instance"]',
    ) as HTMLButtonElement;
    clickElement(removeStoredBtn);
    await flushUi();

    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ success: true }));
    form.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    const expectedToken = `${'Tok'}${'en'} rotated-rdw-key`;
    expect(mockFetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/webhooks/hook-merge-ui',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Readwise Proxy Hook',
          url: 'https://readwise.io/api/v3/save/',
          events: ['article.saved', 'article.manual_save'],
          authHeader: expectedToken,
          customHeaders: {
            'X-Source-Instance': null,
          },
        }),
      }),
    );

    // 2. Reopen editor, add an incomplete custom header row, then check "Clear stored custom headers on save":
    // hidden incomplete row must NOT block validation, and PATCH submits customHeaders: null while leaving authHeader untouched!
    clickElement(editTrigger);
    await flushUi();
    form = domDocument.getElementById(
      'webhook-edit-form-hook-merge-ui',
    ) as HTMLFormElement;

    const addHeaderBtn = Array.from(form.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ Add Header'),
    ) as HTMLButtonElement;
    clickElement(addHeaderBtn);
    await flushUi();

    const customHeaderNameInput = form.querySelector(
      'input[aria-label="Edit custom header name"]',
    ) as HTMLInputElement;
    setInputValue(customHeaderNameInput, 'X-Incomplete-Hidden-Header');
    const clearCustomHeadersCheckbox = form.querySelector(
      '[data-clear-custom-headers="hook-merge-ui"]',
    ) as HTMLInputElement;
    expect(clearCustomHeadersCheckbox).toBeTruthy();
    toggleCheckbox(clearCustomHeadersCheckbox, true);
    await flushUi();

    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ success: true }));
    form.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/webhooks/hook-merge-ui',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Readwise Proxy Hook',
          url: 'https://readwise.io/api/v3/save/',
          events: ['article.saved', 'article.manual_save'],
          customHeaders: null,
        }),
      }),
    );

    // 3. Reopen editor and clear ONLY the Authorization token -> submits authHeader: null without customHeaders
    clickElement(editTrigger);
    await flushUi();
    form = domDocument.getElementById(
      'webhook-edit-form-hook-merge-ui',
    ) as HTMLFormElement;
    const clearAuthCheckbox = form.querySelector(
      '[data-clear-auth-header="hook-merge-ui"]',
    ) as HTMLInputElement;
    expect(clearAuthCheckbox).toBeTruthy();
    toggleCheckbox(clearAuthCheckbox, true);
    await flushUi();

    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ success: true }));
    form.dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(mockFetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/webhooks/hook-merge-ui',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          name: 'Readwise Proxy Hook',
          url: 'https://readwise.io/api/v3/save/',
          events: ['article.saved', 'article.manual_save'],
          authHeader: null,
        }),
      }),
    );
  });

  it('simulates native disabled blur in LinkeDOM and places #active-webhooks-heading on Active Webhooks', () => {
    renderPage();

    const probeBtn = domDocument.createElement('button');
    domDocument.body.appendChild(probeBtn);
    probeBtn.focus();
    expect(domDocument.activeElement).toBe(probeBtn);

    probeBtn.disabled = true;
    expect(domDocument.activeElement).toBe(domDocument.body);
    probeBtn.remove();

    const activeHeading = domDocument.getElementById('active-webhooks-heading');
    expect(activeHeading).toBeTruthy();
    expect(activeHeading?.getAttribute('tabindex')).toBe('-1');
    expect(activeHeading?.textContent?.trim()).toBe('Active Webhooks');
  });

  it('restores focus across custom header row removals and guards edit + Add Header with aria-disabled', async () => {
    renderPage([
      {
        id: 'hook-headers',
        name: 'Header Focus Hook',
        url: 'https://example.com/headers',
        has_secret: false,
        has_headers: true,
        events: ['article.saved'],
        enabled: true,
        last_error: null,
      } as WebhookFixture & Record<string, unknown>,
    ]);

    // 1. Register New Webhook custom header rows
    const addHeaderBtn = domDocument.getElementById(
      'webhook-add-header',
    ) as HTMLButtonElement;
    expect(addHeaderBtn).toBeTruthy();
    clickElement(addHeaderBtn);
    clickElement(addHeaderBtn);
    clickElement(addHeaderBtn);
    await flushUi();

    let removeBtns = Array.from(
      domDocument.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Remove custom header"]',
      ),
    );
    expect(removeBtns).toHaveLength(3);
    const [row0Btn, row1Btn, row2Btn] = removeBtns;

    // Removing first row moves focus to the next row's Remove button (row1Btn)
    row0Btn!.focus();
    clickElement(row0Btn!);
    await flushUi();
    expect(domDocument.activeElement).toBe(row1Btn);

    // Removing last row (row2Btn) moves focus to previous remaining row's Remove button (row1Btn)
    row2Btn!.focus();
    clickElement(row2Btn!);
    await flushUi();
    expect(domDocument.activeElement).toBe(row1Btn);

    // Removing final remaining row restores focus to + Add Header
    clickElement(row1Btn!);
    await flushUi();
    expect(domDocument.activeElement).toBe(addHeaderBtn);

    // 2. Edit Webhook custom header rows and aria-disabled + Add Header guard
    const editTrigger = domDocument.getElementById(
      'webhook-edit-trigger-hook-headers',
    ) as HTMLButtonElement;
    clickElement(editTrigger);
    await flushUi();

    const editForm = domDocument.getElementById(
      'webhook-edit-form-hook-headers',
    ) as HTMLFormElement;
    const editAddHeaderBtn = domDocument.getElementById(
      'webhook-edit-add-header-hook-headers',
    ) as HTMLButtonElement;
    expect(editAddHeaderBtn).toBeTruthy();

    clickElement(editAddHeaderBtn);
    clickElement(editAddHeaderBtn);
    await flushUi();

    removeBtns = Array.from(
      editForm.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Remove custom header"]',
      ),
    );
    expect(removeBtns).toHaveLength(2);
    const [editRow0Btn, editRow1Btn] = removeBtns;

    editRow1Btn!.focus();
    clickElement(editRow1Btn!);
    await flushUi();
    expect(domDocument.activeElement).toBe(editRow0Btn);

    clickElement(editRow0Btn!);
    await flushUi();
    expect(domDocument.activeElement).toBe(editAddHeaderBtn);

    // Checking "Clear stored custom headers on save" sets aria-disabled without blurring
    const clearHeadersCheckbox = Array.from(
      editForm.querySelectorAll('input[type="checkbox"]'),
    ).find((cb) =>
      cb.parentElement?.textContent?.includes(
        'Clear stored custom headers on save',
      ),
    ) as HTMLInputElement;
    toggleCheckbox(clearHeadersCheckbox, true);
    await flushUi();

    expect(editAddHeaderBtn.disabled).toBe(false);
    expect(editAddHeaderBtn.getAttribute('aria-disabled')).toBe('true');
    editAddHeaderBtn.focus();
    expect(domDocument.activeElement).toBe(editAddHeaderBtn);

    // Clicking and pressing Enter/Space while aria-disabled are blocked
    clickElement(editAddHeaderBtn);
    const enterEvent = Object.assign(
      new domWindow.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Enter' },
    );
    editAddHeaderBtn.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);

    const spaceEvent = Object.assign(
      new domWindow.Event('keydown', { bubbles: true, cancelable: true }),
      { key: ' ' },
    );
    editAddHeaderBtn.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(true);

    // Unchecking Clear headers confirms zero rows were added while aria-disabled
    toggleCheckbox(clearHeadersCheckbox, false);
    await flushUi();
    expect(
      editForm.querySelectorAll('button[aria-label="Remove custom header"]'),
    ).toHaveLength(0);
  });

  it('retains focus across busy, error, and success states for Add, Save, Disable, Test, Replay, Retry all, and Delete', async () => {
    const { props } = renderPage([
      {
        id: 'hook-1',
        name: 'Primary Hook',
        url: 'https://example.com/hook-1',
        has_secret: false,
        events: ['article.saved'],
        enabled: true,
        last_error: 'HTTP 502: Bad Gateway',
        last_error_at: 1700000000000,
        failed_deliveries_count: 1,
        retryable_failed_count: 1,
        deliveries: [
          {
            id: 'del-1',
            webhook_id: 'hook-1',
            event_type: 'article.saved',
            status: 'failed',
            attempts: 4,
            max_attempts: 4,
            response_status: 502,
            duration_ms: 42,
            error_message: 'Bad Gateway',
            next_retry_at: null,
            created_at: 1700000000000,
          },
        ],
      } as WebhookFixture & Record<string, unknown>,
      {
        id: 'hook-2',
        name: 'Secondary Hook',
        url: 'https://example.com/hook-2',
        has_secret: false,
        events: ['article.read'],
        enabled: true,
        last_error: null,
      },
    ]);

    const dispatchKey = (target: EventTarget, key: string) => {
      const ev = Object.assign(
        new domWindow.Event('keydown', { bubbles: true, cancelable: true }),
        { key },
      );
      target.dispatchEvent(ev);
      svelteClient.flushSync();
      return ev;
    };

    // 1. Add Webhook: busy focus retention, error focus retention, and success focus retention
    const addNameInput = domDocument.getElementById(
      'webhook-name',
    ) as HTMLInputElement;
    const addUrlInput = domDocument.getElementById(
      'webhook-url',
    ) as HTMLInputElement;
    const addSubmitBtn = domDocument.getElementById(
      'webhook-add-submit',
    ) as HTMLButtonElement;
    const addForm = addSubmitBtn.closest('form') as HTMLFormElement;

    setInputValue(addNameInput, 'New Outbound Hook');
    setInputValue(addUrlInput, 'https://example.com/new-hook');
    addSubmitBtn.focus();

    let resolveAdd!: (res: Response) => void;
    mockFetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveAdd = resolve;
        }),
    );

    const submitAddEvent = Object.assign(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }),
      { submitter: addSubmitBtn },
    );
    addForm.dispatchEvent(submitAddEvent);
    await flushUi();

    expect(addSubmitBtn.disabled).toBe(false);
    expect(addSubmitBtn.getAttribute('aria-busy')).toBe('true');
    expect(addSubmitBtn.getAttribute('aria-disabled')).toBe('true');
    expect(domDocument.activeElement).toBe(addSubmitBtn);
    expect(dispatchKey(addSubmitBtn, 'Enter').defaultPrevented).toBe(true);

    // Fail Add Webhook -> retains focus on Add Webhook button
    resolveAdd(Response.json({ error: 'Invalid target URL' }, { status: 400 }));
    await flushUi();
    expect(addSubmitBtn.getAttribute('aria-busy')).toBe('false');
    expect(domDocument.activeElement).toBe(addSubmitBtn);

    // Succeed Add Webhook -> retains focus on Add Webhook button across refreshAll
    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    addForm.dispatchEvent(
      Object.assign(
        new domWindow.Event('submit', { bubbles: true, cancelable: true }),
        { submitter: addSubmitBtn },
      ),
    );
    await flushUi();
    expect(domDocument.activeElement).toBe(addSubmitBtn);

    // 2. Save changes & edit Cancel: busy guards, error focus retention, and success focus restoration
    const editTrigger1 = domDocument.getElementById(
      'webhook-edit-trigger-hook-1',
    ) as HTMLButtonElement;
    clickElement(editTrigger1);
    await flushUi();

    const editForm1 = domDocument.getElementById(
      'webhook-edit-form-hook-1',
    ) as HTMLFormElement;
    const saveBtn1 = domDocument.getElementById(
      'webhook-edit-save-hook-1',
    ) as HTMLButtonElement;
    const editCancelBtn1 = Array.from(
      editForm1.querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === 'Cancel') as HTMLButtonElement;

    saveBtn1.focus();
    let resolveEdit!: (res: Response) => void;
    mockFetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveEdit = resolve;
        }),
    );
    editForm1.dispatchEvent(
      Object.assign(
        new domWindow.Event('submit', { bubbles: true, cancelable: true }),
        { submitter: saveBtn1 },
      ),
    );
    await flushUi();

    expect(saveBtn1.disabled).toBe(false);
    expect(saveBtn1.getAttribute('aria-busy')).toBe('true');
    expect(saveBtn1.getAttribute('aria-disabled')).toBe('true');
    expect(domDocument.activeElement).toBe(saveBtn1);

    // Edit Cancel stays focusable via aria-disabled while blocking click and activation keys
    expect(editCancelBtn1.disabled).toBe(false);
    expect(editCancelBtn1.getAttribute('aria-disabled')).toBe('true');
    clickElement(editCancelBtn1);
    expect(dispatchKey(editCancelBtn1, ' ').defaultPrevented).toBe(true);
    expect(domDocument.getElementById('webhook-edit-form-hook-1')).toBeTruthy();

    // Error on Save changes retains focus on Save changes
    resolveEdit(Response.json({ error: 'Server busy' }, { status: 500 }));
    await flushUi();
    expect(domDocument.activeElement).toBe(saveBtn1);

    // Success on Save changes restores focus to Edit trigger
    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    editForm1.dispatchEvent(
      Object.assign(
        new domWindow.Event('submit', { bubbles: true, cancelable: true }),
        { submitter: saveBtn1 },
      ),
    );
    await flushUi();
    expect(domDocument.activeElement).toBe(editTrigger1);

    // 3. Disable/Enable toggle: error and success focus retention
    const toggleBtn1 = domDocument.getElementById(
      'webhook-toggle-hook-1',
    ) as HTMLButtonElement;
    toggleBtn1.focus();

    let resolveToggle!: (res: Response) => void;
    mockFetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveToggle = resolve;
        }),
    );
    clickElement(toggleBtn1);
    await flushUi();
    expect(toggleBtn1.disabled).toBe(false);
    expect(toggleBtn1.getAttribute('aria-busy')).toBe('true');
    expect(domDocument.activeElement).toBe(toggleBtn1);

    resolveToggle(Response.json({ error: 'Toggle failed' }, { status: 500 }));
    await flushUi();
    expect(domDocument.activeElement).toBe(toggleBtn1);

    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    clickElement(toggleBtn1);
    await flushUi();
    expect(domDocument.activeElement).toBe(toggleBtn1);

    // 4. Test button: error and success focus retention
    const testBtn1 = domDocument.getElementById(
      'webhook-test-hook-1',
    ) as HTMLButtonElement;
    testBtn1.focus();

    mockFetchWithCsrf.mockRejectedValueOnce(new Error('Network down'));
    clickElement(testBtn1);
    await flushUi();
    expect(domDocument.activeElement).toBe(testBtn1);

    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({ ok: true, status: 200, durationMs: 12, error: null }),
    );
    clickElement(testBtn1);
    await flushUi();
    expect(domDocument.activeElement).toBe(testBtn1);

    // 5. Replay delivery: error retention, same-row retention, and fallback to #webhook-test-{hook.id} when pruned
    const replayBtn1 = domDocument.getElementById(
      'webhook-replay-del-1',
    ) as HTMLButtonElement;
    replayBtn1.focus();

    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Replay rejected' }, { status: 500 }),
    );
    clickElement(replayBtn1);
    await flushUi();
    expect(domDocument.activeElement).toBe(replayBtn1);

    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        delivery: {
          status: 'delivered',
          response_status: 200,
          error_message: '',
        },
      }),
    );
    mockRefreshAll.mockImplementationOnce(async () => {
      props.data.webhooks = props.data.webhooks.map((h) =>
        h.id === 'hook-1' ? ({ ...h, deliveries: [] } as WebhookFixture) : h,
      );
    });
    clickElement(replayBtn1);
    await flushUi();
    expect(domDocument.getElementById('webhook-replay-del-1')).toBeNull();
    expect(domDocument.activeElement).toBe(
      domDocument.getElementById('webhook-test-hook-1'),
    );

    // 6. Retry all failed: falls back to #webhook-test-{hook.id} when retryable count drops to 0
    const retryFailedBtn1 = domDocument.getElementById(
      'webhook-retry-failed-hook-1',
    ) as HTMLButtonElement;
    retryFailedBtn1.focus();
    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        ok: true,
        retried: 1,
        delivered: 1,
        retrying: 0,
        failed: 0,
      }),
    );
    mockRefreshAll.mockImplementationOnce(async () => {
      props.data.webhooks = props.data.webhooks.map((h) =>
        h.id === 'hook-1'
          ? ({
              ...h,
              failed_deliveries_count: 0,
              retryable_failed_count: 0,
            } as WebhookFixture)
          : h,
      );
    });
    clickElement(retryFailedBtn1);
    await flushUi();
    expect(
      domDocument.getElementById('webhook-retry-failed-hook-1'),
    ).toBeNull();
    expect(domDocument.activeElement).toBe(
      domDocument.getElementById('webhook-test-hook-1'),
    );

    // 7. Confirm delete: busy Cancel guard, error retention, adjacent Delete restoration, and final-webhook #active-webhooks-heading restoration
    const deleteTrigger1 = domDocument.querySelector(
      '[data-webhook-delete="hook-1"]',
    ) as HTMLButtonElement;
    clickElement(deleteTrigger1);
    await flushUi();

    const confirmDelete1 = domDocument.querySelector(
      '[data-webhook-confirm-delete="hook-1"]',
    ) as HTMLButtonElement;
    const cancelDelete1 = domDocument.querySelector(
      'button[aria-label="Cancel delete webhook Primary Hook"]',
    ) as HTMLButtonElement;
    expect(domDocument.activeElement).toBe(confirmDelete1);

    let resolveDelete1!: (res: Response) => void;
    mockFetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveDelete1 = resolve;
        }),
    );
    clickElement(confirmDelete1);
    await flushUi();

    expect(confirmDelete1.disabled).toBe(false);
    expect(confirmDelete1.getAttribute('aria-busy')).toBe('true');
    expect(confirmDelete1.getAttribute('aria-disabled')).toBe('true');
    expect(domDocument.activeElement).toBe(confirmDelete1);

    expect(cancelDelete1.disabled).toBe(false);
    expect(cancelDelete1.getAttribute('aria-disabled')).toBe('true');
    clickElement(cancelDelete1);
    expect(dispatchKey(cancelDelete1, 'Enter').defaultPrevented).toBe(true);
    expect(
      domDocument.querySelector('[data-webhook-confirm-delete="hook-1"]'),
    ).toBeTruthy();

    // Error on DELETE keeps prompt open and retains focus on Confirm
    resolveDelete1(
      Response.json({ error: 'Database locked' }, { status: 500 }),
    );
    await flushUi();
    expect(domDocument.activeElement).toBe(confirmDelete1);

    // Succeeding DELETE on hook-1 focuses adjacent Delete button on hook-2
    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    mockRefreshAll.mockImplementationOnce(async () => {
      props.data.webhooks = props.data.webhooks.filter(
        (h) => h.id !== 'hook-1',
      );
    });
    clickElement(confirmDelete1);
    await flushUi();

    const deleteTrigger2 = domDocument.querySelector(
      '[data-webhook-delete="hook-2"]',
    ) as HTMLButtonElement;
    expect(domDocument.activeElement).toBe(deleteTrigger2);

    // Deleting final remaining webhook (hook-2) focuses #active-webhooks-heading
    clickElement(deleteTrigger2);
    await flushUi();
    const confirmDelete2 = domDocument.querySelector(
      '[data-webhook-confirm-delete="hook-2"]',
    ) as HTMLButtonElement;
    mockFetchWithCsrf.mockResolvedValueOnce(Response.json({ ok: true }));
    mockRefreshAll.mockImplementationOnce(async () => {
      props.data.webhooks = [];
    });
    clickElement(confirmDelete2);
    await flushUi();

    const activeHeading = domDocument.getElementById('active-webhooks-heading');
    expect(domDocument.activeElement).toBe(activeHeading);
    expect(activeHeading?.textContent?.trim()).toBe('Active Webhooks');
  });

  it('dismisses inline delete confirmation on Escape from Confirm, Cancel, and window while ignoring Escape during busy delete or open modal', async () => {
    renderPage();

    const deleteTrigger1 = () =>
      domDocument.querySelector(
        '[data-webhook-delete="hook-1"]',
      ) as HTMLButtonElement;

    // 1. Escape on Confirm dismisses prompt and restores focus to Delete trigger
    clickElement(deleteTrigger1());
    await flushUi();

    let group = domDocument.querySelector(
      '[role="group"][aria-label="Confirm deleting webhook Research Sync"]',
    );
    expect(group).toBeTruthy();

    let confirmBtn = domDocument.querySelector(
      '[data-webhook-confirm-delete="hook-1"]',
    ) as HTMLButtonElement;
    expect(domDocument.activeElement).toBe(confirmBtn);

    const escFromConfirm = pressEscape(confirmBtn);
    await flushUi();
    expect(escFromConfirm.defaultPrevented).toBe(true);
    expect(
      domDocument.querySelector('[data-webhook-confirm-delete="hook-1"]'),
    ).toBeNull();
    expect(domDocument.activeElement).toBe(deleteTrigger1());

    // 2. Escape on Cancel dismisses prompt and restores focus to Delete trigger
    clickElement(deleteTrigger1());
    await flushUi();

    const cancelBtn = domDocument.querySelector(
      'button[aria-label="Cancel delete webhook Research Sync"]',
    ) as HTMLButtonElement;
    cancelBtn.focus();
    const escFromCancel = pressEscape(cancelBtn);
    await flushUi();
    expect(escFromCancel.defaultPrevented).toBe(true);
    expect(
      domDocument.querySelector('[data-webhook-confirm-delete="hook-1"]'),
    ).toBeNull();
    expect(domDocument.activeElement).toBe(deleteTrigger1());

    // 3. Escape from outside the confirmation group (window handler) dismisses prompt
    clickElement(deleteTrigger1());
    await flushUi();
    const testBtn1 = domDocument.getElementById(
      'webhook-test-hook-1',
    ) as HTMLButtonElement;
    testBtn1.focus();
    const escFromOutside = pressEscape(testBtn1);
    await flushUi();
    expect(escFromOutside.defaultPrevented).toBe(true);
    expect(
      domDocument.querySelector('[data-webhook-confirm-delete="hook-1"]'),
    ).toBeNull();
    expect(domDocument.activeElement).toBe(deleteTrigger1());

    // 4. Open modal ([aria-modal="true"]) and in-flight deletingId block Escape dismissal
    clickElement(deleteTrigger1());
    await flushUi();
    confirmBtn = domDocument.querySelector(
      '[data-webhook-confirm-delete="hook-1"]',
    ) as HTMLButtonElement;

    const modal = domDocument.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    domDocument.body.appendChild(modal);

    pressEscape(testBtn1);
    await flushUi();
    expect(
      domDocument.querySelector('[data-webhook-confirm-delete="hook-1"]'),
    ).toBeTruthy();
    modal.remove();

    let resolveDelete!: (res: Response) => void;
    mockFetchWithCsrf.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    confirmBtn.focus();
    clickElement(confirmBtn);
    await flushUi();

    pressEscape(confirmBtn);
    pressEscape(testBtn1);
    await flushUi();
    group = domDocument.querySelector(
      '[role="group"][aria-label="Confirm deleting webhook Research Sync"]',
    );
    expect(group).toBeTruthy();

    resolveDelete(Response.json({ error: 'Keep open' }, { status: 500 }));
    await flushUi();
  });

  it('updates editPreset defaultUrl and help copy, formats plain event labels, mutes disabled badges, and guards delivered vs failed/test delivery actions', async () => {
    const { target } = renderPage([
      {
        id: 'hook-active-actions',
        name: 'Active Reader Hook',
        url: 'https://readwise.io/api/v3/save/',
        preset: 'readwise',
        has_secret: 0,
        has_headers: 1,
        header_count: 1,
        has_auth_header: true,
        custom_header_names: [],
        headers_unreadable: false,
        events: [
          'article.saved',
          'article.manual_save',
          'article.ingested',
          'article.thumbs_up',
          'article.read',
        ],
        enabled: true,
        failed_deliveries_count: 1,
        retryable_failed_count: 1,
        paused_deliveries_count: 0,
        last_error: 'HTTP 502: Bad Gateway',
        last_error_at: 1700000005000,
        deliveries: [
          {
            id: 'del-test-row',
            webhook_id: 'hook-active-actions',
            event_type: 'webhook.test',
            status: 'delivered',
            attempts: 1,
            max_attempts: 1,
            response_status: 200,
            duration_ms: 15,
            error_message: '',
            next_retry_at: null,
            created_at: 1700000001000,
            updated_at: 1700000001000,
            completed_at: 1700000001000,
            article_title: null,
            article_url: null,
          },
          {
            id: 'del-failed-row',
            webhook_id: 'hook-active-actions',
            event_type: 'article.saved',
            status: 'failed',
            attempts: 4,
            max_attempts: 4,
            response_status: 502,
            duration_ms: 40,
            error_message: 'HTTP 502: Bad Gateway',
            next_retry_at: null,
            created_at: 1700000002000,
            updated_at: 1700000002000,
            completed_at: 1700000002000,
            article_title: 'Failed Story',
            article_url: 'https://example.com/failed',
          },
          {
            id: 'del-delivered-row',
            webhook_id: 'hook-active-actions',
            event_type: 'article.manual_save',
            status: 'delivered',
            attempts: 1,
            max_attempts: 4,
            response_status: 201,
            duration_ms: 25,
            error_message: '',
            next_retry_at: null,
            created_at: 1700000003000,
            updated_at: 1700000003000,
            completed_at: 1700000003000,
            article_title: 'Delivered Story',
            article_url: 'https://example.com/delivered',
          },
        ],
      } as WebhookFixture & Record<string, unknown>,
      {
        id: 'hook-disabled-muted',
        name: 'Disabled Muted Hook',
        url: 'https://custom.example.com/hook',
        preset: 'json',
        has_secret: 0,
        has_headers: 0,
        header_count: 0,
        has_auth_header: false,
        custom_header_names: [],
        headers_unreadable: false,
        events: ['article.saved'],
        enabled: false,
        failed_deliveries_count: 2,
        retryable_failed_count: 2,
        paused_deliveries_count: 1,
        last_error: 'HTTP 500: Internal Server Error',
        last_error_at: 1700000004000,
        deliveries: [],
      } as WebhookFixture & Record<string, unknown>,
    ]);

    // 1. Event pills render EVENT_OPTIONS labels rather than raw event codes
    const eventPills = Array.from(
      target.querySelectorAll('span[title^="article."]'),
    ).map((el) => el.textContent?.trim());
    expect(eventPills).toEqual([
      'Article Saved',
      'Send to External Service',
      'Article Ingested',
      'Article Liked',
      'Article Read',
      'Article Saved',
    ]);

    // 2. Active card shows error/status alerts, whereas disabled card mutes failure badges and omits role="status"
    const cards = Array.from(target.querySelectorAll('.glass-card'));
    const activeCard = cards.find((el) =>
      el.textContent?.includes('Active Reader Hook'),
    )!;
    const disabledCard = cards.find((el) =>
      el.textContent?.includes('Disabled Muted Hook'),
    )!;

    const activeFailedBadge = Array.from(
      activeCard.querySelectorAll('span'),
    ).find((el) => el.textContent?.trim() === 'Delivery failed')!;
    expect(activeFailedBadge.className).toContain('text-error-300');
    const activeFailureParagraph = Array.from(
      activeCard.querySelectorAll('p'),
    ).find((el) => el.textContent?.includes('Last failure:'))!;
    expect(activeFailureParagraph.getAttribute('role')).toBe('status');
    expect(activeFailureParagraph.className).toContain('text-error-300');

    const disabledFailedBadge = Array.from(
      disabledCard.querySelectorAll('span'),
    ).find((el) => el.textContent?.trim() === 'Delivery failed')!;
    expect(disabledFailedBadge.className).toContain('text-surface-400');
    expect(disabledFailedBadge.className).not.toContain('text-error-300');

    const disabledPausedBadge = Array.from(
      disabledCard.querySelectorAll('span'),
    ).find((el) => el.textContent?.trim() === '1 paused')!;
    expect(disabledPausedBadge.className).toContain('text-surface-400');
    expect(disabledPausedBadge.className).not.toContain('text-warning-300');

    const disabledFailureParagraph = Array.from(
      disabledCard.querySelectorAll('p'),
    ).find((el) => el.textContent?.includes('Last failure:'))!;
    expect(disabledFailureParagraph.getAttribute('role')).toBeNull();
    expect(disabledFailureParagraph.className).toContain('text-surface-400');
    expect(disabledFailureParagraph.className).not.toContain('text-error-300');

    // 3. Delivery actions: webhook.test omits replay; failed active shows Retry (immediate); delivered confirms inline
    expect(
      domDocument.querySelector('[data-delivery-id="del-test-row"] button'),
    ).toBeNull();

    const retryFailedRowBtn = domDocument.querySelector(
      '[data-delivery-replay="del-failed-row"]',
    ) as HTMLButtonElement;
    expect(retryFailedRowBtn.textContent?.trim()).toBe('Retry');
    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        delivery: {
          status: 'delivered',
          response_status: 200,
          error_message: '',
        },
      }),
    );
    clickElement(retryFailedRowBtn);
    await flushUi();
    expect(mockFetchWithCsrf).toHaveBeenCalledWith(
      '/api/webhooks/hook-active-actions/deliveries/del-failed-row/replay',
      { method: 'POST' },
    );

    const replayDeliveredBtn = domDocument.querySelector(
      '[data-delivery-replay="del-delivered-row"]',
    ) as HTMLButtonElement;
    expect(replayDeliveredBtn.textContent?.trim()).toBe('Replay');
    clickElement(replayDeliveredBtn);
    await flushUi();
    expect(target.textContent).toContain('Already delivered — send duplicate?');
    expect(mockFetchWithCsrf).toHaveBeenCalledTimes(1);

    // Escape cancels inline replay confirmation and restores focus to Replay button
    const confirmDeliveredBtn = domDocument.querySelector(
      '[data-delivery-confirm-replay="del-delivered-row"]',
    ) as HTMLButtonElement;
    pressEscape(confirmDeliveredBtn);
    await flushUi();
    expect(
      domDocument.querySelector(
        '[data-delivery-confirm-replay="del-delivered-row"]',
      ),
    ).toBeNull();

    // Open inline confirm again and click Confirm -> sends { confirm: true }
    const replayDeliveredAgain = domDocument.querySelector(
      '[data-delivery-replay="del-delivered-row"]',
    ) as HTMLButtonElement;
    clickElement(replayDeliveredAgain);
    await flushUi();
    mockFetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        delivery: {
          status: 'delivered',
          response_status: 200,
          error_message: '',
        },
      }),
    );
    clickElement(
      domDocument.querySelector(
        '[data-delivery-confirm-replay="del-delivered-row"]',
      ) as HTMLButtonElement,
    );
    await flushUi();
    expect(mockFetchWithCsrf).toHaveBeenLastCalledWith(
      '/api/webhooks/hook-active-actions/deliveries/del-delivered-row/replay',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      },
    );

    // 4. Edit preset change handler renders description + authHelp and fills defaultUrl without overwriting custom URLs
    const editActiveTrigger = domDocument.getElementById(
      'webhook-edit-trigger-hook-active-actions',
    ) as HTMLButtonElement;
    clickElement(editActiveTrigger);
    await flushUi();

    const activeForm = domDocument.getElementById(
      'webhook-edit-form-hook-active-actions',
    ) as HTMLFormElement;
    const presetHelp = domDocument.getElementById(
      'edit-hook-preset-help-hook-active-actions',
    )!;
    const authHelp = domDocument.getElementById(
      'edit-hook-auth-help-hook-active-actions',
    )!;
    expect(presetHelp.textContent).toContain('Readwise Reader');
    expect(authHelp.textContent).toContain('readwise.io/access_token');

    const presetSelect = activeForm.querySelector(
      'select',
    ) as HTMLSelectElement;
    const urlInput = activeForm.querySelector(
      'input[type="url"]',
    ) as HTMLInputElement;
    expect(urlInput.value).toBe('https://readwise.io/api/v3/save/');

    // Clear URL and switch preset to readwise after switching to linkding: empty URL fills readwise defaultUrl
    setInputValue(urlInput, '');
    setSelectValue(presetSelect, 'linkding');
    expect(presetHelp.textContent).toContain('Linkding');
    expect(authHelp.textContent).toContain('Settings → Integrations');

    setSelectValue(presetSelect, 'readwise');
    expect(urlInput.value).toBe('https://readwise.io/api/v3/save/');

    // Switching preset on a custom URL keeps the custom URL intact
    const editDisabledTrigger = domDocument.getElementById(
      'webhook-edit-trigger-hook-disabled-muted',
    ) as HTMLButtonElement;
    clickElement(editDisabledTrigger);
    await flushUi();

    const disabledForm = domDocument.getElementById(
      'webhook-edit-form-hook-disabled-muted',
    ) as HTMLFormElement;
    const disabledPresetSelect = disabledForm.querySelector(
      'select',
    ) as HTMLSelectElement;
    const disabledUrlInput = disabledForm.querySelector(
      'input[type="url"]',
    ) as HTMLInputElement;
    expect(disabledUrlInput.value).toBe('https://custom.example.com/hook');
    setSelectValue(disabledPresetSelect, 'readwise');
    expect(disabledUrlInput.value).toBe('https://custom.example.com/hook');
  });
});
