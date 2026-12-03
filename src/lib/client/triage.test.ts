import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  advanceServerStateWatermark: vi.fn(async () => undefined),
  recordServerMutationWatermark: vi.fn(async () => false),
  refreshOfflineArticleBodies: vi.fn(async () => true),
  clearSupersededOfflineMutations: vi.fn(async () => 0),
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
  advanceServerStateWatermark: mocks.advanceServerStateWatermark,
  recordServerMutationWatermark: mocks.recordServerMutationWatermark,
  refreshOfflineArticleBodies: mocks.refreshOfflineArticleBodies,
  clearSupersededOfflineMutations: mocks.clearSupersededOfflineMutations,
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

  it('cleans up cached local-only bookmark when online unsave receives HTTP 404', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }),
    );

    const result = await executeArticleTriage({
      articleId: 'local-only-save',
      action: 'unsave',
      scope: 'user-1',
    });

    expect(result).toEqual({ mode: 'online', changed: true });
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-1',
      'local-only-save',
      'unsave',
    );
    expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Removed from Saved',
      'success',
    );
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

  it('clears superseded offline mutations and advances serverStateAt watermark on live save', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-save',
        changes: [
          {
            changed: true,
            createdAt: 9_876_543,
            after: {
              read: false,
              saved: true,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );

    const snapshot = {
      id: 'art-live-save',
      url: 'https://example.com/live-save',
      title: 'Live Save',
      saved: true,
    };
    await executeArticleTriage({
      articleId: 'art-live-save',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: snapshot,
    });

    expect(mocks.clearSupersededOfflineMutations).toHaveBeenCalledWith(
      'user-1',
      'art-live-save',
      'save',
    );
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [
      {
        ...snapshot,
        saved_at: 9_876_543,
        syncedServerStateAt: 9_876_543,
      },
    ]);
    expect(mocks.advanceServerStateWatermark).toHaveBeenCalledWith(
      'user-1',
      9_876_543,
    );
  });

  it('triggers offline snapshot reconciliation when a live triage write detects a server backup rollback', async () => {
    mocks.recordServerMutationWatermark.mockResolvedValueOnce(true);
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-post-restore',
        previousServerStateAt: 2_000,
        serverStateAt: 8_000,
        changes: [
          {
            changed: true,
            createdAt: 8_000,
            after: {
              read: true,
              saved: false,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
          },
        ],
      }),
    );

    await executeArticleTriage({
      articleId: 'art-read-after-restore',
      action: 'read',
      scope: 'user-1',
    });

    expect(mocks.recordServerMutationWatermark).toHaveBeenCalledWith(
      'user-1',
      2_000,
      8_000,
    );
    expect(mocks.refreshOfflineArticleBodies).toHaveBeenCalledWith('user-1');
  });
});
