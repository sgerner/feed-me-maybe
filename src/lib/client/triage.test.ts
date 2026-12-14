import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  enqueueOfflineMutation: vi.fn(),
  clearSupersededOfflineMutations: vi.fn(async (): Promise<string[]> => []),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  advanceServerStateWatermark: vi.fn(async () => undefined),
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
  advanceServerStateWatermark: mocks.advanceServerStateWatermark,
}));

import {
  clearOnlineSaves,
  getProtectedOnlineSaveIds,
  hasInFlightOnlineSaves,
} from '#lib/offline/online-saves.ts';
import { parseSearchQuery } from '#lib/search-query.ts';
import {
  applyTriageActionToArticle,
  canRestoreReaderArticle,
  deriveInitialReaderHideReason,
  enqueueTriageMutations,
  executeArticleTriage,
  getCardTriageActions,
  isOpenHiddenReaderState,
  matchesSearchStateFilters,
  OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
  resolveReaderInteraction,
  resolveReaderToggleRead,
  sendArticleToExternalService,
  shareArticleLink,
  submitArticleStateMutation,
  submitArticleStateUndo,
  syncMutationWatermark,
  toOfflineMutationType,
  toStateAction,
  triageActionLabel,
} from './triage';
import { executeDetachedReaderTriage } from './reader-triage';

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

    const savedFilters = parseSearchQuery('is:unread,saved').filters;
    expect(savedFilters).toEqual({ saved: true });
    expect(
      matchesSearchStateFilters(
        { read: true, saved: true, hidden: false, thumbs_down: false },
        savedFilters,
      ),
    ).toBe(true);
    expect(
      matchesSearchStateFilters(
        { read: false, saved: false, hidden: false, thumbs_down: false },
        savedFilters,
      ),
    ).toBe(false);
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
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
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
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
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

  it('strips tracking parameters before sharing or copying legacy article links', async () => {
    const trackedUrl =
      'https://example.com/post?utm_source=rss&fbclid=fb1&gclid=g1&dclid=d1&msclkid=m1&mc_cid=c1&mc_eid=e1&ref=main&id=42#top';
    const expectedCleanUrl = 'https://example.com/post?ref=main&id=42#top';

    const share = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { onLine: true, share });
    await shareArticleLink({ title: 'Tracked Post', url: trackedUrl });
    expect(share).toHaveBeenCalledWith({
      title: 'Tracked Post',
      url: expectedCleanUrl,
    });

    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { onLine: true, clipboard: { writeText } });
    await shareArticleLink(
      { title: 'Tracked Post', url: trackedUrl },
      'Link copied',
    );
    expect(writeText).toHaveBeenCalledWith(expectedCleanUrl);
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

    expect(hasInFlightOnlineSaves('user-1')).toBe(false);
    expect(result).toEqual({ mode: 'offline' });
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [snapshot]);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-401',
      type: 'save',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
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

  it('shows error toast on HTTP 401 external save, retry warning toast on HTTP 503 external save, and credential warning when bookmarking with unreadable webhook credentials', async () => {
    // 1. Manual save against HTTP 401 endpoint -> error toast, no false success
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: false,
        queued: 1,
        delivered: 0,
        retrying: 0,
        failed: 1,
        status: 401,
        error: 'HTTP 401: Unauthorized',
      }),
    );
    const failed401 = await sendArticleToExternalService({ id: 'art-401' });
    expect(failed401).toEqual({ ok: false, queued: 1 });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'HTTP 401: Unauthorized',
      'error',
    );

    // 2. Manual save against HTTP 503 endpoint -> retry warning toast
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        success: false,
        queued: 1,
        delivered: 0,
        retrying: 1,
        failed: 0,
        status: 503,
        warning: 'External save queued for retry (HTTP 503)',
      }),
    );
    const retrying503 = await sendArticleToExternalService({ id: 'art-503' });
    expect(retrying503).toEqual({ ok: true, queued: 1 });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'External save queued for retry (HTTP 503)',
      'warning',
    );

    // 3. Bookmarking an article when an enabled article.saved webhook has unreadable credentials
    // saves the article locally and shows a warning for unreadable credentials
    mocks.addToast.mockClear();
    const credentialWarning =
      'Webhook headers are unreadable. Restore APP_SECRET or replace the encrypted headers.';
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-warn-save',
        serverRevision: 12,
        warning: credentialWarning,
        changes: [
          {
            changed: true,
            createdAt: 1700000010000,
            after: { saved: true },
          },
        ],
      }),
    );

    const triageOutcome = await executeArticleTriage({
      articleId: 'art-warn-save',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: {
        id: 'art-warn-save',
        url: 'https://example.com/art-warn-save',
        title: 'Bookmarked With Broken Webhook',
        saved: true,
      },
    });

    expect(triageOutcome).toMatchObject({
      mode: 'online',
      changed: true,
      after: { saved: true },
    });
    expect(mocks.addToast).toHaveBeenCalledWith('Saved', 'success');
    expect(mocks.addToast).toHaveBeenCalledWith(credentialWarning, 'warning');
  });

  it('queues offline mutations and settles in-flight save markers on silent link drops while navigator.onLine remains true', async () => {
    vi.stubGlobal('navigator', { onLine: true });

    const saveSnapshot = {
      id: 'a-silent-save',
      url: 'https://example.com/a-silent-save',
      title: 'Saved During Link Drop',
      saved: true,
    };
    mocks.fetchWithCsrf.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const saveOutcome = await executeArticleTriage({
      articleId: 'a-silent-save',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: saveSnapshot,
    });

    expect(saveOutcome).toEqual({ mode: 'offline' });
    expect(hasInFlightOnlineSaves('user-1')).toBe(false);
    expect([...getProtectedOnlineSaveIds('user-1')]).toEqual([]);
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [saveSnapshot]);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-silent-save',
      type: 'save',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
    });
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      'Action queued — will sync when you’re online',
      'info',
    );

    mocks.fetchWithCsrf.mockRejectedValueOnce(
      new DOMException('Request timed out', 'TimeoutError'),
    );
    const dislikeOutcome = await executeArticleTriage({
      articleId: 'a-silent-dislike',
      action: 'thumbs_down',
      scope: 'user-1',
      visibleArticleIds: ['a-silent-dislike', 'a-next'],
    });
    expect(dislikeOutcome).toEqual({ mode: 'offline' });
    expect(mocks.applyMutationToCachedArticle).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-silent-dislike',
      type: 'thumbs_down',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
      visibleArticleIds: ['a-silent-dislike', 'a-next'],
    });

    // Non-network runtime errors are still rethrown
    mocks.fetchWithCsrf.mockRejectedValueOnce(new SyntaxError('Bad JSON'));
    await expect(
      executeArticleTriage({
        articleId: 'a-syntax-err',
        action: 'hide',
        scope: 'user-1',
      }),
    ).rejects.toThrow(SyntaxError);
  });

  it('forwards pre-mutation baseline snapshot to enqueueOfflineMutation for offline and 401 boosts without writing optimistic boost flags via cacheArticles', async () => {
    const preBoostSnapshot = {
      id: 'a-boost-offline',
      url: 'https://example.com/a-boost-offline',
      title: 'Hidden Story Before Boost',
      hidden: true,
      hide_reason: 'preference_model' as const,
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
    };
    const optimisticBoostSnapshot = {
      ...preBoostSnapshot,
      hidden: false,
      hide_reason: null,
      thumbs_up: true,
      boosted: true,
      thumbs_down: false,
      rejected: false,
    };

    // 1. Disconnected offline boost
    vi.stubGlobal('navigator', { onLine: false });
    const offlineRes = await executeArticleTriage({
      articleId: 'a-boost-offline',
      action: 'boost',
      scope: 'user-1',
      visibleArticleIds: ['a-boost-offline', 'a-2'],
      cacheSnapshot: optimisticBoostSnapshot,
      previousSnapshot: preBoostSnapshot,
    });

    expect(offlineRes).toEqual({ mode: 'offline' });
    expect(mocks.cacheArticles).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-boost-offline',
      type: 'boost',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
      articleSnapshot: preBoostSnapshot,
      visibleArticleIds: ['a-boost-offline', 'a-2'],
    });

    // 2. Expired session HTTP 401 boost
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: true });
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );
    const expiredRes = await executeArticleTriage({
      articleId: 'a-boost-offline',
      action: 'boost',
      scope: 'user-1',
      cacheSnapshot: optimisticBoostSnapshot,
      previousSnapshot: preBoostSnapshot,
    });

    expect(expiredRes).toEqual({ mode: 'offline' });
    expect(mocks.cacheArticles).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'a-boost-offline',
      type: 'boost',
      idempotencyKey: expect.any(String),
      queuedAt: expect.any(Number),
      blockedStatus: 401,
      articleSnapshot: preBoostSnapshot,
    });

    // 3. Online 200 OK boost still persists optimistic cacheSnapshot via cacheArticles
    vi.clearAllMocks();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-boost-online',
        changes: [
          {
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: true,
              boosted: true,
              thumbsDown: false,
            },
          },
        ],
      }),
    );

    const onlineRes = await executeArticleTriage({
      articleId: 'a-boost-offline',
      action: 'boost',
      scope: 'user-1',
      cacheSnapshot: optimisticBoostSnapshot,
      previousSnapshot: preBoostSnapshot,
    });

    expect(onlineRes.mode).toBe('online');
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [
      optimisticBoostSnapshot,
    ]);
  });

  it('enqueues mutations for all 9 triage actions on TypeError, TimeoutError, and HTTP 408/425/429/5xx while rejecting HTTP 400', async () => {
    const actions = [
      'save',
      'unsave',
      'read',
      'unread',
      'hide',
      'restore',
      'thumbs_up',
      'thumbs_down',
      'boost',
    ] as const;

    const timeoutDomError =
      typeof DOMException !== 'undefined'
        ? new DOMException('Request timed out', 'TimeoutError')
        : Object.assign(new Error('Request timed out'), {
            name: 'TimeoutError',
          });
    const timeoutNamedError = Object.assign(new Error('Fetch timed out'), {
      name: 'TimeoutError',
    });

    const transientFailures: Array<{
      label: string;
      mockFetch: () => Promise<Response>;
    }> = [
      {
        label: 'TypeError',
        mockFetch: async () => {
          throw new TypeError('Failed to fetch');
        },
      },
      {
        label: 'DOMException TimeoutError',
        mockFetch: async () => {
          throw timeoutDomError;
        },
      },
      {
        label: 'Error TimeoutError',
        mockFetch: async () => {
          throw timeoutNamedError;
        },
      },
      ...([408, 425, 429, 500, 502, 503, 504] as const).map((status) => ({
        label: `HTTP ${status}`,
        mockFetch: async () =>
          new Response(JSON.stringify({ error: `Transient ${status}` }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          }),
      })),
    ];

    for (const failure of transientFailures) {
      for (const action of actions) {
        vi.clearAllMocks();
        clearOnlineSaves();
        mocks.fetchWithCsrf.mockImplementationOnce(failure.mockFetch);

        const articleId = `art-${action}-${failure.label.replace(/\s+/g, '-')}`;
        const previousSnapshot = {
          id: articleId,
          url: `https://example.com/${articleId}`,
          title: `Story ${articleId}`,
          read: action === 'unread',
          saved: action === 'unsave',
          hidden: action === 'restore' || action === 'boost',
          hide_reason:
            action === 'restore' || action === 'boost'
              ? ('preference_model' as const)
              : null,
          thumbs_up: false,
          boosted: false,
          thumbs_down: false,
        };
        const cacheSnapshot = {
          ...previousSnapshot,
          ...(action === 'save' ? { saved: true } : {}),
          ...(action === 'unsave' ? { saved: false } : {}),
          ...(action === 'read' ? { read: true } : {}),
          ...(action === 'unread' ? { read: false } : {}),
          ...(action === 'hide'
            ? { hidden: true, hide_reason: 'manual_hide' as const }
            : {}),
          ...(action === 'restore' ? { hidden: false, hide_reason: null } : {}),
          ...(action === 'thumbs_up' ? { thumbs_up: true } : {}),
          ...(action === 'thumbs_down'
            ? { hidden: true, thumbs_down: true, rejected: true }
            : {}),
          ...(action === 'boost'
            ? {
                hidden: false,
                hide_reason: null,
                thumbs_up: true,
                boosted: true,
              }
            : {}),
        };

        const res = await executeArticleTriage({
          articleId,
          action,
          scope: 'user-1',
          cacheSnapshot,
          previousSnapshot,
          visibleArticleIds: ['v-1', 'v-2'],
        });

        expect(res, `${action} via ${failure.label}`).toEqual({
          mode: 'offline',
        });
        expect(
          mocks.enqueueOfflineMutation,
          `${action} via ${failure.label}`,
        ).toHaveBeenCalledTimes(1);
        expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith(
          'user-1',
          expect.objectContaining({
            articleId,
            type: action,
            ...(action === 'boost'
              ? { articleSnapshot: previousSnapshot }
              : {}),
          }),
        );
        expect(mocks.addToast).toHaveBeenCalledWith(
          'Action queued — will sync when you’re online',
          'info',
        );
        expect(hasInFlightOnlineSaves('user-1')).toBe(false);
        if (action === 'save') {
          expect(mocks.applyMutationToCachedArticle).not.toHaveBeenCalled();
        }
      }
    }

    // Deterministic HTTP 400 must reject without queuing in outbox and roll back optimistic save safely
    vi.clearAllMocks();
    clearOnlineSaves();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Invalid articleId' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      executeArticleTriage({
        articleId: 'art-bad-400',
        action: 'save',
        scope: 'user-1',
        cacheSnapshot: {
          id: 'art-bad-400',
          url: 'https://example.com/bad-400',
          title: 'Bad Save',
          saved: true,
        },
        previousSnapshot: {
          id: 'art-bad-400',
          url: 'https://example.com/bad-400',
          title: 'Bad Save',
          saved: false,
        },
      }),
    ).rejects.toThrow('Request failed');

    expect(mocks.enqueueOfflineMutation).not.toHaveBeenCalled();
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-1',
      'art-bad-400',
      'unsave',
      { rollbackFailedSave: true, previousSaved: false },
    );
  });

  it('queues compensating inverse mutations when toast Undo fails with HTTP 401, HTTP 503, TypeError, TimeoutError, or offline state', async () => {
    const runSuccessfulTriageWithUndo = async (options: {
      articleId: string;
      action:
        | 'save'
        | 'unsave'
        | 'read'
        | 'hide'
        | 'restore'
        | 'boost'
        | 'thumbs_down';
      previousSnapshot: {
        id: string;
        url: string;
        title: string;
        read?: boolean;
        saved?: boolean;
        hidden?: boolean;
        thumbs_up?: boolean;
        boosted?: boolean;
        thumbs_down?: boolean;
        rejected?: boolean;
      };
      onUndo: () => Promise<void> | void;
    }) => {
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({
          operationId: `op-${options.articleId}`,
          changes: [
            {
              changed: true,
              after: {
                read: options.action === 'read',
                saved: options.action === 'save',
                hidden:
                  options.action === 'hide' || options.action === 'thumbs_down',
                thumbsUp: options.action === 'boost',
                boosted: options.action === 'boost',
                thumbsDown: options.action === 'thumbs_down',
              },
            },
          ],
        }),
      );
      await executeArticleTriage({
        articleId: options.articleId,
        action: options.action,
        scope: 'user-1',
        previousSnapshot: options.previousSnapshot,
        cacheSnapshot: options.previousSnapshot,
        onUndo: options.onUndo,
      });
      const toastCall = mocks.addToast.mock.calls.at(-1);
      expect(toastCall?.[3]?.label).toBe('Undo');
      return toastCall![3].run as () => Promise<void>;
    };

    // 1. HTTP 401 during Undo -> queues blockedStatus: 401 compensating mutation and redirects to /login
    const onUndo401 = vi.fn();
    const undoSave401 = await runSuccessfulTriageWithUndo({
      articleId: 'art-undo-401',
      action: 'save',
      previousSnapshot: {
        id: 'art-undo-401',
        url: 'https://example.com/undo-401',
        title: 'Undo 401',
        saved: false,
      },
      onUndo: onUndo401,
    });
    vi.clearAllMocks();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );
    await undoSave401();

    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        articleId: 'art-undo-401',
        type: 'unsave',
        blockedStatus: 401,
      }),
    );
    expect(getProtectedOnlineSaveIds('user-1').has('art-undo-401')).toBe(false);
    expect(mocks.goto).toHaveBeenCalledTimes(1);
    expect(onUndo401).not.toHaveBeenCalled();

    // 2. HTTP 503 during Undo of boost on previously hidden non-liked article -> queues ['unthumbs_up', 'hide'] and runs onUndo
    const onUndo503 = vi.fn();
    const undoBoost503 = await runSuccessfulTriageWithUndo({
      articleId: 'art-undo-503',
      action: 'boost',
      previousSnapshot: {
        id: 'art-undo-503',
        url: 'https://example.com/undo-503',
        title: 'Undo Boost 503',
        hidden: true,
        thumbs_up: false,
        boosted: false,
      },
      onUndo: onUndo503,
    });
    vi.clearAllMocks();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    );
    await undoBoost503();

    expect(
      mocks.enqueueOfflineMutation.mock.calls.map(
        (call) => (call[1] as { type: string }).type,
      ),
    ).toEqual(['unthumbs_up', 'hide']);
    expect(onUndo503).toHaveBeenCalledTimes(1);
    expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Action queued — will sync when you’re online',
      'info',
    );

    // 3. Offline (navigator.onLine === false) during Undo of restore on previously rejected article -> queues 'thumbs_down' without network call
    const onUndoOffline = vi.fn();
    const undoRestoreOffline = await runSuccessfulTriageWithUndo({
      articleId: 'art-undo-offline',
      action: 'restore',
      previousSnapshot: {
        id: 'art-undo-offline',
        url: 'https://example.com/undo-offline',
        title: 'Undo Restore Offline',
        hidden: true,
        rejected: true,
        thumbs_down: true,
      },
      onUndo: onUndoOffline,
    });
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: false });
    await undoRestoreOffline();

    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        articleId: 'art-undo-offline',
        type: 'thumbs_down',
      }),
    );
    expect(onUndoOffline).toHaveBeenCalledTimes(1);

    // 4. TimeoutError during Undo of unsave -> caches saved snapshot and queues 'save'
    vi.stubGlobal('navigator', { onLine: true });
    const onUndoTimeout = vi.fn();
    const undoUnsaveTimeout = await runSuccessfulTriageWithUndo({
      articleId: 'art-undo-timeout',
      action: 'unsave',
      previousSnapshot: {
        id: 'art-undo-timeout',
        url: 'https://example.com/undo-timeout',
        title: 'Undo Unsave Timeout',
        saved: true,
      },
      onUndo: onUndoTimeout,
    });
    vi.clearAllMocks();
    mocks.fetchWithCsrf.mockRejectedValueOnce(
      Object.assign(new Error('Timed out'), { name: 'TimeoutError' }),
    );
    await undoUnsaveTimeout();

    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [
      expect.objectContaining({ id: 'art-undo-timeout', saved: true }),
    ]);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        articleId: 'art-undo-timeout',
        type: 'save',
      }),
    );
    expect(onUndoTimeout).toHaveBeenCalledTimes(1);
  });

  it('surfaces storage-full toast on unrecoverable QuotaExceededError in offline undo and executeDetachedReaderTriage rollback', async () => {
    // 1. Offline undo hitting QuotaExceededError shows storage-full toast
    vi.stubGlobal('navigator', { onLine: true });
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-quota-undo',
        changes: [
          {
            changed: true,
            before: {
              read: false,
              saved: false,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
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
    await executeArticleTriage({
      articleId: 'art-quota-undo',
      action: 'save',
      scope: 'user-1',
      onUndo: vi.fn(),
    });
    const toastCall = mocks.addToast.mock.calls.find(
      (call) => call[3] && typeof call[3].run === 'function',
    );
    const undoAction = toastCall?.[3] as { run: () => Promise<void> };
    expect(undoAction).toBeDefined();

    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: false });
    mocks.enqueueOfflineMutation.mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );
    await undoAction.run();
    expect(mocks.addToast).toHaveBeenCalledWith(
      OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
      'error',
    );

    // 2. executeDetachedReaderTriage rolls back state and shows storage-full toast on unrecoverable QuotaExceededError
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: false });
    mocks.enqueueOfflineMutation.mockRejectedValueOnce(
      new DOMException('Quota exceeded', 'QuotaExceededError'),
    );
    const onError = vi.fn();
    await executeDetachedReaderTriage({
      scope: 'user-1',
      targetId: 'art-reader-quota',
      action: 'save',
      previousState: {
        read: false,
        saved: false,
        hidden: false,
        thumbsUp: false,
        thumbsDown: false,
      },
      optimisticState: {
        read: false,
        saved: true,
        hidden: false,
        thumbsUp: false,
        thumbsDown: false,
      },
      previousSnapshot: {
        id: 'art-reader-quota',
        url: 'https://example.com/art-reader-quota',
        title: 'Reader Quota Article',
        saved: false,
      },
      optimisticSnapshot: {
        id: 'art-reader-quota',
        url: 'https://example.com/art-reader-quota',
        title: 'Reader Quota Article',
        saved: true,
      },
      resolveOnlineState: () => ({
        read: false,
        saved: true,
        hidden: false,
        thumbsUp: false,
        thumbsDown: false,
      }),
      errorToastMessage: 'Action failed',
      onError,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith(
      OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
      'error',
    );
  });

  it('captures pre-flight idempotencyKey and queuedAt before fetch and reuses them on timeout fallback', async () => {
    let now = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      mocks.fetchWithCsrf.mockImplementationOnce(async () => {
        now += 15_000;
        throw new DOMException('Request timed out', 'TimeoutError');
      });

      const outcome = await executeArticleTriage({
        articleId: 'art-slow-1',
        action: 'hide',
        scope: 'user-1',
      });

      expect(outcome).toEqual({ mode: 'offline' });
      const [, fetchInit] = mocks.fetchWithCsrf.mock.calls[0] as [
        string,
        RequestInit,
      ];
      const sentBody = JSON.parse(String(fetchInit.body)) as {
        articleId: string;
        action: string;
        idempotencyKey: string;
        queuedAt: number;
      };
      const sentHeaders = new Headers(fetchInit.headers);
      expect(sentBody.articleId).toBe('art-slow-1');
      expect(sentBody.action).toBe('hide');
      expect(sentBody.queuedAt).toBe(1_700_000_000_000);
      expect(sentBody.idempotencyKey).toMatch(/^art-slow-1:/);
      expect(sentHeaders.get('idempotency-key')).toBe(sentBody.idempotencyKey);

      expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
        articleId: 'art-slow-1',
        type: 'hide',
        idempotencyKey: sentBody.idempotencyKey,
        queuedAt: 1_700_000_000_000,
      });
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('clears superseded outbox entries and emits feed-me-maybe:outbox-changed on online Undo success', async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal('window', { dispatchEvent });
    const onUndo = vi.fn();
    mocks.clearSupersededOfflineMutations
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['stale-outbox-save']);
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-undo-clear',
          changes: [{ changed: true, after: { saved: true } }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['art-undo-clear'],
          conflicts: [],
        }),
      );

    await executeArticleTriage({
      articleId: 'art-undo-clear',
      action: 'save',
      scope: 'user-1',
      onUndo,
    });
    expect(dispatchEvent).not.toHaveBeenCalled();

    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(mocks.clearSupersededOfflineMutations).toHaveBeenNthCalledWith(
      2,
      'user-1',
      'art-undo-clear',
      'unsave',
    );
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).type).toBe(
      'feed-me-maybe:outbox-changed',
    );
    expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({
      scope: 'user-1',
    });
  });

  it('supports single-ID and batch payloads, explicit 401/transient classification, and fallback watermark advancement in submitArticleStateMutation and submitArticleStateUndo', async () => {
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-batch-1',
        warning: '  Webhook delivery delayed  ',
        changes: [
          { articleId: 'a-1', changed: true, createdAt: 1_700_000_010_000 },
          { articleId: 'a-2', changed: true, createdAt: 1_700_000_020_500.9 },
        ],
      }),
    );

    const batchRes = await submitArticleStateMutation({
      scope: 'user-1',
      articleIds: ['a-1', 'a-2'],
      action: 'boost',
      idempotencyKey: 'batch-key-1',
      queuedAt: 1_700_000_000_000,
    });
    expect(batchRes.kind).toBe('ok');
    if (batchRes.kind === 'ok') {
      expect(batchRes.effectiveWatermark).toBe(1_700_000_020_500);
      expect(batchRes.data.warning).toBe('  Webhook delivery delayed  ');
    }
    expect(mocks.advanceServerStateWatermark).toHaveBeenCalledWith(
      'user-1',
      1_700_000_020_500,
    );
    const [, batchInit] = mocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(String(batchInit.body))).toEqual({
      articleIds: ['a-1', 'a-2'],
      action: 'boost',
      idempotencyKey: 'batch-key-1',
      queuedAt: 1_700_000_000_000,
    });

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    );
    const unauthorizedRes = await submitArticleStateMutation({
      scope: 'user-1',
      articleId: 'a-1',
      action: 'restore',
      idempotencyKey: 'single-key-1',
      queuedAt: 1_700_000_000_001,
    });
    expect(unauthorizedRes).toEqual({ kind: 'unauthorized' });

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    );
    const transientRes = await submitArticleStateUndo({
      scope: 'user-1',
      operationId: 'op-batch-1',
    });
    expect(transientRes).toEqual({
      kind: 'transient',
      reason: 'http',
      status: 503,
    });

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Invalid operation' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const errorRes = await submitArticleStateUndo({
      scope: 'user-1',
      operationId: 'op-invalid',
    });
    expect(errorRes).toEqual({
      kind: 'http_error',
      status: 400,
      payload: { error: 'Invalid operation' },
      message: 'Invalid operation',
    });

    vi.stubGlobal('navigator', { onLine: false });
    const offlineUndo = await submitArticleStateUndo({
      scope: 'user-1',
      operationId: 'op-offline',
    });
    expect(offlineUndo).toEqual({ kind: 'transient', reason: 'offline' });
  });

  it('always emits feed-me-maybe:outbox-changed from enqueueTriageMutations and advances fallback watermark in syncMutationWatermark', async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal('window', { dispatchEvent });

    await enqueueTriageMutations('user-1', []);
    expect(mocks.enqueueOfflineMutation).not.toHaveBeenCalled();
    expect(dispatchEvent).not.toHaveBeenCalled();

    await enqueueTriageMutations('user-1', [
      { articleId: 'a-1', type: 'restore' },
      { articleId: 'a-2', type: 'boost' },
    ]);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledTimes(2);
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).type).toBe(
      'feed-me-maybe:outbox-changed',
    );
    expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({
      scope: 'user-1',
    });

    const watermark = await syncMutationWatermark('user-1', {}, 1_700_000_123);
    expect(watermark).toBe(1_700_000_123);
    expect(mocks.advanceServerStateWatermark).toHaveBeenCalledWith(
      'user-1',
      1_700_000_123,
    );
  });

  it('completes online triage confirmation and cache updates without waiting for settleSupersededOfflineMutations to resolve', async () => {
    let resolveSupersede!: (ids: string[]) => void;
    mocks.clearSupersededOfflineMutations.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolveSupersede = resolve;
        }),
    );
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-nonblocking',
        changes: [{ changed: true, after: { hidden: true } }],
      }),
    );

    const outcome = await executeArticleTriage({
      articleId: 'a-nonblocking',
      action: 'hide',
      scope: 'user-1',
    });

    expect(outcome).toMatchObject({
      mode: 'online',
      operationId: 'op-nonblocking',
      changed: true,
    });
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-1',
      'a-nonblocking',
      'hide',
    );
    expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');
    expect(mocks.addToast).toHaveBeenCalledWith('Hidden', 'success');
    expect(mocks.clearSupersededOfflineMutations).toHaveBeenCalledWith(
      'user-1',
      'a-nonblocking',
      'hide',
    );

    resolveSupersede([]);
  });
});
