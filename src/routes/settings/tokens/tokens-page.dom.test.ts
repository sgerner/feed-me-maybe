import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';
import { createReactiveProps } from '#lib/test-utils/reactive-props.svelte.ts';

async function flushDom(): Promise<void> {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockState = vi.hoisted(() => ({
  url: new URL('http://localhost/settings/tokens'),
  refreshAll: vi.fn(async () => undefined),
  addToast: vi.fn(),
  fetchWithCsrf: vi.fn(),
}));

vi.mock('svelte/transition', () => ({
  fly: () => ({ duration: 0 }),
}));

vi.mock('$app/state', () => ({
  page: {
    get url() {
      return mockState.url;
    },
    state: {},
    data: { userId: 'admin', sessionId: 'sess-1' },
  },
}));

vi.mock('$app/navigation', () => ({
  refreshAll: mockState.refreshAll,
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: mockState.fetchWithCsrf,
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: mockState.addToast,
}));

import TokensPage from './+page.svelte';

interface TokenFixture {
  id: string;
  name: string;
  tokenPrefix: string;
  scope: 'feeds' | 'api';
  lastUsedAt: number | null;
  createdAt: number;
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

function createTokenFixtures(): TokenFixture[] {
  return [
    {
      id: 'tok-1',
      name: 'NetNewsWire iPhone',
      tokenPrefix: 'fmm_alpha123',
      scope: 'feeds',
      lastUsedAt: null,
      createdAt: 1_710_000_000_000,
    },
    {
      id: 'tok-2',
      name: 'Raycast Digest',
      tokenPrefix: 'fmm_beta4567',
      scope: 'api',
      lastUsedAt: 1_710_050_000_000,
      createdAt: 1_710_010_000_000,
    },
  ];
}

function dispatchKeydown(
  target: EventTarget,
  key: string,
  options: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...options,
  });
  target.dispatchEvent(event);
  return event;
}

