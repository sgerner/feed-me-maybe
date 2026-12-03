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
  clearOnlineSaves,
  getProtectedOnlineSaveIds,
  hasInFlightOnlineSaves,
} from '#lib/offline/online-saves.ts';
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
    mocks.goto.mockResolvedValue(undefined);
    mocks.applyMutationToCachedArticle.mockResolvedValue(undefined);
    mocks.cacheArticles.mockResolvedValue(undefined);
    clearOnlineSaves();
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

  it('tracks in-flight online saves until cache updates finish and clears protection on undo', async () => {
    let resolveFetch!: (response: Response) => void;
    mocks.fetchWithCsrf
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      )
      .mockResolvedValueOnce(
        Response.json({ restoredArticleIds: ['bookmark-1'], conflicts: [] }),
      );

    const snapshot = {
      id: 'bookmark-1',
      url: 'https://example.com/bookmark-1',
      title: 'Bookmark 1',
      content: '<p>Saved body</p>',
      saved: true,
    };

    const onUndo = vi.fn();
    const savePromise = executeArticleTriage({
      articleId: 'bookmark-1',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: snapshot,
      onUndo,
    });

    expect(hasInFlightOnlineSaves('user-1')).toBe(true);
    expect([...getProtectedOnlineSaveIds('user-1')]).toEqual(['bookmark-1']);

    resolveFetch(
      Response.json({
        operationId: 'op-save-1',
        changes: [{ changed: true, after: { saved: true } }],
      }),
    );

    const result = await savePromise;
    expect(result.mode).toBe('online');
    expect(hasInFlightOnlineSaves('user-1')).toBe(false);
    // Still protected against stale pre-save snapshots until snapshotAt advances
    expect([
      ...getProtectedOnlineSaveIds('user-1', Date.now() - 1_000),
    ]).toEqual(['bookmark-1']);
    expect([
      ...getProtectedOnlineSaveIds('user-1', Date.now() + 1_000),
    ]).toEqual([]);

    // Undoing the save clears the settled online-save marker immediately
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    expect([
      ...getProtectedOnlineSaveIds('user-1', Date.now() - 1_000),
    ]).toEqual([]);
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

    expect(hasInFlightOnlineSaves('user-1')).toBe(false);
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

  it('compares online-save serverRevisionAt and snapshotAt in the same server revision domain under +/-60s client clock skew and isolates user scopes', async () => {
    const serverBaseTime = 1_760_000_000_000;
    const serverSaveRevisionAt = serverBaseTime + 5_000;

    // Simulate client clock lagging 60s BEHIND server clock
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(serverBaseTime - 60_000);

    try {
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({
          operationId: 'op-skew-behind',
          changes: [
            {
              changed: true,
              createdAt: serverSaveRevisionAt,
              after: { saved: true, savedAt: serverSaveRevisionAt },
            },
          ],
        }),
      );

      await executeArticleTriage({
        articleId: 'bm-skew-1',
        action: 'save',
        scope: 'user-alpha',
      });

      // Even though client Date.now() < preSaveSnapshotAt, serverRevisionAt (serverBaseTime + 5_000) >= preSaveSnapshotAt!
      const preSaveSnapshotAt = serverBaseTime + 1_000;
      const postSaveSnapshotAt = serverBaseTime + 6_000;
      expect([
        ...getProtectedOnlineSaveIds('user-alpha', preSaveSnapshotAt),
      ]).toEqual(['bm-skew-1']);
      expect([
        ...getProtectedOnlineSaveIds('user-alpha', postSaveSnapshotAt),
      ]).toEqual([]);
      // Other user scope never sees user-alpha's protected save
      expect([
        ...getProtectedOnlineSaveIds('user-beta', preSaveSnapshotAt),
      ]).toEqual([]);

      // Simulate client clock running 60s AHEAD of server clock
      dateNowSpy.mockReturnValue(serverBaseTime + 60_000);
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({
          operationId: 'op-skew-ahead',
          changes: [
            {
              changed: true,
              createdAt: serverSaveRevisionAt,
              after: { saved: true, savedAt: serverSaveRevisionAt },
            },
          ],
        }),
      );

      await executeArticleTriage({
        articleId: 'bm-skew-2',
        action: 'save',
        scope: 'user-alpha',
      });

      // Even though client Date.now() > postSaveSnapshotAt, serverRevisionAt < postSaveSnapshotAt so stale protection is NOT retained!
      expect([
        ...getProtectedOnlineSaveIds('user-alpha', preSaveSnapshotAt),
      ]).toContain('bm-skew-2');
      expect([
        ...getProtectedOnlineSaveIds('user-alpha', postSaveSnapshotAt),
      ]).toEqual([]);

      // Explicit unsave immediately clears settled online-save protection
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({
          operationId: 'op-unsave',
          changes: [
            {
              changed: true,
              createdAt: serverSaveRevisionAt + 500,
              after: { saved: false, savedAt: null },
            },
          ],
        }),
      );
      await executeArticleTriage({
        articleId: 'bm-skew-2',
        action: 'unsave',
        scope: 'user-alpha',
      });
      expect([
        ...getProtectedOnlineSaveIds('user-alpha', preSaveSnapshotAt),
      ]).not.toContain('bm-skew-2');
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
