import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const csrfMocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  markSessionExpired: vi.fn(),
}));

const offlineMocks = vi.hoisted(() => ({
  reconcileMutedArticlesInCache: vi.fn(async () => undefined),
}));

const toastMocks = vi.hoisted(() => ({
  addToast: vi.fn(),
}));

vi.mock('#lib/client/csrf.ts', () => csrfMocks);
vi.mock('#lib/client/auth.ts', () => authMocks);
vi.mock('#lib/offline/index.ts', () => offlineMocks);
vi.mock('#lib/stores/toast.svelte.ts', () => toastMocks);

import { muteFeedRule } from './mute-rule';

describe('muteFeedRule', () => {
  const originalNavigator = globalThis.navigator;

  function setOnlineStatus(online: boolean): void {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: online },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    setOnlineStatus(true);
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
  });

  it('reconciles IndexedDB on mute and online undo', async () => {
    const fallbackArticles = [
      {
        id: 'art-1',
        feed_id: 'feed-1',
        url: 'https://example.com/1',
        title: 'Story 1',
      },
    ];
    csrfMocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          rule: 'author:Jane Doe',
          added: true,
          hiddenArticleIds: ['art-1', 'art-2'],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          rule: 'author:Jane Doe',
          removed: true,
          restoredArticleIds: ['art-1', 'art-2'],
          restoredCount: 2,
        }),
      );

    const onMuted = vi.fn();
    const onUndone = vi.fn();

    const result = await muteFeedRule({
      feedId: 'feed-1',
      field: 'author',
      value: 'Jane Doe',
      offlineScope: 'user-1',
      fallbackArticles,
      onMuted,
      onUndone,
    });

    expect(result).toEqual({
      status: 'muted',
      rule: 'author:Jane Doe',
      added: true,
      hiddenArticleIds: ['art-1', 'art-2'],
    });
    expect(offlineMocks.reconcileMutedArticlesInCache).toHaveBeenCalledWith(
      'user-1',
      {
        articleIds: ['art-1', 'art-2'],
        action: 'mute',
        rule: 'author:Jane Doe',
        fallbackArticles,
      },
    );
    expect(onMuted).toHaveBeenCalledWith(result);

    const toastAction = toastMocks.addToast.mock.calls[0]?.[3] as
      { label: string; run: () => Promise<void> } | undefined;
    expect(toastAction?.label).toBe('Undo');

    await toastAction?.run();

    expect(csrfMocks.fetchWithCsrf).toHaveBeenNthCalledWith(
      2,
      '/api/feeds/feed-1/mute-rule',
      expect.objectContaining({
        method: 'DELETE',
      }),
    );
    expect(offlineMocks.reconcileMutedArticlesInCache).toHaveBeenNthCalledWith(
      2,
      'user-1',
      {
        articleIds: ['art-1', 'art-2'],
        action: 'undo',
        rule: 'author:Jane Doe',
        fallbackArticles,
      },
    );
    expect(onUndone).toHaveBeenCalledWith({
      rule: 'author:Jane Doe',
      removed: true,
      restoredArticleIds: ['art-1', 'art-2'],
      restoredCount: 2,
    });
    expect(toastMocks.addToast).toHaveBeenLastCalledWith(
      'Unmuted author "Jane Doe"',
      'info',
    );
  });

  it('guards Undo when navigator.onLine is false by showing a warning toast without sending DELETE', async () => {
    csrfMocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: true,
        rule: 'tag:sports',
        added: true,
        hiddenArticleIds: ['art-1'],
      }),
    );

    const onUndone = vi.fn();

    await muteFeedRule({
      feedId: 'feed-1',
      field: 'tag',
      value: 'sports',
      offlineScope: 'user-1',
      onUndone,
    });

    const toastAction = toastMocks.addToast.mock.calls[0]?.[3] as
      { label: string; run: () => Promise<void> } | undefined;
    expect(toastAction?.label).toBe('Undo');

    csrfMocks.fetchWithCsrf.mockClear();
    offlineMocks.reconcileMutedArticlesInCache.mockClear();
    toastMocks.addToast.mockClear();

    setOnlineStatus(false);
    await toastAction?.run();

    expect(csrfMocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(offlineMocks.reconcileMutedArticlesInCache).not.toHaveBeenCalled();
    expect(onUndone).not.toHaveBeenCalled();
    expect(toastMocks.addToast).toHaveBeenCalledWith(
      'Undoing mute requires an internet connection',
      'warning',
    );
  });
});