describe('Tokens page keyboard navigation and focus retention', () => {
  let dom: DomTestEnv;
  let storage: MemoryStorage;
  let mounted: ReturnType<typeof mount> | null = null;
  let restoreSetAttribute: (() => void) | null = null;

  beforeEach(() => {
    dom = setupDomTestEnv();
    storage = new MemoryStorage();
    vi.stubGlobal('sessionStorage', storage);
    Object.defineProperty(dom.window, 'sessionStorage', {
      value: storage,
      configurable: true,
    });

    // Simulate native browser behavior (WCAG Failure F55): setting native
    // `disabled` on the focused element immediately blurs focus to BODY.
    const elementProto = (dom.window as unknown as { Element: typeof Element })
      .Element.prototype;
    const origSetAttribute = elementProto.setAttribute;
    elementProto.setAttribute = function (
      this: Element,
      name: string,
      value: string,
    ) {
      origSetAttribute.call(this, name, value);
      if (
        name.toLowerCase() === 'disabled' &&
        dom.document.activeElement === this
      ) {
        (this as HTMLElement).blur();
      }
    };
    restoreSetAttribute = () => {
      elementProto.setAttribute = origSetAttribute;
    };

    mockState.url = new URL('http://localhost/settings/tokens');
    mockState.refreshAll.mockReset().mockResolvedValue(undefined);
    mockState.addToast.mockReset();
    mockState.fetchWithCsrf.mockReset();
  });

  afterEach(() => {
    if (mounted) {
      void unmount(mounted);
      mounted = null;
    }
    restoreSetAttribute?.();
    restoreSetAttribute = null;
    vi.unstubAllGlobals();
    dom.cleanup();
  });

  async function mountPage(tokens: TokenFixture[] = createTokenFixtures()) {
    const target = dom.document.createElement('div');
    dom.document.body.appendChild(target);
    const reactiveProps = createReactiveProps({
      data: {
        tokens,
        categories: ['Systems', 'Tech'],
        savedSearches: [],
      },
    });
    mounted = mount(TokensPage, {
      target,
      props: reactiveProps,
    });
    await flushDom();
    return { target, reactiveProps };
  }

  it('restores focus to #create-token-heading when dismissing the revealed secret banner', async () => {
    mockState.fetchWithCsrf.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          secret: 'fmm_new_secret_value_123456',
          token: {
            id: 'tok-new',
            name: 'CLI Script',
            tokenPrefix: 'fmm_new_secr',
            scope: 'api',
            lastUsedAt: null,
            createdAt: 1_710_100_000_000,
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const { target } = await mountPage([]);
    const nameInput = target.querySelector<HTMLInputElement>('#token-name')!;
    const submitBtn = target.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    nameInput.value = 'CLI Script';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushDom();

    submitBtn.focus();
    submitBtn.click();
    await flushDom();
    await flushDom();

    const secretHeading = target.querySelector<HTMLElement>(
      '#created-token-secret-heading',
    )!;
    expect(secretHeading).toBeTruthy();
    expect(dom.document.activeElement).toBe(secretHeading);

    const dismissBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Dismiss')!;
    expect(dismissBtn).toBeTruthy();

    dismissBtn.focus();
    dismissBtn.click();
    await flushDom();

    expect(target.querySelector('#created-token-secret-heading')).toBeNull();
    const createHeading = target.querySelector<HTMLElement>(
      '#create-token-heading',
    )!;
    expect(dom.document.activeElement).toBe(createHeading);
    expect(dom.document.activeElement).not.toBe(dom.document.body);
  });

  it('keeps Create token focusable with aria-disabled and aria-busy while creating, blocks duplicate submits, retains focus on error, and does not hijack moved focus', async () => {
    const firstPending = deferred<Response>();
    mockState.fetchWithCsrf.mockReturnValueOnce(firstPending.promise);

    const { target } = await mountPage([]);
    const nameInput = target.querySelector<HTMLInputElement>('#token-name')!;
    const submitBtn = target.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const form = submitBtn.closest('form')!;

    nameInput.value = 'Laptop Reader';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushDom();

    submitBtn.focus();
    submitBtn.click();
    await flushDom();

    // Must not use native disabled; must remain focused with aria-disabled & aria-busy.
    expect(submitBtn.hasAttribute('disabled')).toBe(false);
    expect(submitBtn.getAttribute('aria-disabled')).toBe('true');
    expect(submitBtn.getAttribute('aria-busy')).toBe('true');
    expect(dom.document.activeElement).toBe(submitBtn);

    // Duplicate click, Enter/Space keydown, and form submit must be guarded.
    submitBtn.click();
    const enterEv = dispatchKeydown(submitBtn, 'Enter');
    const spaceEv = dispatchKeydown(submitBtn, ' ');
    const submitEv = new Event('submit', { bubbles: true, cancelable: true });
    form.dispatchEvent(submitEv);
    await flushDom();

    expect(enterEv.defaultPrevented).toBe(true);
    expect(spaceEv.defaultPrevented).toBe(true);
    expect(submitEv.defaultPrevented).toBe(true);
    expect(mockState.fetchWithCsrf).toHaveBeenCalledTimes(1);

    // Resolve with error -> focus stays on submit button (not BODY).
    firstPending.resolve(
      new Response(JSON.stringify({ error: 'Duplicate name' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushDom();
    await flushDom();

    expect(submitBtn.getAttribute('aria-busy')).toBe('false');
    expect(submitBtn.getAttribute('aria-disabled')).toBe('false');
    expect(dom.document.activeElement).toBe(submitBtn);

    // Second request: user moves focus elsewhere before async completion -> must not hijack focus.
    const secondPending = deferred<Response>();
    mockState.fetchWithCsrf.mockReturnValueOnce(secondPending.promise);

    submitBtn.focus();
    submitBtn.click();
    await flushDom();

    const streamSelect =
      target.querySelector<HTMLSelectElement>('#builder-stream')!;
    streamSelect.focus();
    expect(dom.document.activeElement).toBe(streamSelect);

    secondPending.resolve(
      new Response(
        JSON.stringify({
          secret: 'fmm_background_secret_7890',
          token: {
            id: 'tok-bg',
            name: 'Laptop Reader',
            tokenPrefix: 'fmm_backgrou',
            scope: 'feeds',
            lastUsedAt: null,
            createdAt: 1_710_100_000_000,
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    await flushDom();
    await flushDom();

    expect(dom.document.activeElement).toBe(streamSelect);
  });

  it('keeps Create and attach feeds token focusable with aria-disabled during async request and respects focus guard', async () => {
    const pending = deferred<Response>();
    mockState.fetchWithCsrf.mockReturnValueOnce(pending.promise);

    const { target } = await mountPage([]);
    const createAttachBtn = target.querySelector<HTMLButtonElement>(
      '[data-create-and-attach-token]',
    )!;

    createAttachBtn.focus();
    createAttachBtn.click();
    await flushDom();

    expect(createAttachBtn.hasAttribute('disabled')).toBe(false);
    expect(createAttachBtn.getAttribute('aria-disabled')).toBe('true');
    expect(createAttachBtn.getAttribute('aria-busy')).toBe('true');
    expect(dom.document.activeElement).toBe(createAttachBtn);

    // Duplicate activations blocked while busy
    createAttachBtn.click();
    const enterEv = dispatchKeydown(createAttachBtn, 'Enter');
    expect(enterEv.defaultPrevented).toBe(true);
    expect(mockState.fetchWithCsrf).toHaveBeenCalledTimes(1);

    // Resolve with error -> focus retained on button
    pending.resolve(
      new Response(JSON.stringify({ error: 'Server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushDom();
    await flushDom();

    expect(createAttachBtn.getAttribute('aria-busy')).toBe('false');
    expect(dom.document.activeElement).toBe(createAttachBtn);
  });

  it('wraps inline revoke controls in a labeled group with Escape dismissal, modal guard, and aria-disabled focus retention', async () => {
    const { target, reactiveProps } = await mountPage();

    const revokeBtn1 = target.querySelector<HTMLButtonElement>(
      '[data-token-revoke="tok-1"]',
    )!;
    revokeBtn1.focus();
    revokeBtn1.click();
    await flushDom();

    const confirmBtn = target.querySelector<HTMLButtonElement>(
      '[data-token-confirm-revoke="tok-1"]',
    )!;
    const group = confirmBtn.closest<HTMLElement>('[role="group"]')!;
    expect(group).toBeTruthy();
    expect(group.getAttribute('aria-label')).toBe(
      'Confirm revoking token NetNewsWire iPhone',
    );
    expect(dom.document.activeElement).toBe(confirmBtn);

    // Escape is ignored while a modal dialog is open.
    const fakeModal = dom.document.createElement('div');
    fakeModal.setAttribute('aria-modal', 'true');
    dom.document.body.appendChild(fakeModal);

    dispatchKeydown(confirmBtn, 'Escape');
    await flushDom();
    expect(
      target.querySelector('[data-token-confirm-revoke="tok-1"]'),
    ).toBeTruthy();

    fakeModal.remove();

    // Escape inside the group cancels revocation and restores focus to Revoke.
    dispatchKeydown(confirmBtn, 'Escape');
    await flushDom();

    expect(
      target.querySelector('[data-token-confirm-revoke="tok-1"]'),
    ).toBeNull();
    const restoredRevokeBtn = target.querySelector<HTMLButtonElement>(
      '[data-token-revoke="tok-1"]',
    )!;
    expect(dom.document.activeElement).toBe(restoredRevokeBtn);

    // Re-open revoke confirmation and test in-flight aria-disabled retention & guards.
    restoredRevokeBtn.click();
    await flushDom();

    const confirmBtn2 = target.querySelector<HTMLButtonElement>(
      '[data-token-confirm-revoke="tok-1"]',
    )!;
    const cancelBtn = Array.from(
      confirmBtn2
        .closest('[role="group"]')!
        .querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;

    const pendingDelete = deferred<Response>();
    mockState.fetchWithCsrf.mockReturnValueOnce(pendingDelete.promise);

    confirmBtn2.focus();
    confirmBtn2.click();
    await flushDom();

    // Neither button uses native disabled; both expose aria-disabled="true".
    expect(confirmBtn2.hasAttribute('disabled')).toBe(false);
    expect(confirmBtn2.getAttribute('aria-disabled')).toBe('true');
    expect(confirmBtn2.getAttribute('aria-busy')).toBe('true');
    expect(cancelBtn.hasAttribute('disabled')).toBe(false);
    expect(cancelBtn.getAttribute('aria-disabled')).toBe('true');
    expect(dom.document.activeElement).toBe(confirmBtn2);

    // Escape, click, and Enter/Space on Cancel or Confirm are blocked while revoking.
    dispatchKeydown(confirmBtn2, 'Escape');
    cancelBtn.click();
    const cancelEnter = dispatchKeydown(cancelBtn, 'Enter');
    const cancelSpace = dispatchKeydown(cancelBtn, ' ');
    confirmBtn2.click();
    await flushDom();

    expect(cancelEnter.defaultPrevented).toBe(true);
    expect(cancelSpace.defaultPrevented).toBe(true);
    expect(mockState.fetchWithCsrf).toHaveBeenCalledTimes(1);
    expect(
      target.querySelector('[data-token-confirm-revoke="tok-1"]'),
    ).toBeTruthy();

    // Error retains focus on Confirm revoke.
    pendingDelete.resolve(
      new Response(JSON.stringify({ error: 'Revoke failed' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushDom();
    await flushDom();

    expect(confirmBtn2.getAttribute('aria-busy')).toBe('false');
    expect(dom.document.activeElement).toBe(confirmBtn2);

    // Successful revoke removes tok-1 and restores focus to remaining tok-2 Revoke button.
    mockState.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    mockState.refreshAll.mockImplementationOnce(async () => {
      reactiveProps.data = {
        tokens: [createTokenFixtures()[1]],
        categories: ['Systems', 'Tech'],
        savedSearches: [],
      };
    });

    confirmBtn2.focus();
    confirmBtn2.click();
    await flushDom();
    await flushDom();

    const remainingRevokeBtn = target.querySelector<HTMLButtonElement>(
      '[data-token-revoke="tok-2"]',
    )!;
    expect(dom.document.activeElement).toBe(remainingRevokeBtn);
  });

  it('does not hijack focus when revoke completes after the user moves focus elsewhere', async () => {
    const pendingDelete = deferred<Response>();
    mockState.fetchWithCsrf.mockReturnValueOnce(pendingDelete.promise);

    const { target, reactiveProps } = await mountPage();
    const revokeBtn = target.querySelector<HTMLButtonElement>(
      '[data-token-revoke="tok-1"]',
    )!;
    revokeBtn.click();
    await flushDom();

    const confirmBtn = target.querySelector<HTMLButtonElement>(
      '[data-token-confirm-revoke="tok-1"]',
    )!;
    confirmBtn.focus();
    confirmBtn.click();
    await flushDom();

    const nameInput = target.querySelector<HTMLInputElement>('#token-name')!;
    nameInput.focus();
    expect(dom.document.activeElement).toBe(nameInput);

    mockState.refreshAll.mockImplementationOnce(async () => {
      reactiveProps.data = {
        tokens: [createTokenFixtures()[1]],
        categories: ['Systems', 'Tech'],
        savedSearches: [],
      };
    });
    pendingDelete.resolve(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await flushDom();
    await flushDom();

    expect(dom.document.activeElement).toBe(nameInput);
  });

  it('exposes the API usage <pre> block as a keyboard-focusable labeled region', async () => {
    const { target } = await mountPage([]);
    const pre = target.querySelector<HTMLPreElement>('pre')!;
    expect(pre).toBeTruthy();
    expect(pre.getAttribute('role')).toBe('region');
    expect(pre.getAttribute('aria-labelledby')).toBe('api-usage-heading');
    expect(pre.getAttribute('tabindex')).toBe('0');

    pre.focus();
    expect(dom.document.activeElement).toBe(pre);
  });
});
