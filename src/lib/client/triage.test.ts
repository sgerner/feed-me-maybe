import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  enqueueOfflineMutation: vi.fn(),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  clearSupersededOfflineMutations: vi.fn(async () => undefined),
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
  clearSupersededOfflineMutations: mocks.clearSupersededOfflineMutations,
}));

import {
  applyTriageActionToArticle,
  deriveInitialReaderHideReason,
  getCardTriageActions,
  isOpenHiddenReaderState,
  canRestoreReaderArticle,
  resolveReaderInteraction,
  resolveReaderToggleRead,
  executeArticleTriage,
  sendArticleToExternalService,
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

  it('sends article to external service without mutating local triage or offline state', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true, queued: 2, deliveryIds: ['d1', 'd2'] }),
    );

    const sent = await sendArticleToExternalService({
      id: 'art/1',
      title: 'Story',
    });
    expect(sent).toEqual({ ok: true, queued: 2 });
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith(
      '/api/articles/art%2F1/save',
      { method: 'POST' },
    );
    expect(mocks.applyMutationToCachedArticle).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Sent to 2 external services',
      'success',
    );

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true, queued: 0, deliveryIds: [] }),
    );
    const noneQueued = await sendArticleToExternalService({ id: 'art-2' });
    expect(noneQueued).toEqual({ ok: true, queued: 0 });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'No active external save webhooks configured — add one in Settings → Webhooks',
      'info',
    );

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json(
        {
          error:
            'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
        },
        { status: 409 },
      ),
    );
    const unreadable = await sendArticleToExternalService({ id: 'art-3' });
    expect(unreadable).toEqual({ ok: false, queued: 0 });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Webhook signing secret is unreadable. Restore APP_SECRET or replace the signing secret.',
      'error',
    );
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

    // On /history (historyOnly), pure hide_on_open cards offer Hide (not Restore),
    // while explicit is:hidden search cards continue offering Restore.
    const openHiddenCard = {
      read: true,
      read_at: 12345,
      hidden: true,
      hide_on_open: true,
      thumbs_down: false,
      rejected: false,
    };
    expect(
      getCardTriageActions(openHiddenCard, { historyOnly: true }),
    ).toMatchObject({
      canHide: true,
      canRestore: false,
      canDislike: true,
    });
    expect(getCardTriageActions(openHiddenCard)).toMatchObject({
      canHide: false,
      canRestore: true,
      canDislike: true,
    });
    expect(applyTriageActionToArticle(openHiddenCard, 'unread')).toMatchObject({
      read: false,
      read_at: null,
      hidden: false,
      hide_on_open: false,
    });
  });
});
