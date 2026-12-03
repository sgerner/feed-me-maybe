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

  it('derives available card triage actions from bookmark context, boost mode, and hidden/rejected flags', () => {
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

    // Bookmark-only views (/saved and is:saved) suppress hide, restore, and dislike even if previously hidden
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

    // Hidden card outside bookmark and boost views shows Restore instead of Hide
    expect(getCardTriageActions({ hidden: true, thumbs_down: false })).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: true,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    // Rejected card outside bookmark and boost views shows Restore and suppresses Dislike
    expect(getCardTriageActions({ hidden: true, thumbs_down: true })).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    // Boost review keeps only Save and Keep & boost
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
  });

  it('applies triage actions optimistically including restore clearing hidden and rejected flags', () => {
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

    expect(applyTriageActionToArticle(base, 'unsave')).toEqual({
      ...base,
      saved: false,
    });

    expect(applyTriageActionToArticle(base, 'read')).toEqual({
      ...base,
      read: true,
    });

    expect(
      applyTriageActionToArticle(
        { ...base, hidden: false, thumbs_down: false, rejected: false },
        'thumbs_down',
      ),
    ).toEqual({
      ...base,
      thumbs_up: false,
      thumbs_down: true,
      hidden: true,
      rejected: true,
    });

    const boosted = applyTriageActionToArticle(
      { ...base, boosted: false },
      'boost',
    );
    expect(boosted).toEqual({
      ...base,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      hidden: false,
      rejected: false,
    });
    expect(applyTriageActionToArticle(boosted, 'unthumbs_up')).toEqual({
      ...boosted,
      thumbs_up: false,
      boosted: false,
    });
    expect(applyTriageActionToArticle(boosted, 'thumbs_down')).toEqual({
      ...boosted,
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      hidden: true,
      rejected: true,
    });
  });

  it('parses search state filters and reconciles article visibility after triage mutations', () => {
    expect(parseSearchStateFilters('quantum "is:hidden"')).toEqual({});
    expect(parseSearchStateFilters('quantum is:unread')).toEqual({
      unread: true,
    });
    expect(parseSearchStateFilters('is:unread,saved')).toEqual({
      unread: true,
      saved: true,
    });
    expect(parseSearchStateFilters('is:hidden is:rejected')).toEqual({
      hidden: true,
      rejected: true,
    });

    // Unfiltered search excludes hidden items
    expect(
      matchesSearchStateFilters(
        { read: false, saved: false, hidden: true, thumbs_down: false },
        {},
      ),
    ).toBe(false);

    // is:unread invalidates when read or hidden
    const unreadFilter = parseSearchStateFilters('topic is:unread');
    expect(
      matchesSearchStateFilters({ read: false, hidden: false }, unreadFilter),
    ).toBe(true);
    expect(
      matchesSearchStateFilters({ read: true, hidden: false }, unreadFilter),
    ).toBe(false);
    expect(
      matchesSearchStateFilters({ read: false, hidden: true }, unreadFilter),
    ).toBe(false);

    // is:saved keeps previously hidden saved bookmarks until unsaved
    const savedFilter = parseSearchStateFilters('topic is:saved');
    expect(
      matchesSearchStateFilters({ saved: true, hidden: true }, savedFilter),
    ).toBe(true);
    expect(
      matchesSearchStateFilters({ saved: false, hidden: true }, savedFilter),
    ).toBe(false);

    // is:hidden and is:rejected invalidate when restored
    const hiddenFilter = parseSearchStateFilters('is:hidden');
    expect(
      matchesSearchStateFilters(
        { hidden: true, thumbs_down: false },
        hiddenFilter,
      ),
    ).toBe(true);
    expect(
      matchesSearchStateFilters(
        { hidden: false, thumbs_down: false },
        hiddenFilter,
      ),
    ).toBe(false);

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
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Restored',
      'success',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );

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

    const offlineWithVisibility = await executeArticleTriage({
      articleId: 'a-10',
      action: 'restore',
      scope: 'user-1',
      visibleArticleIds: ['a-10', 'a-11'],
    });
    expect(offlineWithVisibility).toEqual({ mode: 'offline' });
    expect(mocks.enqueueOfflineMutation).toHaveBeenLastCalledWith('user-1', {
      articleId: 'a-10',
      type: 'restore',
      visibleArticleIds: ['a-10', 'a-11'],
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

  it('keeps Hide and thumbs_up for open-hidden reader stories while switching to Restore on explicit Hide', () => {
    const initialReason = deriveInitialReaderHideReason({
      hidden: true,
      thumbs_down: false,
      hide_reason: 'hide_on_open',
    });
    expect(initialReason).toBe('hide_on_open');

    const openHiddenState = {
      liked: false,
      disliked: false,
      saved: false,
      hidden: true,
      explicitlyHidden: false,
      hideReason: initialReason,
      read: true,
    };

    expect(isOpenHiddenReaderState(openHiddenState)).toBe(true);
    expect(canRestoreReaderArticle(openHiddenState)).toBe(false);

    const liked = resolveReaderInteraction(openHiddenState, 'thumbs_up');
    expect(liked).toEqual({
      action: 'thumbs_up',
      optimistic: {
        ...openHiddenState,
        liked: true,
        disliked: false,
      },
      queueDismissal: 'unchanged',
    });

    const explicitlyHidden = resolveReaderInteraction(openHiddenState, 'hide');
    expect(explicitlyHidden).toEqual({
      action: 'hide',
      optimistic: {
        ...openHiddenState,
        hidden: true,
        explicitlyHidden: true,
        hideReason: 'manual_hide',
      },
      queueDismissal: 'dismiss',
    });
    expect(canRestoreReaderArticle(explicitlyHidden.optimistic)).toBe(true);

    const unreadOpen = resolveReaderToggleRead(openHiddenState);
    expect(unreadOpen).toEqual({
      action: 'unread',
      optimistic: {
        ...openHiddenState,
        read: false,
        hidden: false,
        hideReason: null,
      },
    });
  });

  it('preserves Restore, boost, and unread hide state for model, manual, rejected, and cleared hides', () => {
    const modelHidden = {
      liked: false,
      disliked: false,
      saved: false,
      hidden: true,
      explicitlyHidden: false,
      hideReason: deriveInitialReaderHideReason({
        hidden: true,
        thumbs_down: false,
        hide_reason: 'preference_model',
      }),
      read: true,
    };
    expect(canRestoreReaderArticle(modelHidden)).toBe(true);

    const boosted = resolveReaderInteraction(modelHidden, 'thumbs_up');
    expect(boosted.action).toBe('boost');
    expect(boosted.optimistic).toMatchObject({
      hidden: false,
      liked: true,
      hideReason: null,
    });

    const unreadModel = resolveReaderToggleRead(modelHidden);
    expect(unreadModel.action).toBe('unread');
    expect(unreadModel.optimistic).toMatchObject({
      read: false,
      hidden: true,
      hideReason: 'preference_model',
    });

    const clearedHidden = {
      ...modelHidden,
      hideReason: deriveInitialReaderHideReason({
        hidden: true,
        thumbs_down: false,
        hide_reason: 'cleared',
      }),
    };
    expect(canRestoreReaderArticle(clearedHidden)).toBe(true);
    expect(resolveReaderInteraction(clearedHidden, 'thumbs_up').action).toBe(
      'boost',
    );
    expect(resolveReaderToggleRead(clearedHidden).optimistic).toMatchObject({
      read: false,
      hidden: true,
      hideReason: 'cleared',
    });

    const manualHidden = {
      ...modelHidden,
      explicitlyHidden: true,
      hideReason: 'manual_hide' as const,
    };
    expect(canRestoreReaderArticle(manualHidden)).toBe(true);
    expect(resolveReaderToggleRead(manualHidden).optimistic).toMatchObject({
      read: false,
      hidden: true,
      hideReason: 'manual_hide',
    });

    const rejectedHidden = {
      ...modelHidden,
      disliked: true,
      hideReason: 'rejected' as const,
    };
    expect(canRestoreReaderArticle(rejectedHidden)).toBe(true);
    expect(resolveReaderToggleRead(rejectedHidden).optimistic).toMatchObject({
      read: false,
      hidden: true,
      disliked: true,
      hideReason: 'rejected',
    });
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
