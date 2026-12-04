import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  enqueueOfflineMutation: vi.fn(),
  clearSupersededOfflineMutations: vi.fn(async () => []),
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
  clearSupersededOfflineMutations: mocks.clearSupersededOfflineMutations,
  applyMutationToCachedArticle: mocks.applyMutationToCachedArticle,
  cacheArticles: mocks.cacheArticles,
}));

import {
  clearOnlineSaves,
  getProtectedOnlineSaveIds,
  hasInFlightOnlineSaves,
} from '#lib/offline/online-saves.ts';
import {
  applyTriageActionToArticle,
  canRestoreReaderArticle,
  deriveInitialReaderHideReason,
  executeArticleTriage,
  getCardTriageActions,
  isOpenHiddenReaderState,
  matchesSearchStateFilters,
  parseSearchStateFilters,
  resolveReaderInteraction,
  resolveReaderToggleRead,
  shareArticleLink,
  toOfflineMutationType,
  toStateAction,
  triageActionLabel,
} from './triage';

describe('shared client triage helper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOnlineSaves();
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps triage actions to server state actions, offline types, and labels', () => {
    expect(toStateAction('thumbs_down')).toBe('reject');
    expect(toStateAction('restore')).toBe('restore');
    expect(toStateAction('unthumbs_up')).toBe('unthumbs_up');
    expect(toStateAction('unread')).toBe('unread');
    expect(toOfflineMutationType('boost')).toBe('boost');
    expect(toOfflineMutationType('restore')).toBe('restore');
    expect(toOfflineMutationType('unthumbs_up')).toBe('unthumbs_up');
    expect(triageActionLabel('restore')).toBe('Restored');
    expect(triageActionLabel('unread')).toBe('Marked as unread');
    expect(triageActionLabel('unthumbs_up')).toBe('Like removed');
  });

  it('derives available card triage actions, optimistic restore state, and reader hide-reason interactions', () => {
    expect(getCardTriageActions({ hidden: false, thumbs_down: false })).toEqual(
      {
        canHide: true,
        canRestore: false,
        canDislike: true,
        canBoost: false,
        canLike: true,
        canSave: true,
      },
    );
    expect(
      getCardTriageActions({ hidden: 1, thumbs_down: 1 }, { savedOnly: true }),
    ).toEqual({
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });
    expect(getCardTriageActions({ hidden: true, thumbs_down: true })).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    const base = {
      id: 'a-1',
      read: false,
      saved: true,
      hidden: true,
      thumbs_up: false,
      thumbs_down: true,
      rejected: true,
    };
    expect(applyTriageActionToArticle(base, 'restore')).toEqual({
      ...base,
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });

    expect(parseSearchStateFilters('is:unread,saved')).toEqual({
      unread: true,
      saved: true,
    });
    expect(
      matchesSearchStateFilters(
        { read: false, saved: false, hidden: true, thumbs_down: false },
        {},
      ),
    ).toBe(false);

    const openHiddenState = {
      liked: false,
      disliked: false,
      saved: false,
      hidden: true,
      explicitlyHidden: false,
      hideReason: deriveInitialReaderHideReason({
        hidden: true,
        thumbs_down: false,
        hide_reason: 'hide_on_open',
      }),
      read: true,
    };
    expect(isOpenHiddenReaderState(openHiddenState)).toBe(true);
    expect(canRestoreReaderArticle(openHiddenState)).toBe(false);
    expect(resolveReaderInteraction(openHiddenState, 'thumbs_up').action).toBe(
      'thumbs_up',
    );
    expect(resolveReaderToggleRead(openHiddenState).optimistic).toMatchObject({
      read: false,
      hidden: false,
      hideReason: null,
    });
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

  it('persists cacheSnapshot to IndexedDB when saving an article offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const snapshot = {
      id: 'a-save',
      url: 'https://example.com/a-save',
      title: 'Saved Offline',
      saved: true,
    };

    const result = await executeArticleTriage({
      articleId: 'a-save',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: snapshot,
    });

    expect(result).toEqual({ mode: 'offline' });
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [snapshot]);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-save',
      type: 'save',
    });
    expect(mocks.applyMutationToCachedArticle).not.toHaveBeenCalled();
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
    expect(mocks.clearSupersededOfflineMutations).toHaveBeenCalledWith(
      'user-1',
      'a-1',
      'unread',
    );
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

  it('compares online saves in the server revision domain under skewed clocks and restores settled save protection on Undo of unsave', async () => {
    // 1. Client clock is 1 hour BEHIND server snapshotAt, yet serverRevision (15) > stale snapshotRevision (14)
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-rev-save',
        serverRevision: 15,
        changes: [{ changed: true, after: { saved: true } }],
      }),
    );

    await executeArticleTriage({
      articleId: 'rev-bookmark',
      action: 'save',
      scope: 'user-1',
    });

    // Protected against stale snapshotRevision 14 even with a far-future snapshotAt timestamp!
    expect([
      ...getProtectedOnlineSaveIds('user-1', {
        snapshotAt: Date.now() + 3_600_000,
        snapshotRevision: 14,
      }),
    ]).toEqual(['rev-bookmark']);
    // Retired once snapshotRevision catches up to 15 (even with a far-past snapshotAt timestamp)!
    expect([
      ...getProtectedOnlineSaveIds('user-1', {
        snapshotAt: 1_000,
        snapshotRevision: 15,
      }),
    ]).toEqual([]);

    // 2. Unsave clears protection, and Undoing unsave records undoOutcome.serverRevision (17) + restores cached bookmark
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-rev-unsave',
          serverRevision: 16,
          changes: [{ changed: true, after: { saved: false } }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['rev-bookmark'],
          conflicts: [],
          serverRevision: 17,
        }),
      );

    const snapshot = {
      id: 'rev-bookmark',
      url: 'https://example.com/rev-bookmark',
      title: 'Revision Bookmark',
      content: '<p>Restored body</p>',
      saved: false,
    };

    await executeArticleTriage({
      articleId: 'rev-bookmark',
      action: 'unsave',
      scope: 'user-1',
      cacheSnapshot: snapshot,
      onUndo: vi.fn(),
    });
    expect([
      ...getProtectedOnlineSaveIds('user-1', { snapshotRevision: 14 }),
    ]).toEqual([]);

    const undoUnsaveToast = mocks.addToast.mock.calls.at(-1)?.[3] as {
      run: () => Promise<void>;
    };
    await undoUnsaveToast.run();

    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [
      expect.objectContaining({ id: 'rev-bookmark', saved: true }),
    ]);
    expect([
      ...getProtectedOnlineSaveIds('user-1', {
        snapshotAt: Date.now() + 3_600_000,
        snapshotRevision: 16,
      }),
    ]).toEqual(['rev-bookmark']);
    expect([
      ...getProtectedOnlineSaveIds('user-1', {
        snapshotAt: 1_000,
        snapshotRevision: 17,
      }),
    ]).toEqual([]);
  });

  it('queues online 401 mutations in outbox with blockedStatus 401 and notifies layout status', async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal('window', { dispatchEvent });
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );

    const snapshot = {
      id: 'a-401',
      url: 'https://example.com/a-401',
      title: 'Expired session save',
      saved: true,
    };
    const result = await executeArticleTriage({
      articleId: 'a-401',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: snapshot,
    });

    expect(hasInFlightOnlineSaves('user-1')).toBe(false);
    expect(result).toEqual({ mode: 'offline' });
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [snapshot]);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-401',
      type: 'save',
      blockedStatus: 401,
    });
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('Sign in'),
      'warning',
    );
    vi.unstubAllGlobals();
  });

  it('toasts once and redirects with sanitized returnTo on online 401 undo responses', async () => {
    vi.stubGlobal('window', {
      location: { pathname: '/saved', search: '?page=2', hash: '' },
    });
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
});
