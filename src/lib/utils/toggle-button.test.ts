import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { parseHTML } from 'linkedom';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import ToggleButton from '#lib/components/ToggleButton.svelte';
import {
  createToggleLabelInvariant,
  hasExactVisibleLabelPrefix,
  resolveToggleButtonContract,
} from '#lib/utils/toggle-button.ts';

function renderToggleElement(props: Record<string, unknown>) {
  const { body } = render(ToggleButton, { props: props as any });
  const { document } = parseHTML(
    `<!doctype html><html><body>${body}</body></html>`,
  );
  const button = document.querySelector('button');
  expect(button).not.toBeNull();
  return button!;
}

describe('toggle-button accessible label contract', () => {
  it('resolves constant accessible and visible labels across pressed states', () => {
    const unsaved = resolveToggleButtonContract({
      pressed: false,
      label: 'Save',
      accessibleLabel: 'Save Rust 2026 Roadmap',
    });
    const saved = resolveToggleButtonContract({
      pressed: true,
      label: 'Save',
      accessibleLabel: 'Save Rust 2026 Roadmap',
    });

    expect(unsaved).toEqual({
      ariaPressed: 'false',
      ariaLabel: 'Save Rust 2026 Roadmap',
      visibleText: 'Save',
    });
    expect(saved).toEqual({
      ariaPressed: 'true',
      ariaLabel: 'Save Rust 2026 Roadmap',
      visibleText: 'Save',
    });
  });

  it('supports icon-only toggles with constant accessible names', () => {
    expect(
      resolveToggleButtonContract({
        pressed: true,
        label: 'Read article',
        iconOnly: true,
      }),
    ).toEqual({
      ariaPressed: 'true',
      ariaLabel: 'Read article',
      visibleText: null,
    });

    expect(
      resolveToggleButtonContract({
        pressed: false,
        label: 'Save article',
        iconOnly: true,
      }),
    ).toEqual({
      ariaPressed: 'false',
      ariaLabel: 'Save article',
      visibleText: null,
    });
  });

  it('enforces WCAG 2.5.3 exact visible-label prefix on word boundaries', () => {
    expect(hasExactVisibleLabelPrefix('Save', 'Save')).toBe(true);
    expect(hasExactVisibleLabelPrefix('Save My Article', 'Save')).toBe(true);
    expect(hasExactVisibleLabelPrefix('Listen to article', 'Listen')).toBe(
      true,
    );
    expect(
      hasExactVisibleLabelPrefix('Pin saved search AI Weekly', 'Pin'),
    ).toBe(true);

    // Opposite-verb, mismatched, or inflected prefixes must be rejected
    expect(hasExactVisibleLabelPrefix('Unsave My Article', 'Save')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Saved My Article', 'Save')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Remove like', 'Like')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Remove like', 'Liked')).toBe(false);
    expect(hasExactVisibleLabelPrefix('Read article aloud', 'Listen')).toBe(
      false,
    );
    expect(
      hasExactVisibleLabelPrefix('Pin saved search AI Weekly', 'Pinned'),
    ).toBe(false);

    expect(() =>
      resolveToggleButtonContract({
        pressed: true,
        label: 'Save',
        accessibleLabel: 'Unsave My Article',
      }),
    ).toThrow(/must begin with exact visible label "Save"/);

    expect(() =>
      resolveToggleButtonContract({
        pressed: false,
        label: 'Listen',
        accessibleLabel: 'Read article aloud',
      }),
    ).toThrow(/must begin with exact visible label "Listen"/);

    expect(() =>
      resolveToggleButtonContract({
        pressed: true,
        label: 'Pinned',
        accessibleLabel: 'Pin saved search AI Weekly',
      }),
    ).toThrow(/must begin with exact visible label "Pinned"/);
  });

  it('rejects empty labels', () => {
    expect(() =>
      resolveToggleButtonContract({ pressed: false, label: '   ' }),
    ).toThrow(/non-empty constant label/);

    expect(() =>
      resolveToggleButtonContract({
        pressed: false,
        label: 'Save',
        accessibleLabel: '   ',
      }),
    ).toThrow(/accessibleLabel cannot be empty/);
  });

  it('enforces constant accessible names when pressed flips for the same context', () => {
    const check = createToggleLabelInvariant();

    check({
      pressed: false,
      ariaLabel: 'Save article',
      visibleText: null,
    });
    expect(() =>
      check({
        pressed: true,
        ariaLabel: 'Save article',
        visibleText: null,
      }),
    ).not.toThrow();

    expect(() =>
      check({
        pressed: false,
        ariaLabel: 'Unsave article',
        visibleText: null,
      }),
    ).toThrow(/must remain constant when pressed state changes/);
  });

  it('allows accessibleLabel updates when contextKey changes across distinct items', () => {
    const check = createToggleLabelInvariant();

    check({
      pressed: false,
      ariaLabel: 'Save First Story',
      visibleText: 'Save',
      contextKey: 'First Story',
    });
    expect(() =>
      check({
        pressed: true,
        ariaLabel: 'Save Updated Story Title',
        visibleText: 'Save',
        contextKey: 'Updated Story Title',
      }),
    ).not.toThrow();
  });

  it('renders native button elements with accurate aria-pressed, aria-label, and visible text', () => {
    const cardSavePressed = renderToggleElement({
      pressed: true,
      label: 'Save',
      accessibleLabel: 'Save Deep Dive',
      class: 'card-action-btn',
      pressedClass: 'card-action-btn-saved',
      labelClass: 'hidden md:inline',
      title: 'Remove from Saved (s)',
    });
    expect(cardSavePressed.getAttribute('type')).toBe('button');
    expect(cardSavePressed.getAttribute('aria-pressed')).toBe('true');
    expect(cardSavePressed.getAttribute('aria-label')).toBe('Save Deep Dive');
    expect(cardSavePressed.className).toContain('card-action-btn-saved');
    expect(cardSavePressed.textContent?.trim()).toBe('Save');

    const readerReadUnpressed = renderToggleElement({
      pressed: false,
      label: 'Read article',
      iconOnly: true,
      class: 'reader-bar-btn',
      pressedClass: 'reader-bar-btn-read',
    });
    expect(readerReadUnpressed.getAttribute('aria-pressed')).toBe('false');
    expect(readerReadUnpressed.getAttribute('aria-label')).toBe('Read article');
    expect(readerReadUnpressed.className).not.toContain('reader-bar-btn-read');
    expect(readerReadUnpressed.textContent?.trim()).toBe('');

    const readerReadPressed = renderToggleElement({
      pressed: true,
      label: 'Read article',
      iconOnly: true,
      class: 'reader-bar-btn',
      pressedClass: 'reader-bar-btn-read',
    });
    expect(readerReadPressed.getAttribute('aria-pressed')).toBe('true');
    expect(readerReadPressed.getAttribute('aria-label')).toBe('Read article');
    expect(readerReadPressed.className).toContain('reader-bar-btn-read');

    const readerListenPressed = renderToggleElement({
      pressed: true,
      label: 'Listen',
      accessibleLabel: 'Listen to article',
      labelClass: 'ml-1.5',
    });
    expect(readerListenPressed.getAttribute('aria-pressed')).toBe('true');
    expect(readerListenPressed.getAttribute('aria-label')).toBe(
      'Listen to article',
    );
    expect(readerListenPressed.getAttribute('aria-busy')).toBe('false');
    expect(readerListenPressed.getAttribute('aria-disabled')).toBe('false');
    expect(readerListenPressed.hasAttribute('disabled')).toBe(false);
    expect(readerListenPressed.textContent?.trim()).toBe('Listen');
  });

  it('renders aria-disabled and aria-busy instead of native disabled when busy or disabled', () => {
    const disabledToggle = renderToggleElement({
      pressed: false,
      label: 'Like',
      accessibleLabel: 'Like article',
      disabled: true,
    });
    expect(disabledToggle.hasAttribute('disabled')).toBe(false);
    expect(disabledToggle.getAttribute('aria-disabled')).toBe('true');
    expect(disabledToggle.getAttribute('aria-busy')).toBe('false');

    const busyToggle = renderToggleElement({
      pressed: true,
      label: 'Save article',
      iconOnly: true,
      busy: true,
    });
    expect(busyToggle.hasAttribute('disabled')).toBe(false);
    expect(busyToggle.getAttribute('aria-disabled')).toBe('true');
    expect(busyToggle.getAttribute('aria-busy')).toBe('true');

    const busyPinToggle = renderToggleElement({
      pressed: false,
      label: 'Pin',
      accessibleLabel: 'Pin saved search Systems',
      busy: true,
    });
    expect(busyPinToggle.getAttribute('aria-busy')).toBe('true');
    expect(busyPinToggle.getAttribute('aria-disabled')).toBe('true');
    expect(busyPinToggle.hasAttribute('disabled')).toBe(false);
  });
});

