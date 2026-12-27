import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  invalidate: vi.fn(),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  enqueueOfflineMutation: vi.fn(),
  clearSupersededOfflineMutations: vi.fn(async (): Promise<string[]> => []),
  applyMutationToCachedArticle: vi.fn(async () => undefined),
  applyMutationsToCachedArticles: vi.fn(async () => undefined),
  cacheArticles: vi.fn(async () => undefined),
  advanceServerStateWatermark: vi.fn(async () => undefined),
  refreshCachedSnapshot: vi.fn(async () => true),
  updateCachedArticleSnoozedUntil: vi.fn(async () => undefined),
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
  applyMutationsToCachedArticles: mocks.applyMutationsToCachedArticles,
  cacheArticles: mocks.cacheArticles,
  advanceServerStateWatermark: mocks.advanceServerStateWatermark,
  refreshCachedSnapshot: mocks.refreshCachedSnapshot,
  updateCachedArticleSnoozedUntil: mocks.updateCachedArticleSnoozedUntil,
}));

import { clearSessionExpired, isSessionExpired } from '#lib/client/auth.ts';
import {
  clearOnlineSaves,
  getProtectedOnlineSaveIds,
  hasInFlightOnlineSaves,
} from '#lib/offline/online-saves.ts';
import { parseSearchQuery } from '#lib/search-query.ts';
import {
  applyTriageActionToArticle,
  BatchReadTriageError,
  canRestoreReaderArticle,
  chunkArticleIds,
  deriveInitialReaderHideReason,
  enqueueTriageMutations,
  executeArticleTriage,
  executeBatchReadTriage,
  executeScopedMarkRead,
  getCardTriageActions,
  isOpenHiddenReaderState,
  matchesSearchStateFilters,
  BatchTriageError,
  executeBatchTriage,
  MAX_ARTICLE_STATE_BATCH_SIZE,
  OFFLINE_STORAGE_FULL_TOAST_MESSAGE,
  ONLINE_ONLY_CONNECTION_REQUIRED_TOAST_MESSAGE,
  resolveReaderInteraction,
  resolveReaderToggleRead,
  resolveTriageErrorToastMessage,
  selectPositionalUnreadArticleIds,
  sendArticleToExternalService,
  SESSION_EXPIRED_RETRY_TOAST_MESSAGE,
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
    expect(mocks.cacheArticles).toHaveBeenCalledWith(
      'user-1',
      [optimisticBoostSnapshot],
      undefined,
      {
        supersededBy: [{ articleId: 'a-boost-offline', type: 'boost' }],
      },
    );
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

describe('executeArticleTriage integration with real cacheArticles and outbox records', () => {
  function createInMemoryOfflineDb() {
    const stores = new Map<string, Map<string, unknown>>([
      ['articles', new Map()],
      ['digests', new Map()],
      ['outbox', new Map()],
    ]);
    const meta = new Map<string, string | number>();
    const keyFor = (record: unknown) => {
      const value = record as { key?: string; id?: string };
      return value.key ?? value.id ?? '';
    };

    return {
      stores,
      meta,
      normalizeOfflineScope: (scope: string) => scope.trim(),
      scopedKey: (scope: string, id: string) => `${scope}\u0000${id}`,
      async getAllRecords(name: string) {
        return [...(stores.get(name)?.values() ?? [])];
      },
      async getMetaValue(key: string) {
        return meta.get(key);
      },
      async getMetaValues(keys: readonly string[]) {
        return new Map(keys.map((key) => [key, meta.get(key)]));
      },
      async putMetaValue(key: string, value: string | number) {
        meta.set(key, value);
      },
      async putMetaValues(
        entries: ReadonlyArray<readonly [string, string | number]>,
      ) {
        for (const [key, value] of entries) meta.set(key, value);
      },
      async updateMetaValues<T>(
        readKeys: readonly string[],
        compute: (values: ReadonlyMap<string, string | number | undefined>) => {
          writes?: ReadonlyArray<readonly [string, string | number]>;
          result: T;
        },
      ) {
        const snapshot = new Map(readKeys.map((key) => [key, meta.get(key)]));
        const { writes, result } = compute(snapshot);
        if (writes) {
          for (const [key, value] of writes) meta.set(key, value);
        }
        return result;
      },
      async clearOfflineStores() {
        for (const records of stores.values()) records.clear();
        meta.clear();
      },
      async putRecords(name: string, records: unknown[]) {
        const store = stores.get(name)!;
        for (const record of records) store.set(keyFor(record), record);
      },
      async replaceRecords(
        name: string,
        records: unknown[],
        removed: string[] = [],
      ) {
        const store = stores.get(name)!;
        for (const key of removed) store.delete(key);
        for (const record of records) store.set(keyFor(record), record);
      },
      async commitOutboxBatch(
        records: unknown[],
        removed: string[],
        sequenceKey: string,
        nextSequence: number,
      ) {
        const store = stores.get('outbox')!;
        for (const key of removed) store.delete(key);
        for (const record of records) store.set(keyFor(record), record);
        meta.set(sequenceKey, nextSequence);
      },
      async settleOutboxReplay(
        updated: Array<{ id: string }>,
        removed: string[],
      ) {
        const store = stores.get('outbox')!;
        for (const id of removed) store.delete(id);
        for (const record of updated) store.set(record.id, record);
      },
    };
  }

  async function loadRealTriageHarness() {
    vi.resetModules();
    const db = createInMemoryOfflineDb();
    const fetchWithCsrf = vi.fn();
    const addToast = vi.fn();
    const invalidate = vi.fn();
    const goto = vi.fn(async () => undefined);

    const pendingCleanups: Array<() => Promise<string[]>> = [];
    const cleanupPromises: Array<Promise<string[]>> = [];

    vi.doMock('$app/navigation', () => ({ goto, invalidate }));
    vi.doMock('#lib/client/csrf.ts', () => ({ fetchWithCsrf }));
    vi.doMock('#lib/stores/toast.svelte.ts', () => ({ addToast }));
    vi.doMock('#lib/offline/db.ts', async (importOriginal) => {
      const actual =
        await importOriginal<typeof import('#lib/offline/db.ts')>();
      return Object.assign(db, {
        MAX_QUOTA_EVICTION_PASSES: actual.MAX_QUOTA_EVICTION_PASSES,
        isQuotaExceededError: actual.isQuotaExceededError,
        withQuotaRecovery: actual.withQuotaRecovery,
      });
    });

    const realStore = await import('#lib/offline/store.ts');
    const realOutbox = await import('#lib/offline/outbox.ts');
    const realOnlineSaves = await import('#lib/offline/online-saves.ts');

    vi.doMock('#lib/offline/index.ts', () => ({
      enqueueOfflineMutation: realOutbox.enqueueOfflineMutation,
      clearSupersededOfflineMutations: (
        userScope: string,
        articleId: string,
        incomingType: Parameters<
          typeof realOutbox.clearSupersededOfflineMutations
        >[2],
      ) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const run = gate.then(() =>
          realOutbox.clearSupersededOfflineMutations(
            userScope,
            articleId,
            incomingType,
          ),
        );
        pendingCleanups.push(async () => {
          release();
          return run;
        });
        cleanupPromises.push(run);
        return run;
      },
      applyMutationToCachedArticle: realStore.applyMutationToCachedArticle,
      cacheArticles: realStore.cacheArticles,
      advanceServerStateWatermark: realStore.advanceServerStateWatermark,
    }));

    const realTriage = await import('./triage');
    await realStore.activateOfflineUser('user-1');
    realOnlineSaves.clearOnlineSaves();

    return {
      db,
      fetchWithCsrf,
      addToast,
      invalidate,
      realStore,
      realOutbox,
      realTriage,
      flushCleanups: async () => {
        while (pendingCleanups.length > 0) {
          const next = pendingCleanups.shift()!;
          await next();
        }
        await Promise.all(cleanupPromises.splice(0));
      },
      pendingCleanupCount: () => pendingCleanups.length,
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('#lib/offline/db.ts');
    vi.doUnmock('#lib/offline/index.ts');
  });

  it('commits saved: true immediately and after delayed cleanup for online save with pending and 401-blocked unsave while preserving unrelated queued mutations', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const harness = await loadRealTriageHarness();

    await harness.db.putRecords('outbox', [
      {
        id: 'mut-unsave-pending',
        idempotencyKey: 'idem-unsave-pending',
        scope: 'user-1',
        articleId: 'art-save-pending',
        type: 'unsave',
        dedupeKey: 'art-save-pending:save',
        queuedAt: 1_000,
        sequence: 1,
        attempts: 0,
        nextAttemptAt: 1_000,
        state: 'pending',
      },
      {
        id: 'mut-read-pending',
        idempotencyKey: 'idem-read-pending',
        scope: 'user-1',
        articleId: 'art-save-pending',
        type: 'read',
        dedupeKey: 'art-save-pending:read',
        queuedAt: 1_050,
        sequence: 2,
        attempts: 0,
        nextAttemptAt: 1_050,
        state: 'pending',
      },
      {
        id: 'mut-cp-pending',
        idempotencyKey: 'idem-cp-pending',
        scope: 'user-1',
        articleId: 'art-save-pending',
        type: 'reading_checkpoint',
        dedupeKey: 'art-save-pending:reading_checkpoint',
        queuedAt: 1_100,
        sequence: 3,
        attempts: 0,
        nextAttemptAt: 1_100,
        state: 'pending',
        checkpoint: {
          ratio: 0.65,
          headingId: 'h-3',
          headingText: 'Chapter 3',
          updatedAt: 1_100,
        },
      },
      {
        id: 'mut-unsave-401',
        idempotencyKey: 'idem-unsave-401',
        scope: 'user-1',
        articleId: 'art-save-401',
        type: 'unsave',
        dedupeKey: 'art-save-401:save',
        queuedAt: 1_200,
        sequence: 4,
        attempts: 1,
        nextAttemptAt: 1_200,
        state: 'blocked',
        blockedStatus: 401,
      },
    ]);

    harness.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-save-pending',
          changes: [
            { changed: true, createdAt: 2_000, after: { saved: true } },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-save-401',
          changes: [
            { changed: true, createdAt: 2_100, after: { saved: true } },
          ],
        }),
      );

    const outcomePending = await harness.realTriage.executeArticleTriage({
      articleId: 'art-save-pending',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: {
        id: 'art-save-pending',
        url: 'https://example.com/save-pending',
        title: 'Save Pending',
        saved: true,
        read: false,
      },
    });
    const outcomeBlocked = await harness.realTriage.executeArticleTriage({
      articleId: 'art-save-401',
      action: 'save',
      scope: 'user-1',
      cacheSnapshot: {
        id: 'art-save-401',
        url: 'https://example.com/save-401',
        title: 'Save 401',
        saved: true,
      },
    });

    expect(outcomePending).toMatchObject({ mode: 'online', changed: true });
    expect(outcomeBlocked).toMatchObject({ mode: 'online', changed: true });
    // Both cleanups are still delayed, proving executeArticleTriage did not block on them
    expect(harness.pendingCleanupCount()).toBe(2);
    expect(harness.db.stores.get('outbox')?.has('mut-unsave-pending')).toBe(
      true,
    );
    expect(harness.db.stores.get('outbox')?.has('mut-unsave-401')).toBe(true);

    // Immediately committed in IndexedDB articles store while outbox cleanup is still delayed:
    expect(
      harness.db.stores
        .get('articles')
        ?.get(harness.db.scopedKey('user-1', 'art-save-pending')),
    ).toMatchObject({
      saved: true,
      read: true,
      reading_progress_ratio: 0.65,
      reading_checkpoint_heading_id: 'h-3',
      reading_checkpoint_heading_text: 'Chapter 3',
    });
    expect(
      harness.db.stores
        .get('articles')
        ?.get(harness.db.scopedKey('user-1', 'art-save-401')),
    ).toMatchObject({
      saved: true,
    });

    // After delayed outbox cleanup finishes:
    await harness.flushCleanups();
    expect(harness.db.stores.get('outbox')?.has('mut-unsave-pending')).toBe(
      false,
    );
    expect(harness.db.stores.get('outbox')?.has('mut-unsave-401')).toBe(false);
    expect(harness.db.stores.get('outbox')?.has('mut-read-pending')).toBe(true);
    expect(harness.db.stores.get('outbox')?.has('mut-cp-pending')).toBe(true);

    expect(
      await harness.realStore.getCachedArticleById(
        'user-1',
        'art-save-pending',
      ),
    ).toMatchObject({
      saved: true,
      read: true,
      reading_progress_ratio: 0.65,
      reading_checkpoint_heading_id: 'h-3',
    });
    expect(
      await harness.realStore.getCachedArticleById('user-1', 'art-save-401'),
    ).toMatchObject({
      saved: true,
    });
  });

  it('commits confirmed flags immediately and after delayed cleanup for online restore, unhide, boost, and thumbs_up with pending and 401-blocked outbox records', async () => {
    vi.stubGlobal('navigator', { onLine: true });
    const harness = await loadRealTriageHarness();

    await harness.realStore.persistOfflineGlobalSettings('user-1', {
      articleOpenMode: 'reader',
      hideOnOpen: true,
      defaultArticleSort: 'ranked',
      defaultFeedFilter: 'all',
    });

    await harness.db.putRecords('outbox', [
      {
        id: 'mut-restore-hide',
        idempotencyKey: 'idem-restore-hide',
        scope: 'user-1',
        articleId: 'art-restore',
        type: 'hide',
        dedupeKey: 'art-restore:hide',
        queuedAt: 1_000,
        sequence: 1,
        attempts: 0,
        nextAttemptAt: 1_000,
        state: 'pending',
      },
      {
        id: 'mut-restore-open',
        idempotencyKey: 'idem-restore-open',
        scope: 'user-1',
        articleId: 'art-restore',
        type: 'open',
        hideOnOpen: true,
        dedupeKey: 'art-restore:open',
        queuedAt: 1_050,
        sequence: 2,
        attempts: 0,
        nextAttemptAt: 1_050,
        state: 'pending',
      },
      {
        id: 'mut-unhide-hide-401',
        idempotencyKey: 'idem-unhide-hide-401',
        scope: 'user-1',
        articleId: 'art-unhide',
        type: 'hide',
        dedupeKey: 'art-unhide:hide',
        queuedAt: 1_100,
        sequence: 3,
        attempts: 1,
        nextAttemptAt: 1_100,
        state: 'blocked',
        blockedStatus: 401,
      },
      {
        id: 'mut-boost-thumbs-down',
        idempotencyKey: 'idem-boost-thumbs-down',
        scope: 'user-1',
        articleId: 'art-boost',
        type: 'thumbs_down',
        dedupeKey: 'art-boost:hide',
        queuedAt: 1_200,
        sequence: 4,
        attempts: 0,
        nextAttemptAt: 1_200,
        state: 'pending',
      },
      {
        id: 'mut-like-thumbs-down-401',
        idempotencyKey: 'idem-like-thumbs-down-401',
        scope: 'user-1',
        articleId: 'art-like',
        type: 'thumbs_down',
        dedupeKey: 'art-like:hide',
        queuedAt: 1_300,
        sequence: 5,
        attempts: 1,
        nextAttemptAt: 1_300,
        state: 'blocked',
        blockedStatus: 401,
      },
    ]);

    const cases = [
      {
        articleId: 'art-restore',
        action: 'restore' as const,
        snapshot: {
          id: 'art-restore',
          url: 'https://example.com/restore',
          title: 'Restore',
          read: false,
          hidden: false,
          hide_on_open: false,
          thumbs_down: false,
          rejected: false,
        },
        expected: {
          read: true,
          hidden: false,
          hide_on_open: false,
          thumbs_down: false,
          rejected: false,
        },
      },
      {
        articleId: 'art-unhide',
        action: 'unhide' as const,
        snapshot: {
          id: 'art-unhide',
          url: 'https://example.com/unhide',
          title: 'Unhide',
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
        expected: {
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
      },
      {
        articleId: 'art-boost',
        action: 'boost' as const,
        snapshot: {
          id: 'art-boost',
          url: 'https://example.com/boost',
          title: 'Boost',
          thumbs_up: true,
          boosted: true,
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
        expected: {
          thumbs_up: true,
          boosted: true,
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
      },
      {
        articleId: 'art-like',
        action: 'thumbs_up' as const,
        snapshot: {
          id: 'art-like',
          url: 'https://example.com/like',
          title: 'Like',
          thumbs_up: true,
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
        expected: {
          thumbs_up: true,
          hidden: false,
          thumbs_down: false,
          rejected: false,
        },
      },
    ];

    for (const item of cases) {
      harness.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({
          operationId: `op-${item.action}`,
          changes: [{ changed: true, after: item.expected }],
        }),
      );
      const outcome = await harness.realTriage.executeArticleTriage({
        articleId: item.articleId,
        action: item.action,
        scope: 'user-1',
        cacheSnapshot: item.snapshot,
      });
      expect(outcome).toMatchObject({ mode: 'online', changed: true });
    }

    // All 4 outbox cleanups are still delayed (non-blocking)
    expect(harness.pendingCleanupCount()).toBe(4);

    // Wait for fire-and-forget cacheArticles writes to commit to IndexedDB while cleanups remain blocked
    for (const item of cases) {
      await vi.waitFor(() => {
        expect(
          harness.db.stores
            .get('articles')
            ?.get(harness.db.scopedKey('user-1', item.articleId)),
        ).toMatchObject(item.expected);
      });
    }

    // Release delayed cleanups and verify cached state stays consistent
    await harness.flushCleanups();
    expect(harness.db.stores.get('outbox')?.has('mut-restore-hide')).toBe(
      false,
    );
    expect(harness.db.stores.get('outbox')?.has('mut-unhide-hide-401')).toBe(
      false,
    );
    expect(harness.db.stores.get('outbox')?.has('mut-boost-thumbs-down')).toBe(
      false,
    );
    expect(
      harness.db.stores.get('outbox')?.has('mut-like-thumbs-down-401'),
    ).toBe(false);
    expect(
      harness.db.stores.get('outbox')?.get('mut-restore-open'),
    ).toMatchObject({ hideOnOpen: false });

    for (const item of cases) {
      expect(
        await harness.realStore.getCachedArticleById('user-1', item.articleId),
      ).toMatchObject(item.expected);
    }
  });
});

describe('positional unread selection and executeBatchReadTriage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOnlineSaves();
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('selects only eligible unread non-local non-pending articles strictly above or below the anchor', () => {
    const articles = [
      { id: 'a-1', read: false, local_only: false },
      { id: 'a-2', read: true, local_only: false },
      { id: 'a-3', read: false, local_only: true },
      { id: 'a-4', read: false, local_only: false },
      { id: 'anchor', read: false, local_only: false },
      { id: 'a-5', read: false, local_only: false },
      { id: 'a-6', read: false, local_only: false },
      { id: 'a-7', read: true, local_only: false },
    ];

    expect(
      selectPositionalUnreadArticleIds(articles, 'anchor', 'above', {
        'a-4': true,
      }),
    ).toEqual(['a-1']);

    expect(
      selectPositionalUnreadArticleIds(articles, 'anchor', 'below', {
        'a-6': true,
      }),
    ).toEqual(['a-5']);

    expect(selectPositionalUnreadArticleIds(articles, 'a-1', 'above')).toEqual(
      [],
    );
    expect(selectPositionalUnreadArticleIds(articles, 'a-7', 'below')).toEqual(
      [],
    );
    expect(
      selectPositionalUnreadArticleIds(articles, 'missing', 'below'),
    ).toEqual([]);
  });

  it('includes unread clusterMembers of read representatives in positional selection', () => {
    const articles = [
      {
        id: 'lead-1',
        read: false,
        local_only: false,
        clusterMembers: [
          { id: 'sib-1a', read: false },
          { id: 'sib-1b', read: true },
          { id: 'sib-1c', read: false },
          { id: 'lead-1', read: false },
          { id: 'sib-1a', read: false },
        ],
      },
      {
        id: 'lead-read',
        read: true,
        local_only: false,
        clusterMembers: [{ id: 'sib-read-lead', read: false }],
      },
      {
        id: 'lead-local',
        read: false,
        local_only: true,
        clusterMembers: [{ id: 'sib-local-lead', read: false }],
      },
      {
        id: 'lead-pending',
        read: false,
        local_only: false,
        clusterMembers: [{ id: 'sib-pending-lead', read: false }],
      },
      { id: 'anchor', read: false, local_only: false },
      {
        id: 'lead-below',
        read: false,
        local_only: false,
        clusterMembers: [
          { id: 'sib-below-1', read: false },
          { id: 'sib-below-2', read: false },
        ],
      },
    ];

    expect(
      selectPositionalUnreadArticleIds(articles, 'anchor', 'above', {
        'sib-1c': true,
        'lead-pending': true,
      }),
    ).toEqual(['lead-1', 'sib-1a', 'sib-read-lead']);

    expect(
      selectPositionalUnreadArticleIds(articles, 'anchor', 'below', {
        'sib-below-2': true,
      }),
    ).toEqual(['lead-below', 'sib-below-1']);
  });

  it('deduplicates and chunks articleIds at the 500-article server limit', () => {
    const ids = Array.from({ length: 501 }, (_, idx) => `art-${idx + 1}`);
    const chunks = chunkArticleIds([...ids, 'art-1', '  ']);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(MAX_ARTICLE_STATE_BATCH_SIZE);
    expect(chunks[1]).toEqual(['art-501']);
  });

  it('submits one batched POST /api/article-state request and undoes atomically via POST /api/article-state/undo', async () => {
    const onUndo = vi.fn(async () => undefined);
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-batch-1',
          serverRevision: 12,
          changes: [
            {
              articleId: 'a-1',
              changed: true,
              after: {
                read: true,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
            {
              articleId: 'a-2',
              changed: true,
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
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['a-1', 'a-2'],
          serverRevision: 13,
        }),
      );

    const outcome = await executeBatchReadTriage({
      articleIds: ['a-1', 'a-2'],
      scope: 'user-1',
      onUndo,
    });

    expect(outcome.mode).toBe('online');
    expect(outcome.operationIds).toEqual(['op-batch-1']);
    expect(outcome.changedArticleIds).toEqual(['a-1', 'a-2']);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchWithCsrf.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/article-state');
    expect(JSON.parse(String(init.body))).toMatchObject({
      articleIds: ['a-1', 'a-2'],
      action: 'read',
      skipFeedback: true,
    });

    expect(mocks.addToast).toHaveBeenCalledWith(
      'Marked 2 articles as read',
      'success',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    const [undoUrl, undoInit] = mocks.fetchWithCsrf.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(undoUrl).toBe('/api/article-state/undo');
    expect(JSON.parse(String(undoInit.body))).toEqual({
      operationId: 'op-batch-1',
    });
    expect(onUndo).toHaveBeenCalledWith(['a-1', 'a-2']);
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-1',
      'a-1',
      'unread',
    );
    expect(mocks.applyMutationToCachedArticle).toHaveBeenCalledWith(
      'user-1',
      'a-2',
      'unread',
    );
    expect(mocks.addToast).toHaveBeenLastCalledWith('Action undone', 'success');
  });

  it('queues all targeted read mutations via enqueueTriageMutations when offline or on transient HTTP error', async () => {
    vi.stubGlobal('navigator', { onLine: false });

    const offlineOutcome = await executeBatchReadTriage({
      articleIds: ['a-1', 'a-2', 'a-3'],
      scope: 'user-1',
    });

    expect(offlineOutcome.mode).toBe('offline');
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledTimes(3);
    const queuedItems = mocks.enqueueOfflineMutation.mock.calls.map(
      (call) =>
        call[1] as { articleId: string; type: string; idempotencyKey?: string },
    );
    expect(mocks.enqueueOfflineMutation.mock.calls[0]?.[0]).toBe('user-1');
    for (const item of queuedItems)
      expect(item).toMatchObject({ feedbackArticleIds: [] });
    expect(queuedItems.map((m) => m.articleId)).toEqual(['a-1', 'a-2', 'a-3']);
    expect(queuedItems.every((m) => m.type === 'read')).toBe(true);
    expect(new Set(queuedItems.map((m) => m.idempotencyKey)).size).toBe(3);

    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: true });
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    );

    const transientOutcome = await executeBatchReadTriage({
      articleIds: ['a-4', 'a-5'],
      scope: 'user-1',
    });
    expect(transientOutcome.mode).toBe('offline');
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledTimes(2);
    const transientItems = mocks.enqueueOfflineMutation.mock.calls.map(
      (call) => call[1] as { articleId: string; type: string },
    );
    for (const item of transientItems)
      expect(item).toMatchObject({ feedbackArticleIds: [] });
    expect(transientItems.map((m) => m.articleId)).toEqual(['a-4', 'a-5']);
  });

  it('chunks batches above 500 articles across sequential server calls and undoes all chunks', async () => {
    const ids = Array.from({ length: 501 }, (_, idx) => `bulk-${idx + 1}`);
    const onUndo = vi.fn(async () => undefined);

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-chunk-1',
          changes: ids.slice(0, 500).map((articleId) => ({
            articleId,
            changed: true,
          })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-chunk-2',
          changes: [{ articleId: 'bulk-501', changed: true }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['bulk-501'],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ids.slice(0, 500),
        }),
      );

    const outcome = await executeBatchReadTriage({
      articleIds: ids,
      scope: 'user-1',
      onUndo,
    });

    expect(outcome.mode).toBe('online');
    expect(outcome.operationIds).toEqual(['op-chunk-1', 'op-chunk-2']);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(
      String(
        (mocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])[1].body,
      ),
    );
    const secondBody = JSON.parse(
      String(
        (mocks.fetchWithCsrf.mock.calls[1] as [string, RequestInit])[1].body,
      ),
    );
    expect(firstBody.articleIds).toHaveLength(500);
    expect(secondBody.articleIds).toEqual(['bulk-501']);

    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(4);
    expect(
      JSON.parse(
        String(
          (mocks.fetchWithCsrf.mock.calls[2] as [string, RequestInit])[1].body,
        ),
      ),
    ).toEqual({ operationId: 'op-chunk-2' });
    expect(
      JSON.parse(
        String(
          (mocks.fetchWithCsrf.mock.calls[3] as [string, RequestInit])[1].body,
        ),
      ),
    ).toEqual({ operationId: 'op-chunk-1' });
    expect(onUndo).toHaveBeenCalledWith(['bulk-501', ...ids.slice(0, 500)]);
  });

  it('retains committed operation IDs, reports partial count, and offers Undo when a later chunk fails with a permanent HTTP error', async () => {
    const ids = Array.from({ length: 501 }, (_, idx) => `partial-${idx + 1}`);
    const firstChunk = ids.slice(0, 500);
    const onUndo = vi.fn(async () => undefined);

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-partial-1',
          changes: firstChunk.map((articleId) => ({
            articleId,
            changed: true,
            after: {
              read: true,
              saved: false,
              hidden: false,
              thumbsUp: false,
              thumbsDown: false,
            },
          })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: 'Invalid articleId' }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: firstChunk,
        }),
      );

    let caughtError: unknown;
    try {
      await executeBatchReadTriage({
        articleIds: ids,
        scope: 'user-1',
        onUndo,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(BatchReadTriageError);
    const batchError = caughtError as BatchReadTriageError;
    expect(batchError.message).toBe('Invalid articleId');
    expect(batchError.committedArticleIds).toEqual(firstChunk);
    expect(batchError.operationIds).toEqual(['op-partial-1']);
    expect(batchError.changedArticleIds).toEqual(firstChunk);
    expect(batchError.failedCount).toBe(1);
    expect(batchError.toastShown).toBe(true);
    expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');

    expect(mocks.addToast).toHaveBeenCalledWith(
      'Marked 500 articles as read; 1 failed',
      'warning',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(3);
    const [undoUrl, undoInit] = mocks.fetchWithCsrf.mock.calls[2] as [
      string,
      RequestInit,
    ];
    expect(undoUrl).toBe('/api/article-state/undo');
    expect(JSON.parse(String(undoInit.body))).toEqual({
      operationId: 'op-partial-1',
    });
    expect(onUndo).toHaveBeenCalledWith(firstChunk);
    expect(mocks.addToast).toHaveBeenLastCalledWith('Action undone', 'success');
  });

  it('preserves the committed boundary and offers Undo when offline enqueue fails after a successful chunk', async () => {
    const ids = Array.from({ length: 501 }, (_, idx) => `enq-${idx + 1}`);
    const firstChunk = ids.slice(0, 500);

    for (const secondStatus of [503, 401] as const) {
      vi.clearAllMocks();
      const onUndo = vi.fn(async () => undefined);
      const quotaError = new DOMException(
        'Quota exceeded',
        'QuotaExceededError',
      );
      mocks.enqueueOfflineMutation.mockRejectedValueOnce(quotaError);
      mocks.fetchWithCsrf
        .mockResolvedValueOnce(
          Response.json({
            operationId: `op-enq-${secondStatus}`,
            changes: firstChunk.map((articleId) => ({
              articleId,
              changed: true,
            })),
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            secondStatus === 401
              ? JSON.stringify({ error: 'Unauthorized' })
              : 'Service Unavailable',
            { status: secondStatus },
          ),
        )
        .mockResolvedValueOnce(
          Response.json({
            restoredArticleIds: firstChunk,
          }),
        );

      let caughtError: unknown;
      try {
        await executeBatchReadTriage({
          articleIds: ids,
          scope: 'user-1',
          onUndo,
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(BatchReadTriageError);
      const batchError = caughtError as BatchReadTriageError;
      expect(batchError.message).toBe(OFFLINE_STORAGE_FULL_TOAST_MESSAGE);
      expect(batchError.cause).toBe(quotaError);
      expect(batchError.committedArticleIds).toEqual(firstChunk);
      expect(batchError.operationIds).toEqual([`op-enq-${secondStatus}`]);
      expect(batchError.changedArticleIds).toEqual(firstChunk);
      expect(batchError.failedCount).toBe(1);
      expect(batchError.toastShown).toBe(true);
      expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');

      expect(mocks.addToast).toHaveBeenCalledWith(
        'Marked 500 articles as read; 1 could not be queued',
        'warning',
        3000,
        expect.objectContaining({ label: 'Undo' }),
      );
      const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
        run: () => Promise<void>;
      };
      await undoAction.run();

      expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(3);
      expect(
        JSON.parse(
          String(
            (mocks.fetchWithCsrf.mock.calls[2] as [string, RequestInit])[1]
              .body,
          ),
        ),
      ).toEqual({ operationId: `op-enq-${secondStatus}` });
      expect(onUndo).toHaveBeenCalledWith(firstChunk);
    }

    // When offline enqueue fails before any chunk is committed, re-throw the raw error without a partial toast
    vi.clearAllMocks();
    const rawQuotaError = new DOMException(
      'Quota exceeded',
      'QuotaExceededError',
    );
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    );
    mocks.enqueueOfflineMutation.mockRejectedValueOnce(rawQuotaError);

    await expect(
      executeBatchReadTriage({
        articleIds: ['only-1', 'only-2'],
        scope: 'user-1',
      }),
    ).rejects.toBe(rawQuotaError);
    expect(mocks.addToast).not.toHaveBeenCalled();
  });

  it('never queues unread for unchanged chunks during transient Undo when one chunk was already read and another changed', async () => {
    const ids = Array.from({ length: 501 }, (_, idx) => `mixed-${idx + 1}`);
    const firstChunk = ids.slice(0, 500);

    // Case 1: Chunk 1 was already read (chunkChangedIds empty), Chunk 2 changed (mixed-501)
    const onUndoCase1 = vi.fn(async () => undefined);
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-already-read-1',
          changes: firstChunk.map((articleId) => ({
            articleId,
            changed: false,
          })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-changed-2',
          changes: [{ articleId: 'mixed-501', changed: true }],
        }),
      )
      .mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503 }),
      );

    await executeBatchReadTriage({
      articleIds: ids,
      scope: 'user-1',
      onUndo: onUndoCase1,
    });

    expect(mocks.addToast).toHaveBeenCalledWith(
      'Marked 1 article as read',
      'success',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );
    const undoCase1 = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoCase1.run();

    // Only op-changed-2 is undone; op-already-read-1 is skipped and none of its 500 articles are queued
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(3);
    expect(
      JSON.parse(
        String(
          (mocks.fetchWithCsrf.mock.calls[2] as [string, RequestInit])[1].body,
        ),
      ),
    ).toEqual({ operationId: 'op-changed-2' });
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        articleId: 'mixed-501',
        type: 'unread',
      }),
    );
    expect(onUndoCase1).toHaveBeenCalledWith(['mixed-501']);

    // Case 2: Chunk 1 had 2 changed articles, Chunk 2 was already read (chunkChangedIds empty)
    vi.clearAllMocks();
    const onUndoCase2 = vi.fn(async () => undefined);
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-partial-changed-1',
          changes: firstChunk.map((articleId, idx) => ({
            articleId,
            changed: idx < 2,
          })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-already-read-2',
          changes: [{ articleId: 'mixed-501', changed: false }],
        }),
      )
      .mockResolvedValueOnce(
        new Response('Service Unavailable', { status: 503 }),
      );

    await executeBatchReadTriage({
      articleIds: ids,
      scope: 'user-1',
      onUndo: onUndoCase2,
    });

    const undoCase2 = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoCase2.run();

    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(3);
    expect(
      JSON.parse(
        String(
          (mocks.fetchWithCsrf.mock.calls[2] as [string, RequestInit])[1].body,
        ),
      ),
    ).toEqual({ operationId: 'op-partial-changed-1' });
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledTimes(2);
    const queuedCase2Ids = mocks.enqueueOfflineMutation.mock.calls.map(
      (call) => (call[1] as { articleId: string; type: string }).articleId,
    );
    expect(queuedCase2Ids).toEqual(['mixed-1', 'mixed-2']);
    expect(onUndoCase2).toHaveBeenCalledWith(['mixed-1', 'mixed-2']);
  });

  it('propagates multi-member cluster triage actions online, through Undo, and into offline outbox/cache sync', async () => {
    const okJson = (payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        okJson({
          operationId: 'op-cluster-read',
          serverRevision: 10,
          changes: [
            {
              articleId: 'rep-1',
              changed: true,
              before: {
                read: false,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
              after: {
                read: true,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
            {
              articleId: 'sib-1',
              changed: true,
              before: {
                read: false,
                saved: false,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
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
      )
      .mockResolvedValueOnce(
        okJson({
          operationId: 'op-cluster-read',
          restoredArticleIds: ['rep-1', 'sib-1'],
          conflicts: [],
          serverRevision: 11,
        }),
      );

    const onUndo = vi.fn();
    const res = await executeArticleTriage({
      articleId: 'rep-1',
      articleIds: ['rep-1', 'sib-1'],
      action: 'read',
      scope: 'user-1',
      onUndo,
    });

    expect(res.mode).toBe('online');
    expect(res.after?.read).toBe(true);
    const requestBody = JSON.parse(
      String(
        (mocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])[1].body,
      ),
    ) as {
      articleIds: string[];
      feedbackArticleIds?: string[];
      action: string;
    };
    expect(requestBody.articleIds).toEqual(['rep-1', 'sib-1']);
    expect(requestBody.feedbackArticleIds).toEqual(['rep-1']);
    expect(requestBody.action).toBe('read');
    expect(mocks.applyMutationsToCachedArticles).toHaveBeenCalledWith(
      'user-1',
      [
        { articleId: 'rep-1', type: 'read' },
        { articleId: 'sib-1', type: 'read' },
      ],
    );
    expect(mocks.invalidate).toHaveBeenCalledWith('app:reader-counts');

    // Undo restores all cluster members in one operation and syncs cached articles.
    mocks.applyMutationsToCachedArticles.mockClear();
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(mocks.applyMutationsToCachedArticles).toHaveBeenCalledWith(
      'user-1',
      [
        { articleId: 'rep-1', type: 'unread' },
        { articleId: 'sib-1', type: 'unread' },
      ],
    );

    // Offline fallback queues mutations for every cluster member, scoping feedback to primary only.
    mocks.enqueueOfflineMutation.mockClear();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    );
    const offlineRes = await executeArticleTriage({
      articleId: 'rep-1',
      articleIds: ['rep-1', 'sib-1'],
      action: 'hide',
      scope: 'user-1',
    });
    expect(offlineRes.mode).toBe('offline');
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledTimes(2);
    const queuedPayloads = mocks.enqueueOfflineMutation.mock.calls.map(
      (c) =>
        c[1] as {
          articleId: string;
          type: string;
          feedbackArticleIds?: string[];
        },
    );
    expect(queuedPayloads).toEqual([
      expect.objectContaining({ articleId: 'rep-1', type: 'hide' }),
      expect.objectContaining({
        articleId: 'sib-1',
        type: 'hide',
        feedbackArticleIds: [],
      }),
    ]);
    expect(queuedPayloads[0]?.feedbackArticleIds).toBeUndefined();
  });

  it('sends feedbackArticleIds: [articleId] for clustered thumbs_down and omits it for single-article triage', async () => {
    const okJson = (payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        okJson({
          operationId: 'op-cluster-dislike',
          serverRevision: 20,
          changes: [
            { articleId: 'rep-1', changed: true },
            { articleId: 'sib-1', changed: true },
          ],
        }),
      )
      .mockResolvedValueOnce(
        okJson({
          operationId: 'op-single-dislike',
          serverRevision: 21,
          changes: [{ articleId: 'solo-1', changed: true }],
        }),
      );

    await executeArticleTriage({
      articleId: 'rep-1',
      articleIds: ['rep-1', 'sib-1'],
      action: 'thumbs_down',
      scope: 'user-1',
    });
    const clusterBody = JSON.parse(
      String(
        (mocks.fetchWithCsrf.mock.calls[0] as [string, RequestInit])[1].body,
      ),
    ) as {
      articleIds?: string[];
      feedbackArticleIds?: string[];
      action: string;
    };
    expect(clusterBody.articleIds).toEqual(['rep-1', 'sib-1']);
    expect(clusterBody.feedbackArticleIds).toEqual(['rep-1']);
    expect(clusterBody.action).toBe('reject');

    await executeArticleTriage({
      articleId: 'solo-1',
      action: 'thumbs_down',
      scope: 'user-1',
    });
    const singleBody = JSON.parse(
      String(
        (mocks.fetchWithCsrf.mock.calls[1] as [string, RequestInit])[1].body,
      ),
    ) as {
      articleId?: string;
      feedbackArticleIds?: string[];
      action: string;
    };
    expect(singleBody.articleId).toBe('solo-1');
    expect(singleBody.feedbackArticleIds).toBeUndefined();
    expect(singleBody.action).toBe('reject');
  });
});

describe('executeScopedMarkRead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOnlineSaves();
    vi.stubGlobal('navigator', { onLine: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('syncs all deduplicated affected and loaded IDs in one awaited batch before onApplied', async () => {
    const scope = 'scoped-user-apply';
    const events: string[] = [];
    let resolveCacheWrite!: () => void;
    const cacheWritePromise = new Promise<void>((resolve) => {
      resolveCacheWrite = resolve;
    });

    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        dryRun: false,
        matchingCount: 4,
        markedCount: 4,
        operationId: 'op-scoped-1',
        idempotencyKey: 'idem-1',
        idempotent: false,
        affectedArticleIds: ['art-1', 'art-2', 'art-3'],
        loadedAffectedArticleIds: ['art-1', 'art-4'],
        affectedArticleIdsTruncated: false,
        serverRevision: 10,
      }),
    );

    mocks.applyMutationsToCachedArticles.mockImplementationOnce(async () => {
      events.push('cache-write:start');
      await cacheWritePromise;
      events.push('cache-write:end');
    });

    const onApplied = vi.fn(async () => {
      events.push('onApplied');
    });

    const runPromise = executeScopedMarkRead({
      scope,
      feedId: 'feed-1',
      loadedArticleIds: ['art-1', 'art-4'],
      onApplied,
    });

    await vi.waitFor(() => {
      expect(mocks.applyMutationsToCachedArticles).toHaveBeenCalledTimes(1);
    });
    expect(onApplied).not.toHaveBeenCalled();

    resolveCacheWrite();
    const outcome = await runPromise;

    expect(outcome.status).toBe('ok');
    expect(events).toEqual([
      'cache-write:start',
      'cache-write:end',
      'onApplied',
    ]);
    const settledForScope = (
      mocks.clearSupersededOfflineMutations.mock.calls as unknown[][]
    )
      .filter((call) => call[0] === scope)
      .map((call) => [call[0], call[1], call[2]]);
    expect(settledForScope).toEqual([
      [scope, 'art-1', 'read'],
      [scope, 'art-2', 'read'],
      [scope, 'art-3', 'read'],
      [scope, 'art-4', 'read'],
    ]);
    expect(mocks.applyMutationsToCachedArticles).toHaveBeenCalledWith(scope, [
      { articleId: 'art-1', type: 'read' },
      { articleId: 'art-2', type: 'read' },
      { articleId: 'art-3', type: 'read' },
      { articleId: 'art-4', type: 'read' },
    ]);
    expect(mocks.applyMutationToCachedArticle).not.toHaveBeenCalled();
    expect(mocks.refreshCachedSnapshot).not.toHaveBeenCalled();
  });

  it('refreshes cached snapshot in the background on truncated responses for both apply and undo', async () => {
    const scope = 'scoped-user-truncated';
    const events: string[] = [];
    mocks.applyMutationsToCachedArticles.mockImplementation(async () => {
      events.push('batch-write');
    });
    mocks.refreshCachedSnapshot.mockImplementation(() => {
      events.push('snapshot-refresh');
      return new Promise<boolean>(() => undefined);
    });

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          dryRun: false,
          matchingCount: 650,
          markedCount: 650,
          operationId: 'op-truncated-1',
          idempotencyKey: 'idem-trunc',
          idempotent: false,
          affectedArticleIds: ['a-1', 'a-2'],
          loadedAffectedArticleIds: ['a-1'],
          affectedArticleIdsTruncated: true,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-truncated-1',
          restoredArticleIds: ['a-1', 'a-2', 'a-501'],
          conflicts: [],
        }),
      );

    const onApplied = vi.fn(() => {
      events.push('onApplied');
    });
    const onUndo = vi.fn(() => {
      events.push('onUndo');
    });

    const outcome = await executeScopedMarkRead({
      scope,
      loadedArticleIds: ['a-1'],
      onApplied,
      onUndo,
    });

    expect(outcome.status).toBe('ok');
    expect(events).toEqual(['batch-write', 'snapshot-refresh', 'onApplied']);
    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledTimes(1);
    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledWith(scope, {
      force: true,
    });

    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(events).toEqual([
      'batch-write',
      'snapshot-refresh',
      'onApplied',
      'batch-write',
      'snapshot-refresh',
      'onUndo',
    ]);
    expect(mocks.refreshCachedSnapshot).toHaveBeenCalledTimes(2);
    expect(mocks.refreshCachedSnapshot).toHaveBeenNthCalledWith(2, scope, {
      force: true,
    });
  });

  it('undo restores all deduplicated off-page restoredArticleIds in one awaited batch before onUndo', async () => {
    const scope = 'scoped-user-undo';
    const events: string[] = [];
    const restoredIds = Array.from({ length: 505 }, (_, i) => `art-${i + 1}`);
    restoredIds.push('art-1');

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          dryRun: false,
          matchingCount: 505,
          markedCount: 505,
          operationId: 'op-undo-all',
          idempotencyKey: 'idem-undo',
          idempotent: false,
          affectedArticleIds: ['art-1', 'art-2'],
          loadedAffectedArticleIds: ['art-1'],
          affectedArticleIdsTruncated: false,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-undo-all',
          restoredArticleIds: restoredIds,
          conflicts: [],
        }),
      );

    let resolveUndoWrite!: () => void;
    const undoWritePromise = new Promise<void>((resolve) => {
      resolveUndoWrite = resolve;
    });

    mocks.applyMutationsToCachedArticles
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        events.push('undo-cache:start');
        await undoWritePromise;
        events.push('undo-cache:end');
      });

    const onUndo = vi.fn(async () => {
      events.push('onUndo');
    });

    await executeScopedMarkRead({
      scope,
      loadedArticleIds: ['art-1'],
      onUndo,
    });

    mocks.clearSupersededOfflineMutations.mockClear();

    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    const undoPromise = undoAction.run();

    await vi.waitFor(() => {
      expect(mocks.applyMutationsToCachedArticles).toHaveBeenCalledTimes(2);
    });
    expect(onUndo).not.toHaveBeenCalled();

    resolveUndoWrite();
    await undoPromise;

    expect(events).toEqual(['undo-cache:start', 'undo-cache:end', 'onUndo']);
    const expectedUniqueIds = Array.from(
      { length: 505 },
      (_, i) => `art-${i + 1}`,
    );
    const settledUndoForScope = (
      mocks.clearSupersededOfflineMutations.mock.calls as unknown[][]
    ).filter((call) => call[0] === scope);
    expect(settledUndoForScope).toHaveLength(505);
    expect(mocks.applyMutationsToCachedArticles).toHaveBeenNthCalledWith(
      2,
      scope,
      expectedUniqueIds.map((articleId) => ({ articleId, type: 'unread' })),
    );
    expect(mocks.applyMutationToCachedArticle).not.toHaveBeenCalled();
    expect(mocks.refreshCachedSnapshot).not.toHaveBeenCalled();
    expect(onUndo).toHaveBeenCalledWith(restoredIds);
  });

  it('catches IndexedDB batch write errors without blocking callbacks or toasts', async () => {
    const scope = 'scoped-user-idb-err';
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          dryRun: false,
          matchingCount: 2,
          markedCount: 2,
          operationId: 'op-idb-err',
          idempotencyKey: 'idem-err',
          idempotent: false,
          affectedArticleIds: ['art-1', 'art-2'],
          loadedAffectedArticleIds: ['art-1'],
          affectedArticleIdsTruncated: false,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-idb-err',
          restoredArticleIds: ['art-1', 'art-2'],
          conflicts: [],
        }),
      );

    mocks.applyMutationsToCachedArticles
      .mockRejectedValueOnce(new Error('IndexedDB unavailable'))
      .mockRejectedValueOnce(new Error('IndexedDB unavailable'));

    const onApplied = vi.fn();
    const onUndo = vi.fn();

    const outcome = await executeScopedMarkRead({
      scope,
      loadedArticleIds: ['art-1'],
      onApplied,
      onUndo,
    });

    expect(outcome.status).toBe('ok');
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith(
      'Marked 2 articles as read',
      'success',
      6000,
      expect.objectContaining({ label: 'Undo' }),
    );

    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(onUndo).toHaveBeenCalledWith(['art-1', 'art-2']);
    expect(mocks.addToast).toHaveBeenLastCalledWith('Action undone', 'success');
  });

  it('blocks false-success offline undo for snooze and unsnooze when undo hits a transient failure', async () => {
    const futureTs = Date.now() + 2 * 60 * 60 * 1000;

    for (const action of ['snooze', 'unsnooze'] as const) {
      vi.clearAllMocks();
      const onUndo = vi.fn();
      mocks.fetchWithCsrf
        .mockResolvedValueOnce(
          Response.json({
            operationId: `op-${action}-transient-undo`,
            changes: [
              {
                articleId: `art-${action}`,
                changed: true,
                before: {
                  read: false,
                  saved: false,
                  hidden: false,
                  snoozedUntil: action === 'unsnooze' ? futureTs : null,
                  thumbsUp: false,
                  thumbsDown: false,
                },
                after: {
                  read: false,
                  saved: false,
                  hidden: false,
                  snoozedUntil: action === 'snooze' ? futureTs : null,
                  thumbsUp: false,
                  thumbsDown: false,
                },
              },
            ],
          }),
        )
        .mockRejectedValueOnce(new TypeError('Failed to fetch'));

      await executeArticleTriage({
        articleId: `art-${action}`,
        action,
        ...(action === 'snooze' ? { snoozedUntil: futureTs } : {}),
        scope: 'user-1',
        onUndo,
      });

      const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
        run: () => Promise<void>;
      };
      expect(undoAction).toBeDefined();

      mocks.addToast.mockClear();
      await undoAction.run();

      expect(onUndo).not.toHaveBeenCalled();
      expect(mocks.enqueueOfflineMutation).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        'Undoing this action requires a connection',
        'error',
      );
      expect(mocks.addToast).not.toHaveBeenCalledWith(
        'Action queued — will sync when you’re online',
        'info',
      );
    }
  });

  it('marks session expired and preserves session-expired guidance on HTTP 401 for snooze and unsnooze', async () => {
    const futureTs = Date.now() + 2 * 60 * 60 * 1000;

    for (const action of ['snooze', 'unsnooze'] as const) {
      vi.clearAllMocks();
      clearSessionExpired();
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
        }),
      );

      let caughtError: unknown;
      try {
        await executeArticleTriage({
          articleId: `art-401-${action}`,
          action,
          ...(action === 'snooze' ? { snoozedUntil: futureTs } : {}),
          scope: 'user-1',
        });
      } catch (error) {
        caughtError = error;
      }

      expect(isSessionExpired()).toBe(true);
      expect(mocks.enqueueOfflineMutation).not.toHaveBeenCalled();
      expect(mocks.addToast).toHaveBeenCalledWith(
        SESSION_EXPIRED_RETRY_TOAST_MESSAGE,
        'warning',
      );
      expect(
        resolveTriageErrorToastMessage(caughtError, `Failed to ${action}`),
      ).toBe(SESSION_EXPIRED_RETRY_TOAST_MESSAGE);
    }

    // Offline connection-required error is also preserved by resolveTriageErrorToastMessage
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: false });
    let offlineError: unknown;
    try {
      await executeArticleTriage({
        articleId: 'art-offline-snooze',
        action: 'snooze',
        snoozedUntil: futureTs,
        scope: 'user-1',
      });
    } catch (error) {
      offlineError = error;
    }
    expect(
      resolveTriageErrorToastMessage(offlineError, 'Failed to snooze article'),
    ).toBe(ONLINE_ONLY_CONNECTION_REQUIRED_TOAST_MESSAGE);
    clearSessionExpired();
  });

  it('patches IndexedDB snoozed_until after online snooze, unsnooze, and online undo of both', async () => {
    const futureTs = Date.now() + 4 * 60 * 60 * 1000;

    // 1. Online snooze + online undo
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-snooze-cache',
          changes: [
            {
              articleId: 'art-snooze-cache',
              changed: true,
              before: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: null,
                thumbsUp: false,
                thumbsDown: false,
              },
              after: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: futureTs,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-snooze-cache',
          restoredArticleIds: ['art-snooze-cache'],
          conflicts: [],
        }),
      );

    await executeArticleTriage({
      articleId: 'art-snooze-cache',
      action: 'snooze',
      snoozedUntil: futureTs,
      scope: 'user-1',
      onUndo: vi.fn(),
    });

    expect(mocks.updateCachedArticleSnoozedUntil).toHaveBeenCalledWith(
      'user-1',
      ['art-snooze-cache'],
      futureTs,
    );

    const undoSnooze = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoSnooze.run();

    expect(mocks.updateCachedArticleSnoozedUntil).toHaveBeenLastCalledWith(
      'user-1',
      ['art-snooze-cache'],
      null,
    );

    // 2. Online unsnooze + online undo
    vi.clearAllMocks();
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-unsnooze-cache',
          changes: [
            {
              articleId: 'art-unsnooze-cache',
              changed: true,
              before: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: futureTs,
                thumbsUp: false,
                thumbsDown: false,
              },
              after: {
                read: false,
                saved: false,
                hidden: false,
                snoozedUntil: null,
                thumbsUp: false,
                thumbsDown: false,
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-unsnooze-cache',
          restoredArticleIds: ['art-unsnooze-cache'],
          conflicts: [],
        }),
      );

    await executeArticleTriage({
      articleId: 'art-unsnooze-cache',
      action: 'unsnooze',
      scope: 'user-1',
      onUndo: vi.fn(),
    });

    expect(mocks.updateCachedArticleSnoozedUntil).toHaveBeenCalledWith(
      'user-1',
      ['art-unsnooze-cache'],
      null,
    );

    const undoUnsnooze = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoUnsnooze.run();

    expect(mocks.updateCachedArticleSnoozedUntil).toHaveBeenLastCalledWith(
      'user-1',
      ['art-unsnooze-cache'],
      futureTs,
    );
  });

  it('executeBatchTriage undo only inverts ids the batch actually changed', async () => {
    const after = { read: true, saved: false, hidden: false };
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-mixed',
          changes: [
            { articleId: 'was-read', changed: false, after },
            { articleId: 'was-unread', changed: true, after },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ['was-read', 'was-unread'],
          conflicts: [],
        }),
      );
    const onUndo = vi.fn();

    await executeBatchTriage({
      articleIds: ['was-read', 'was-unread'],
      action: 'read',
      scope: 'mixed-undo',
      onUndo,
    });
    mocks.applyMutationToCachedArticle.mockClear();
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();

    expect(mocks.applyMutationToCachedArticle.mock.calls).toEqual([
      ['mixed-undo', 'was-unread', 'unread'],
    ]);
    expect(onUndo).toHaveBeenCalledWith(['was-unread']);
  });

  it('executeBatchTriage chunks >500 IDs for hide/save/unsave/unread/snooze and supports reverse-order undo and partial failure rollback details', async () => {
    const ids = Array.from(
      { length: MAX_ARTICLE_STATE_BATCH_SIZE + 2 },
      (_, idx) => `batch-${idx + 1}`,
    );

    // 1. Multi-chunk hide with reverse-order Undo
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-hide-chunk-1',
          changes: ids
            .slice(0, MAX_ARTICLE_STATE_BATCH_SIZE)
            .map((articleId) => ({
              articleId,
              changed: true,
              after: {
                read: false,
                saved: false,
                hidden: true,
                thumbsUp: false,
                thumbsDown: false,
              },
            })),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-hide-chunk-2',
          changes: ids.slice(MAX_ARTICLE_STATE_BATCH_SIZE).map((articleId) => ({
            articleId,
            changed: true,
            after: {
              read: false,
              saved: false,
              hidden: true,
              thumbsUp: false,
              thumbsDown: false,
            },
          })),
        }),
      );

    const onUndo = vi.fn();
    const hideResult = await executeBatchTriage({
      articleIds: ids,
      action: 'hide',
      scope: 'user-1',
      onUndo,
    });

    expect(hideResult.mode).toBe('online');
    expect(hideResult.operationIds).toEqual([
      'op-hide-chunk-1',
      'op-hide-chunk-2',
    ]);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(
      String((mocks.fetchWithCsrf.mock.calls[0]?.[1] as RequestInit).body),
    ) as { articleIds: string[]; action: string; skipFeedback?: boolean };
    expect(firstBody.articleIds).toHaveLength(MAX_ARTICLE_STATE_BATCH_SIZE);
    expect(firstBody.action).toBe('hide');
    expect(firstBody.skipFeedback).toBeUndefined();

    // Run undo and verify reverse order
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ids.slice(MAX_ARTICLE_STATE_BATCH_SIZE),
          conflicts: [],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          restoredArticleIds: ids.slice(0, MAX_ARTICLE_STATE_BATCH_SIZE),
          conflicts: [],
        }),
      );
    const undoAction = mocks.addToast.mock.calls[0]?.[3] as {
      run: () => Promise<void>;
    };
    await undoAction.run();
    expect(
      JSON.parse(
        String((mocks.fetchWithCsrf.mock.calls[2]?.[1] as RequestInit).body),
      ),
    ).toEqual({ operationId: 'op-hide-chunk-2' });
    expect(
      JSON.parse(
        String((mocks.fetchWithCsrf.mock.calls[3]?.[1] as RequestInit).body),
      ),
    ).toEqual({ operationId: 'op-hide-chunk-1' });
    expect(onUndo).toHaveBeenCalledWith([
      ...ids.slice(MAX_ARTICLE_STATE_BATCH_SIZE),
      ...ids.slice(0, MAX_ARTICLE_STATE_BATCH_SIZE),
    ]);

    // 2. Partial chunk failure on save throws BatchTriageError with committedArticleIds
    vi.clearAllMocks();
    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        Response.json({
          operationId: 'op-save-chunk-1',
          changes: ids
            .slice(0, MAX_ARTICLE_STATE_BATCH_SIZE)
            .map((articleId) => ({
              articleId,
              changed: true,
              after: {
                read: false,
                saved: true,
                hidden: false,
                thumbsUp: false,
                thumbsDown: false,
              },
            })),
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Chunk 2 rejected' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    let caughtError: unknown;
    try {
      await executeBatchTriage({
        articleIds: ids,
        action: 'save',
        scope: 'user-1',
        onUndo: vi.fn(),
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(BatchTriageError);
    const batchErr = caughtError as BatchTriageError;
    expect(batchErr.committedArticleIds).toHaveLength(
      MAX_ARTICLE_STATE_BATCH_SIZE,
    );
    expect(batchErr.failedCount).toBe(2);
    expect(batchErr.toastShown).toBe(true);
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('Saved 500 articles; 2 failed'),
      'warning',
      3000,
      expect.objectContaining({ label: 'Undo' }),
    );

    // 3. Batch snooze sends snoozed_until and updates snoozed cache
    vi.clearAllMocks();
    const snoozeUntil = Date.now() + 4 * 60 * 60 * 1000;
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-snooze-batch',
        changes: ['s1', 's2'].map((articleId) => ({
          articleId,
          changed: true,
          after: {
            read: false,
            saved: false,
            hidden: false,
            snoozedUntil: snoozeUntil,
            thumbsUp: false,
            thumbsDown: false,
          },
        })),
      }),
    );

    const snoozeResult = await executeBatchTriage({
      articleIds: ['s1', 's2'],
      action: 'snooze',
      snoozedUntil: snoozeUntil,
      scope: 'user-1',
      onUndo: vi.fn(),
    });
    expect(snoozeResult.mode).toBe('online');
    expect(
      JSON.parse(
        String((mocks.fetchWithCsrf.mock.calls[0]?.[1] as RequestInit).body),
      ),
    ).toMatchObject({
      articleIds: ['s1', 's2'],
      action: 'snooze',
      snoozed_until: snoozeUntil,
    });
    expect(mocks.updateCachedArticleSnoozedUntil).toHaveBeenCalledWith(
      'user-1',
      ['s1', 's2'],
      snoozeUntil,
    );
  });
});
