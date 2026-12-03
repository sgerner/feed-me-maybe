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
  applyOptimisticTriageToArticle,
  applyTriageActionToArticle,
  canRecordArticleOpenState,
  deriveInitialReaderHideReason,
  executeArticleTriage,
  getCardTriageActions,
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

  it('derives available card triage actions, open guards, and reader hide_on_open rollback states', () => {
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
    expect(getCardTriageActions({ hidden: true, thumbs_down: false })).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: true,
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
    expect(
      getCardTriageActions(
        { hidden: true, thumbs_down: false },
        { feedbackMode: 'boost' },
      ),
    ).toEqual({
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: true,
      canLike: false,
      canSave: true,
    });

    expect(
      canRecordArticleOpenState({ hidden: false, thumbs_down: false }),
    ).toBe(true);
    expect(
      canRecordArticleOpenState({ hidden: true, thumbs_down: false }),
    ).toBe(false);
    expect(
      canRecordArticleOpenState({ hidden: false, thumbs_down: true }),
    ).toBe(false);

    expect(
      deriveInitialReaderHideReason({
        hidden: true,
        explicitly_hidden: false,
        thumbs_down: false,
        hide_reason: 'hide_on_open',
      }),
    ).toBe('hide_on_open');

    const openHiddenReader = {
      liked: false,
      disliked: false,
      saved: false,
      hidden: true,
      explicitlyHidden: false,
      hideReason: 'hide_on_open' as const,
      read: true,
    };
    // Explicit hide on an open-hidden reader item records manual hide rather than restore
    expect(resolveReaderInteraction(openHiddenReader, 'hide')).toMatchObject({
      action: 'hide',
      queueDismissal: 'dismiss',
      optimistic: {
        hidden: true,
        explicitlyHidden: true,
        hideReason: 'manual_hide',
      },
    });
    // Like on an open-hidden reader item likes without falsely boosting/unhiding
    expect(
      resolveReaderInteraction(openHiddenReader, 'thumbs_up'),
    ).toMatchObject({
      action: 'thumbs_up',
      queueDismissal: 'unchanged',
      optimistic: { liked: true, hidden: true, hideReason: 'hide_on_open' },
    });
    // Mark unread on an open-hidden reader item rolls back hide_on_open
    expect(resolveReaderToggleRead(openHiddenReader)).toEqual({
      action: 'unread',
      optimistic: {
        ...openHiddenReader,
        read: false,
        hidden: false,
        hideReason: null,
      },
    });
  });

  it('applies optimistic triage mutations and reconciles search state filters', () => {
    const base = {
      id: 'a-1',
      read: false,
      saved: true,
      hidden: true,
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
    };
    expect(applyTriageActionToArticle(base, 'restore')).toEqual({
      ...base,
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });
    const boosted = applyTriageActionToArticle(base, 'boost');
    expect(boosted).toEqual({
      ...base,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      hidden: false,
      rejected: false,
    });
    expect(applyTriageActionToArticle(boosted, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
      boosted: false,
    });
    expect(
      applyOptimisticTriageToArticle(
        {
          read: true,
          hidden: true,
          hide_reason: 'hide_on_open',
          thumbs_down: false,
        },
        'unread',
      ),
    ).toMatchObject({ read: false, hidden: false, hide_reason: null });

    expect(parseSearchStateFilters('quantum "is:hidden"')).toEqual({});
    expect(parseSearchStateFilters('is:unread,saved')).toEqual({
      unread: true,
      saved: true,
    });
    const hiddenFilter = parseSearchStateFilters('is:hidden');
    expect(matchesSearchStateFilters({ hidden: true }, hiddenFilter)).toBe(
      true,
    );
    expect(matchesSearchStateFilters({ hidden: false }, hiddenFilter)).toBe(
      false,
    );
    const rejectedFilter = parseSearchStateFilters('is:rejected');
    expect(
      matchesSearchStateFilters(
        { hidden: true, thumbs_down: true },
        rejectedFilter,
      ),
    ).toBe(true);
    expect(
      matchesSearchStateFilters(
        { hidden: false, thumbs_down: false, rejected: false },
        rejectedFilter,
      ),
    ).toBe(false);
  });

  it('dispatches restore online with cache snapshot + undo and queues restore offline', async () => {
    const onUndo = vi.fn();
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-restore',
          changes: [
            {
              changed: true,
              after: {
                read: false,
                saved: false,
                hidden: false,
                thumbsUp: false,
                boosted: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ restoredArticleIds: ['a-9'], conflicts: [] }),
      );

    const snapshot = {
      id: 'a-9',
      url: 'https://example.com/a-9',
      title: 'Recovered story',
      hidden: false,
      thumbs_down: false,
    };

    const result = await executeArticleTriage({
      articleId: 'a-9',
      action: 'restore',
      scope: 'user-1',
      visibleArticleIds: ['a-9'],
      cacheSnapshot: snapshot,
      onUndo,
    });

    expect(result).toMatchObject({
      mode: 'online',
      operationId: 'op-restore',
      changed: true,
    });
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/article-state',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          articleId: 'a-9',
          action: 'restore',
          visibleArticleIds: ['a-9'],
        }),
      }),
    );
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [snapshot]);
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    expect(onUndo).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: false });
    const offlineResult = await executeArticleTriage({
      articleId: 'a-9',
      action: 'restore',
      scope: 'user-1',
    });
    expect(offlineResult).toEqual({ mode: 'offline' });
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-9',
      type: 'restore',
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
});
