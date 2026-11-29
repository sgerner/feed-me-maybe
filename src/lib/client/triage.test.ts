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
  canRestoreReaderArticle,
  deriveInitialReaderHideReason,
  executeArticleTriage,
  isOpenHiddenReaderState,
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

    // Pressing Like on an open-hidden story sends thumbs_up (not boost) and keeps hidden = true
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

    // Pressing Hide on an open-hidden story sends hide and switches to manual_hide (Restore)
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

    // Marking an open-hidden story unread clears read and hidden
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
