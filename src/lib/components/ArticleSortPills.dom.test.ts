import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionExpired,
  isSessionExpired,
} from '#lib/client/session-auth.ts';
import { getToasts, removeToast } from '#lib/stores/toast.svelte.ts';
import { setupDomTestEnv, type DomTestEnv } from '#lib/test-utils/dom.ts';

const navMocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  refreshAll: vi.fn(async () => undefined),
}));

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

vi.mock('$app/navigation', () => navMocks);

vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/'),
    data: {
      globalSettings: {
        defaultArticleSort: 'ranked',
        defaultFeedFilter: 'all',
      },
    },
  },
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: csrfMocks.fetchWithCsrf,
}));

import ArticleSortPills from './ArticleSortPills.svelte';

describe('ArticleSortPills 401 session-expiry recovery', () => {
  let env: DomTestEnv;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    clearSessionExpired();
    csrfMocks.fetchWithCsrf.mockReset();
    navMocks.goto.mockReset();
    navMocks.refreshAll.mockReset();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env = setupDomTestEnv();
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    clearSessionExpired();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    env.cleanup();
  });

  it('offers a keyboard-accessible explanation and links for steering ranking', async () => {
    mounted = mount(ArticleSortPills, {
      target: env.container,
      props: { sort: 'ranked' },
    });
    flushSync();

    const details = env.container.querySelector<HTMLDetailsElement>(
      '[data-ranking-explanation]',
    )!;
    const summary = details.querySelector<HTMLElement>('summary')!;
    expect(summary.getAttribute('aria-label')).toBe('How ranking works');
    expect(details.hasAttribute('open')).toBe(false);
    summary.focus();
    // The DOM test environment does not implement native summary activation.
    details.setAttribute('open', '');
    expect(details.textContent).toMatch(
      /Unopened\s+articles are not treated as dislikes/,
    );
    expect(details.querySelector('a[href="/settings/memory"]')).not.toBeNull();
    const recovery = details.querySelector<HTMLAnchorElement>(
      'a[href="/recovery"]',
    )!;
    recovery.focus();
    recovery.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(details.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(navMocks.goto).not.toHaveBeenCalled();
  });

  it('marks session expired and shows actionable toast without raw Unauthorized text on HTTP 401', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ error: 'Unauthorized' }, { status: 401 }),
    );

    mounted = mount(ArticleSortPills, {
      target: env.container,
      props: {
        sort: 'newest',
        defaultSort: 'ranked',
        enableSaveDefault: true,
      },
    });
    flushSync();

    const saveBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-save-stream-default]',
    );
    expect(saveBtn).not.toBeNull();

    saveBtn!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(isSessionExpired()).toBe(true);
    });
    await tick();

    const toasts = getToasts();
    expect(toasts.some((t) => t.message.includes('Session expired'))).toBe(
      true,
    );
    expect(toasts.some((t) => t.message === 'Unauthorized')).toBe(false);
    expect(navMocks.refreshAll).not.toHaveBeenCalled();
  });

  it('invokes custom onSaveDefault without calling /api/settings, hides Save as default, and handles 401', async () => {
    const onSaveDefault = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      message: 'Session expired — sign in to save feed default sort.',
    });

    mounted = mount(ArticleSortPills, {
      target: env.container,
      props: {
        sort: 'oldest',
        defaultSort: 'ranked',
        enableSaveDefault: true,
        onSaveDefault,
      },
    });
    flushSync();

    const saveBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-save-stream-default]',
    );
    expect(saveBtn).not.toBeNull();

    saveBtn!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(isSessionExpired()).toBe(true);
    });
    await tick();

    expect(onSaveDefault).toHaveBeenCalledWith('oldest');
    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(navMocks.refreshAll).not.toHaveBeenCalled();
    expect(getToasts().some((t) => t.message.includes('Session expired'))).toBe(
      true,
    );

    // Clear session expired and succeed on retry
    clearSessionExpired();
    for (const toast of [...getToasts()]) {
      removeToast(toast.id);
    }
    onSaveDefault.mockResolvedValueOnce({
      ok: true,
      defaultSort: 'oldest',
    });

    saveBtn!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(
        env.container.querySelector('[data-save-stream-default]'),
      ).toBeNull();
    });

    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(navMocks.refreshAll).toHaveBeenCalledTimes(1);
    expect(getToasts().some((t) => t.message === 'Saved as default')).toBe(
      true,
    );
  });

  it('skips optimistic default update, toast, focus handoff, and refreshAll when onSaveDefault returns stale: true', async () => {
    const onSaveDefault = vi.fn().mockResolvedValueOnce({
      ok: true,
      stale: true,
      defaultSort: 'oldest',
    });

    mounted = mount(ArticleSortPills, {
      target: env.container,
      props: {
        sort: 'oldest',
        defaultSort: 'ranked',
        enableSaveDefault: true,
        onSaveDefault,
      },
    });
    flushSync();

    const saveBtn = env.container.querySelector<HTMLButtonElement>(
      '[data-save-stream-default]',
    );
    expect(saveBtn).not.toBeNull();
    saveBtn!.focus();

    saveBtn!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(onSaveDefault).toHaveBeenCalledWith('oldest');
    });
    await tick();

    // Button remains visible (optimisticSavedSort not applied), no toast, no refreshAll
    expect(
      env.container.querySelector('[data-save-stream-default]'),
    ).not.toBeNull();
    expect(getToasts()).toHaveLength(0);
    expect(navMocks.refreshAll).not.toHaveBeenCalled();
  });
});
