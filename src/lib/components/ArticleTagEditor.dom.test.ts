import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const mocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  markSessionExpired: vi.fn(),
  clearSessionExpired: vi.fn(),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: mocks.fetchWithCsrf,
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: mocks.addToast,
}));

vi.mock('#lib/client/session-auth.ts', () => ({
  markSessionExpired: mocks.markSessionExpired,
  clearSessionExpired: mocks.clearSessionExpired,
}));

import ArticleTagEditor from './ArticleTagEditor.svelte';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setOnlineState(online: boolean): void {
  vi.stubGlobal('navigator', { onLine: online });
}

function setInputValue(
  env: DomTestEnv,
  input: HTMLInputElement,
  value: string,
): void {
  input.value = value;
  input.dispatchEvent(new env.window.Event('input', { bubbles: true }));
  flushSync();
}

describe('ArticleTagEditor hardening (timeout, session expiry, offline, touch/keyboard)', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    mocks.fetchWithCsrf.mockReset();
    mocks.addToast.mockReset();
    mocks.markSessionExpired.mockReset();
    mocks.clearSessionExpired.mockReset();
    env = setupDomTestEnv();
    setOnlineState(true);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    env.cleanup();
    vi.unstubAllGlobals();
  });

  function mountEditor(
    props: Partial<{
      articleId: string;
      tags: string[];
      suggestions: string[];
      compact: boolean;
      disabled: boolean;
      onTagsChange: (articleId: string, nextTags: string[]) => void;
    }> = {},
  ) {
    const onTagsChange = props.onTagsChange ?? vi.fn();
    mounted = mount(ArticleTagEditor, {
      target: env.container,
      props: {
        articleId: props.articleId ?? 'article-1',
        tags: props.tags ?? ['tech'],
        suggestions: props.suggestions ?? ['reading', 'science', 'tech'],
        compact: props.compact ?? false,
        disabled: props.disabled ?? false,
        onTagsChange,
      },
    });
    flushSync();
    return { onTagsChange };
  }

  async function openTagEditor(): Promise<HTMLInputElement> {
    const trigger = env.container.querySelector(
      '[data-article-tag-add-trigger]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    trigger!.click();
    flushSync();
    await tick();
    const input = env.container.querySelector(
      '[data-article-tag-input]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    return input!;
  }

  it('uses default CSRF timeout (omits timeoutMs: null) and recovers busy state after timeout/abort', async () => {
    mocks.fetchWithCsrf
      .mockRejectedValueOnce(
        new DOMException('Request timed out', 'TimeoutError'),
      )
      .mockResolvedValueOnce(jsonResponse({ tags: ['tech', 'reading'] }, 200));

    const { onTagsChange } = mountEditor();
    const input = await openTagEditor();
    setInputValue(env, input, 'reading');

    const submitBtn = env.container.querySelector(
      '[data-article-tag-submit]',
    ) as HTMLButtonElement;
    submitBtn.click();
    await vi.waitFor(() => {
      expect(mocks.addToast).toHaveBeenCalledWith('Failed to add tag', 'error');
    });
    flushSync();

    // First call must not disable the default CSRF fetch timeout.
    const firstInit = mocks.fetchWithCsrf.mock.calls[0]?.[1] as
      { timeoutMs?: number | null } | undefined;
    expect(firstInit).toBeDefined();
    expect(firstInit?.timeoutMs).toBeUndefined();

    // busy must be reset so the user can retry immediately.
    expect(input.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);

    submitBtn.click();
    await vi.waitFor(() => {
      expect(onTagsChange).toHaveBeenCalledWith('article-1', [
        'tech',
        'reading',
      ]);
    });
    expect(mocks.clearSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('marks session expired on 401 and clears session expiry on 200 for add and remove', async () => {
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ tags: ['tech', 'science'] }, 200))
      .mockResolvedValueOnce(jsonResponse({ error: 'Unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ tags: [] }, 200));

    const { onTagsChange } = mountEditor();
    const input = await openTagEditor();
    setInputValue(env, input, 'science');

    const submitBtn = env.container.querySelector(
      '[data-article-tag-submit]',
    ) as HTMLButtonElement;

    // 1. Add tag -> 401
    submitBtn.click();
    await vi.waitFor(() => {
      expect(mocks.markSessionExpired).toHaveBeenCalledTimes(1);
    });
    expect(mocks.clearSessionExpired).not.toHaveBeenCalled();
    expect(onTagsChange).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith('Unauthorized', 'error');

    // 2. Add tag -> 200
    submitBtn.click();
    await vi.waitFor(() => {
      expect(mocks.clearSessionExpired).toHaveBeenCalledTimes(1);
    });
    expect(onTagsChange).toHaveBeenCalledWith('article-1', ['tech', 'science']);

    // 3. Remove tag -> 401 (also verify default timeoutMs is preserved on DELETE)
    const removeBtn = env.container.querySelector(
      '[data-article-tag-remove="tech"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    await vi.waitFor(() => {
      expect(mocks.markSessionExpired).toHaveBeenCalledTimes(2);
    });
    const deleteInit = mocks.fetchWithCsrf.mock.calls[2]?.[1] as
      { method?: string; timeoutMs?: number | null } | undefined;
    expect(deleteInit?.method).toBe('DELETE');
    expect(deleteInit?.timeoutMs).toBeUndefined();

    // 4. Remove tag -> 200
    removeBtn.click();
    await vi.waitFor(() => {
      expect(mocks.clearSessionExpired).toHaveBeenCalledTimes(2);
    });
    expect(onTagsChange).toHaveBeenLastCalledWith('article-1', []);
  });

  it('reactively disables tagging and closes an open editor when going offline, and re-enables online', async () => {
    mountEditor();

    // Open editor and type text
    const input = await openTagEditor();
    setInputValue(env, input, 'draft-tag');
    expect(
      env.container.querySelector('[data-article-tag-input]'),
    ).not.toBeNull();
    expect(
      env.container.querySelector('[data-article-tag-remove="tech"]'),
    ).not.toBeNull();

    // Go offline
    setOnlineState(false);
    env.window.dispatchEvent(new env.window.Event('offline'));
    flushSync();
    await tick();

    // Editor closes and mutation controls disappear while tag pill remains visible
    expect(env.container.querySelector('[data-article-tag-input]')).toBeNull();
    expect(
      env.container.querySelector('[data-article-tag-add-trigger]'),
    ).toBeNull();
    expect(
      env.container.querySelector('[data-article-tag-remove="tech"]'),
    ).toBeNull();
    expect(
      env.container.querySelector('[data-article-tag-pill="tech"]'),
    ).not.toBeNull();

    // Come back online
    setOnlineState(true);
    env.window.dispatchEvent(new env.window.Event('online'));
    flushSync();
    await tick();

    expect(
      env.container.querySelector('[data-article-tag-add-trigger]'),
    ).not.toBeNull();
    expect(
      env.container.querySelector('[data-article-tag-remove="tech"]'),
    ).not.toBeNull();

    // Re-opening starts with cleared input
    const reopened = await openTagEditor();
    expect(reopened.value).toBe('');
  });

  it('blocks open, submit, and remove when navigator.onLine is false even before offline event fires', async () => {
    mountEditor();
    const input = await openTagEditor();
    setInputValue(env, input, 'science');

    // Flip navigator.onLine without firing the window offline event
    setOnlineState(false);

    const submitBtn = env.container.querySelector(
      '[data-article-tag-submit]',
    ) as HTMLButtonElement;
    submitBtn.click();
    flushSync();
    await tick();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(env.container.querySelector('[data-article-tag-input]')).toBeNull();

    // Recover online, then flip offline before clicking remove
    setOnlineState(true);
    env.window.dispatchEvent(new env.window.Event('online'));
    flushSync();
    await tick();

    setOnlineState(false);
    const removeBtn = env.container.querySelector(
      '[data-article-tag-remove="tech"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    flushSync();
    await tick();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
  });

  it('activates suggestions via onclick (not mousedown) and keyboard ArrowDown + Enter', async () => {
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(jsonResponse({ tags: ['tech', 'reading'] }, 200))
      .mockResolvedValueOnce(jsonResponse({ tags: ['tech', 'science'] }, 200));

    const { onTagsChange } = mountEditor();
    const input = await openTagEditor();

    const readingOption = env.container.querySelector(
      '[data-article-tag-suggestion="reading"]',
    ) as HTMLButtonElement | null;
    expect(readingOption).not.toBeNull();

    // mousedown only prevents default blur and does not submit
    const mouseDownEvent = new env.window.Event('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    readingOption!.dispatchEvent(mouseDownEvent);
    flushSync();
    expect(mouseDownEvent.defaultPrevented).toBe(true);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // onclick submits the suggestion
    readingOption!.click();
    await vi.waitFor(() => {
      expect(onTagsChange).toHaveBeenCalledWith('article-1', [
        'tech',
        'reading',
      ]);
    });

    // Keyboard ArrowDown twice -> selects second suggestion ('science'), Enter submits
    const down1 = Object.assign(
      new env.window.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'ArrowDown' },
    );
    input.dispatchEvent(down1);
    flushSync();
    const down2 = Object.assign(
      new env.window.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'ArrowDown' },
    );
    input.dispatchEvent(down2);
    flushSync();

    const scienceOption = env.container.querySelector(
      '[data-article-tag-suggestion="science"]',
    ) as HTMLButtonElement;
    expect(scienceOption.getAttribute('aria-selected')).toBe('true');

    const enterEvent = Object.assign(
      new env.window.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Enter' },
    );
    input.dispatchEvent(enterEvent);
    await vi.waitFor(() => {
      expect(onTagsChange).toHaveBeenCalledWith('article-1', [
        'tech',
        'science',
      ]);
    });
  });

  it('closes the open editor and clears typed text when Cancel is clicked', async () => {
    mountEditor();
    const input = await openTagEditor();
    setInputValue(env, input, 'unfinished-tag');

    const cancelBtn = env.container.querySelector(
      '[data-article-tag-cancel]',
    ) as HTMLButtonElement | null;
    expect(cancelBtn).not.toBeNull();

    cancelBtn!.click();
    flushSync();
    await tick();

    expect(env.container.querySelector('[data-article-tag-input]')).toBeNull();
    expect(
      env.container.querySelector('[data-article-tag-add-trigger]'),
    ).not.toBeNull();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

    // Re-opening confirms typed text was cleared
    const reopened = await openTagEditor();
    expect(reopened.value).toBe('');
  });

  it('exports openEditor to focus the tag input and invokes onClose on Escape and Cancel but not blur', async () => {
    const onClose = vi.fn();
    const instance = mount(ArticleTagEditor, {
      target: env.container,
      props: {
        articleId: 'article-1',
        tags: ['tech'],
        suggestions: ['reading'],
        onClose,
      },
    }) as ReturnType<typeof ArticleTagEditor>;
    mounted = instance;
    flushSync();

    expect(await instance.openEditor({ scrollIntoView: true })).toBe(true);
    flushSync();

    const input = env.container.querySelector<HTMLInputElement>(
      '[data-article-tag-input]',
    );
    expect(input).not.toBeNull();
    expect(env.document.activeElement).toBe(input);

    // Escape closes editor and notifies onClose
    const escEvent = Object.assign(
      new env.window.Event('keydown', { bubbles: true, cancelable: true }),
      { key: 'Escape' },
    );
    input!.dispatchEvent(escEvent);
    flushSync();
    await tick();

    expect(escEvent.defaultPrevented).toBe(true);
    expect(env.container.querySelector('[data-article-tag-input]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Cancel also notifies onClose
    expect(await instance.openEditor()).toBe(true);
    flushSync();
    const cancelBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-article-tag-cancel]',
    )!;
    cancelBtn.click();
    flushSync();
    await tick();
    expect(onClose).toHaveBeenCalledTimes(2);

    // Blur closes empty editor without calling onClose
    expect(await instance.openEditor()).toBe(true);
    flushSync();
    const inputAfterReopen = env.container.querySelector<HTMLInputElement>(
      '[data-article-tag-input]',
    )!;
    inputAfterReopen.dispatchEvent(
      new env.window.Event('blur', { bubbles: false }),
    );
    flushSync();
    await tick();
    expect(env.container.querySelector('[data-article-tag-input]')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(2);

    // Offline blocks openEditor
    setOnlineState(false);
    expect(await instance.openEditor()).toBe(false);
    flushSync();
    expect(env.container.querySelector('[data-article-tag-input]')).toBeNull();
  });
});
