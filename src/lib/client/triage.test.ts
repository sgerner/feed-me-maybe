import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  enqueueOfflineMutation: vi.fn(),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
}));

vi.mock('$app/navigation', () => ({
  goto: mocks.goto,
  invalidate: mocks.invalidate,
}));
vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));
vi.mock('#lib/offline/index.ts', () => ({
  enqueueOfflineMutation: mocks.enqueueOfflineMutation,
  applyMutationToCachedArticle: mocks.applyMutationToCachedArticle,
  cacheArticles: mocks.cacheArticles,
}));

import {
  executeArticleTriage,
  shareArticleLink,
  toOfflineMutationType,
  toStateAction,
  triageActionLabel,
} from './triage';

describe('shared client triage helper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.goto.mockImplementation(async () => undefined);
    mocks.applyMutationToCachedArticle.mockImplementation(
      async () => undefined,
    );
    mocks.cacheArticles.mockImplementation(async () => undefined);
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps triage actions to server state actions, offline types, and labels', () => {
    expect(toStateAction('thumbs_down')).toBe('reject');
    expect(toStateAction('unthumbs_up')).toBe('unthumbs_up');
    expect(toStateAction('unread')).toBe('unread');
    expect(toOfflineMutationType('boost')).toBe('boost');
    expect(toOfflineMutationType('unthumbs_up')).toBe('unthumbs_up');
    expect(triageActionLabel('unread')).toBe('Marked as unread');
    expect(triageActionLabel('unthumbs_up')).toBe('Like removed');
  });

  it('queues offline mutations when disconnected without calling fetch', async () => {
    vi.stubGlobal('navigator', { onLine: false });

    const result = await executeArticleTriage({
      articleId: 'a-1',
      action: 'thumbs_up',
      scope: 'user-1',
      visibleArticleIds: ['a-1', 'a-2'],
    });

    expect(result).toEqual({ mode: 'offline' });
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-1',
      type: 'thumbs_up',
      visibleArticleIds: ['a-1', 'a-2'],
    });
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Action queued — will sync when you’re online',
      'info',
    );
  });

  it('executes online state mutation, updates cache, invalidates counts, and supports undo', async () => {
    const onUndo = vi.fn();
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-1',
          changes: [{ changed: true, after: { read: false } }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ restoredArticleIds: ['a-1'], conflicts: [] }),
      );

    const result = await executeArticleTriage({
      articleId: 'a-1',
      action: 'unread',
      scope: 'user-1',
      onUndo,
    });

    expect(result.mode).toBe('online');
    expect(result.operationId).toBe('op-1');
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-1',
      'a-1',
      'unread',
    );
    expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Marked as unread',
      'success',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );

    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    expect(onUndo).toHaveBeenCalledOnce();
    expect(mocks.invalidate).toHaveBeenCalledTimes(2);
    expect(mocks.addToast).toHaveBeenLastCalledWith('Action undone', 'success');
  });

  it('copies article link via clipboard when navigator.share is unavailable', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { onLine: true, clipboard: { writeText } });

    await shareArticleLink(
      { title: 'Title', url: 'https://example.com/a' },
      'Link copied',
    );

    expect(writeText).toHaveBeenCalledWith('https://example.com/a');
    expect(mocks.addToast).toHaveBeenCalledWith('Link copied', 'success');
  });

  it('toasts once and redirects with sanitized returnTo on online 401 triage and undo responses', async () => {
    vi.stubGlobal('window', {
      location: { pathname: '/saved', search: '?page=2', hash: '' },
    });
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    await expect(
      executeArticleTriage({
        articleId: 'a-401',
        action: 'save',
        scope: 'user-1',
      }),
    ).rejects.toMatchObject({ name: 'UnauthorizedError' });

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Fsaved%3Fpage%3D2',
      { replace: true },
    );

    vi.clearAllMocks();
    const onUndo = vi.fn();
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-401',
          changes: [{ changed: true, after: { saved: true } }],
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        }),
      );

    await executeArticleTriage({
      articleId: 'a-401',
      action: 'save',
      scope: 'user-1',
      onUndo,
    });
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    mocks.addToast.mockClear();

    await undoAction.run();
    expect(onUndo).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.goto).toHaveBeenCalledWith(
      '/login?returnTo=%2Fsaved%3Fpage%3D2',
      { replace: true },
    );
    vi.unstubAllGlobals();
  });

  it('tracks online save in the server timestamp domain, clears protection on Undo, and rolls back on failure', async () => {
    const { clearOnlineSaves, getProtectedOnlineSaveIds } =
      await import('#lib/offline/online-saves.ts');
    clearOnlineSaves();

    const serverSavedAt = 1_800_000_050_000;
    const onUndo = vi.fn();
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-save-1',
          changes: [
            {
              changed: true,
              createdAt: serverSavedAt,
              after: {
                read: false,
                saved: true,
                savedAt: serverSavedAt,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ restoredArticleIds: ['art-save-1'], conflicts: [] }),
      );

    await executeArticleTriage({
      articleId: 'art-save-1',
      action: 'save',
      scope: 'user-save',
      cacheSnapshot: {
        id: 'art-save-1',
        url: 'https://www.reddit.com/r/rust/comments/abc/post',
        external_url: 'https://publisher.example/post',
        comments_url: 'https://www.reddit.com/r/rust/comments/abc/post/',
        title: 'Saved Linkpost',
      },
      onUndo,
    });

    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-save', [
      expect.objectContaining({
        id: 'art-save-1',
        saved: true,
        external_url: 'https://publisher.example/post',
        comments_url: 'https://www.reddit.com/r/rust/comments/abc/post/',
      }),
    ]);

    // Protected against stale snapshots taken at or before serverSavedAt, but not newer snapshots
    expect(
      getProtectedOnlineSaveIds('user-save', serverSavedAt - 1_000).has(
        'art-save-1',
      ),
    ).toBe(true);
    expect(
      getProtectedOnlineSaveIds('user-save', serverSavedAt).has('art-save-1'),
    ).toBe(true);
    expect(
      getProtectedOnlineSaveIds('user-save', serverSavedAt + 1_000).has(
        'art-save-1',
      ),
    ).toBe(false);

    // Undoing the save clears settled online-save protection immediately
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    expect(onUndo).toHaveBeenCalledOnce();
    expect(
      getProtectedOnlineSaveIds('user-save', serverSavedAt - 1_000).has(
        'art-save-1',
      ),
    ).toBe(false);

    // Failed online save rolls back in-flight protection and optimistic cached bookmark
    mocks.fetchWithCsrf.mockRejectedValueOnce(new Error('Network down'));
    await expect(
      executeArticleTriage({
        articleId: 'art-save-fail',
        action: 'save',
        scope: 'user-save',
      }),
    ).rejects.toThrow('Network down');
    expect(getProtectedOnlineSaveIds('user-save').has('art-save-fail')).toBe(
      false,
    );
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-save',
      'art-save-fail',
      'unsave',
    );
    clearOnlineSaves();
  });
});