describe('ToggleButton client click guard and bindable buttonEl', () => {
  let tempDir = '';
  let bundlePath = '';

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'fmm-toggle-btn-test-'));
    bundlePath = join(tempDir, 'toggle-btn-bundle.mjs');
    const togglePath = resolve(
      process.cwd(),
      'src/lib/components/ToggleButton.svelte',
    );
    const harnessPath = join(tempDir, 'ToggleHarness.svelte');
    writeFileSync(
      harnessPath,
      `<script lang="ts">
        import ToggleButton from ${JSON.stringify(togglePath)};
        let {
          pressed = false,
          busy = false,
          disabled = false,
          onToggle,
          onReady,
        }: {
          pressed?: boolean;
          busy?: boolean;
          disabled?: boolean;
          onToggle?: () => void;
          onReady?: (el: HTMLButtonElement | null) => void;
        } = $props();
        let boundEl = $state<HTMLButtonElement | null>(null);
        $effect(() => {
          onReady?.(boundEl);
        });
      </script>
      <ToggleButton
        bind:buttonEl={boundEl}
        {pressed}
        {busy}
        {disabled}
        label="Save"
        accessibleLabel="Save article"
        onclick={() => onToggle?.()}
      />`,
      'utf8',
    );

    const wrapperSource = `
      import { mount, unmount, flushSync } from 'svelte';
      import Harness from ${JSON.stringify(harnessPath)};
      export { mount, unmount, flushSync, Harness };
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
  });

  afterAll(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('binds buttonEl, invokes onclick when active, and blocks pointer + keyboard activations while busy or disabled', async () => {
    const keys = [
      'window',
      'document',
      'Element',
      'HTMLElement',
      'Node',
      'Text',
      'Comment',
      'DocumentFragment',
      'Event',
      'CustomEvent',
    ] as const;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const k of keys) {
      saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    }

    const parsed = parseHTML(
      '<!doctype html><html><body><div id="wrap"><div id="target"></div></div></body></html>',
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
        const idx = parent.childNodes.indexOf(this);
        return idx >= 0 ? (parent.childNodes[idx + 1] ?? null) : null;
      },
    });
    const etProto = Object.getPrototypeOf(window.Node.prototype) as {
      addEventListener: typeof EventTarget.prototype.addEventListener;
      removeEventListener: typeof EventTarget.prototype.removeEventListener;
    };
    const origAdd = etProto.addEventListener;
    const origRemove = etProto.removeEventListener;
    const map = new WeakMap<EventListener, WeakMap<object, EventListener>>();
    etProto.addEventListener = function (this: object, type, listener, opts) {
      if (typeof listener !== 'function') {
        return origAdd.call(this, type, listener, opts);
      }
      let byTarget = map.get(listener);
      if (!byTarget) {
        byTarget = new WeakMap();
        map.set(listener, byTarget);
      }
      let wrapped = byTarget.get(this);
      if (!wrapped) {
        wrapped = (ev: Event) => listener.call(this, ev);
        byTarget.set(this, wrapped);
      }
      const capture = typeof opts === 'object' ? Boolean(opts?.capture) : opts;
      return origAdd.call(this, type, wrapped, capture);
    };
    etProto.removeEventListener = function (
      this: object,
      type,
      listener,
      opts,
    ) {
      const wrapped =
        typeof listener === 'function'
          ? (map.get(listener)?.get(this) ?? listener)
          : listener;
      const capture = typeof opts === 'object' ? Boolean(opts?.capture) : opts;
      return origRemove.call(this, type, wrapped, capture);
    };

    Object.assign(globalThis, {
      window,
      document,
      Element: window.Element,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      Text: window.Text,
      Comment: window.Comment,
      DocumentFragment: window.DocumentFragment,
      Event,
      CustomEvent,
    });

    try {
      const mod = (await import(pathToFileURL(bundlePath).href)) as {
        mount: (
          c: unknown,
          o: Record<string, unknown>,
        ) => Record<string, unknown>;
        unmount: (i: Record<string, unknown>) => Promise<void> | void;
        flushSync: () => void;
        Harness: unknown;
      };

      const wrap = document.getElementById('wrap')!;
      const target = document.getElementById('target')!;
      const parentClick = vi.fn();
      wrap.addEventListener('click', parentClick);

      // Active ToggleButton invokes onclick and binds buttonEl
      const onToggleActive = vi.fn();
      let boundActive: HTMLButtonElement | null = null;
      const activeInst = mod.mount(mod.Harness, {
        target,
        props: {
          pressed: false,
          busy: false,
          disabled: false,
          onToggle: onToggleActive,
          onReady: (el: HTMLButtonElement | null) => {
            boundActive = el;
          },
        },
      });
      mod.flushSync();
      expect(boundActive).not.toBeNull();
      expect(boundActive).toBe(target.querySelector('button'));

      const okEvent = new Event('click', { bubbles: true, cancelable: true });
      boundActive!.dispatchEvent(okEvent);
      mod.flushSync();
      expect(onToggleActive).toHaveBeenCalledTimes(1);
      expect(parentClick).toHaveBeenCalledTimes(1);
      await mod.unmount(activeInst);

      // Busy & disabled ToggleButtons block onclick + Enter/Space, preventDefault, and stopPropagation
      for (const inactiveProps of [
        { busy: true, disabled: false },
        { busy: false, disabled: true },
      ]) {
        target.innerHTML = '';
        parentClick.mockClear();
        const onToggleInactive = vi.fn();
        let boundInactive: HTMLButtonElement | null = null;
        const inactiveInst = mod.mount(mod.Harness, {
          target,
          props: {
            pressed: true,
            ...inactiveProps,
            onToggle: onToggleInactive,
            onReady: (el: HTMLButtonElement | null) => {
              boundInactive = el;
            },
          },
        });
        mod.flushSync();
        const inactiveButton = boundInactive as HTMLButtonElement | null;
        expect(inactiveButton).not.toBeNull();
        expect(inactiveButton!.hasAttribute('disabled')).toBe(false);
        expect(inactiveButton!.getAttribute('aria-disabled')).toBe('true');
        expect(inactiveButton!.getAttribute('aria-busy')).toBe(
          inactiveProps.busy ? 'true' : 'false',
        );

        const blockedEv = new Event('click', {
          bubbles: true,
          cancelable: true,
        });
        inactiveButton!.dispatchEvent(blockedEv);
        mod.flushSync();
        expect(blockedEv.defaultPrevented).toBe(true);
        expect(onToggleInactive).not.toHaveBeenCalled();
        expect(parentClick).not.toHaveBeenCalled();

        for (const key of ['Enter', ' ']) {
          const keyEv = Object.assign(
            new Event('keydown', { bubbles: true, cancelable: true }),
            { key },
          );
          inactiveButton!.dispatchEvent(keyEv);
          expect(keyEv.defaultPrevented).toBe(true);
        }
        await mod.unmount(inactiveInst);
      }
    } finally {
      for (const k of keys) {
        const desc = saved.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    }
  });
});
