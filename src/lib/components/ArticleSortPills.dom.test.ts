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
});
