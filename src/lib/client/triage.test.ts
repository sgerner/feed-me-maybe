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

  it('computes card triage actions across standard, hidden, rejected, savedOnly, and boost contexts', () => {
    expect(
      getCardTriageActions({ hidden: 0, thumbs_down: 0, rejected: 0 }),
    ).toEqual({
      canHide: true,
      canRestore: false,
      canDislike: true,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    expect(
      getCardTriageActions({ hidden: 1, thumbs_down: 0, rejected: 0 }),
    ).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: true,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    expect(
      getCardTriageActions({ hidden: 1, thumbs_down: 1, rejected: 1 }),
    ).toEqual({
      canHide: false,
      canRestore: true,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    expect(
      getCardTriageActions(
        { hidden: 1, thumbs_down: 1, rejected: 1 },
        { savedOnly: true },
      ),
    ).toEqual({
      canHide: false,
      canRestore: false,
      canDislike: false,
      canBoost: false,
      canLike: true,
      canSave: true,
    });

    expect(
      getCardTriageActions(
        { hidden: 1, thumbs_down: 0, rejected: 0 },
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

  it('applies optimistic triage transitions including boosted, restore, and hide_on_open unread', () => {
    const base = {
      read: 1,
      saved: 0,
      hidden: 1,
      thumbs_up: 0,
      boosted: 0,
      thumbs_down: 0,
      rejected: 0,
      hideReason: 'hide_on_open' as const,
    };

    expect(applyTriageActionToArticle(base, 'unread')).toMatchObject({
      read: false,
      hidden: false,
      hideReason: null,
    });

    const manualHidden = { ...base, hideReason: 'manual_hide' as const };
    expect(applyTriageActionToArticle(manualHidden, 'unread')).toMatchObject({
      read: false,
      hidden: 1,
      hideReason: 'manual_hide',
    });

    const boosted = applyTriageActionToArticle(manualHidden, 'boost');
    expect(boosted).toMatchObject({
      thumbs_up: true,
      boosted: true,
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });

    // Repeat thumbs_up on non-rejected boosted item keeps boosted=true
    expect(applyTriageActionToArticle(boosted, 'thumbs_up')).toMatchObject({
      thumbs_up: true,
      boosted: true,
    });

    expect(applyTriageActionToArticle(boosted, 'unthumbs_up')).toMatchObject({
      thumbs_up: false,
      boosted: false,
    });

    const rejected = applyTriageActionToArticle(boosted, 'thumbs_down');
    expect(rejected).toMatchObject({
      thumbs_up: false,
      boosted: false,
      thumbs_down: true,
      rejected: true,
      hidden: true,
    });

    expect(applyTriageActionToArticle(rejected, 'restore')).toMatchObject({
      hidden: false,
      thumbs_down: false,
      rejected: false,
    });
  });

  it('parses search state filters and evaluates visibility rules accurately', () => {
    const hiddenFilter = parseSearchStateFilters('rust is:hidden,unread');
    expect(hiddenFilter).toEqual({ hidden: true, unread: true });
    expect(
      matchesSearchStateFilters(
        { read: 0, saved: 0, hidden: 1, thumbs_down: 0, rejected: 0 },
        hiddenFilter,
      ),
    ).toBe(true);
    expect(
      matchesSearchStateFilters(
        { read: 1, saved: 0, hidden: 1, thumbs_down: 0, rejected: 0 },
        hiddenFilter,
      ),
    ).toBe(false);

    const savedFilter = parseSearchStateFilters('is:"saved"');
    expect(
      matchesSearchStateFilters(
        { read: 1, saved: 1, hidden: 1, thumbs_down: 1, rejected: 1 },
        savedFilter,
      ),
    ).toBe(true);

    // Default search without is:hidden/is:rejected/is:saved excludes hidden articles
    expect(
      matchesSearchStateFilters(
        { read: 0, saved: 0, hidden: 1, thumbs_down: 0, rejected: 0 },
        parseSearchStateFilters('distributed systems'),
      ),
    ).toBe(false);
  });

  it('keeps reader open-hidden state distinct from manual/model hides and rolls back on unread', () => {
    expect(
      deriveInitialReaderHideReason({
        hidden: 1,
        explicitly_hidden: 0,
        thumbs_down: 0,
        rejected: 0,
        hide_reason: 'hide_on_open',
      }),
    ).toBe('hide_on_open');

    const openHiddenState = {
      liked: false,
      disliked: false,
      saved: false,
      hidden: true,
      explicitlyHidden: false,
      hideReason: 'hide_on_open' as const,
      read: true,
    };
    expect(isOpenHiddenReaderState(openHiddenState)).toBe(true);
    expect(canRestoreReaderArticle(openHiddenState)).toBe(false);

    // Liking an open-hidden article sends regular thumbs_up rather than boost
    expect(resolveReaderInteraction(openHiddenState, 'thumbs_up').action).toBe(
      'thumbs_up',
    );

    // Clicking Hide on an open-hidden article converts it to explicit manual_hide
    const explicitHide = resolveReaderInteraction(openHiddenState, 'hide');
    expect(explicitHide.action).toBe('hide');
    expect(explicitHide.optimistic).toMatchObject({
      hidden: true,
      explicitlyHidden: true,
      hideReason: 'manual_hide',
    });

    // Toggling unread on an open-hidden article clears hidden and hideReason
    const unreadToggle = resolveReaderToggleRead(openHiddenState);
    expect(unreadToggle).toEqual({
      action: 'unread',
      optimistic: {
        ...openHiddenState,
        read: false,
        hidden: false,
        hideReason: null,
      },
    });
  });

  it('executes restore online with cache snapshot and queues restore offline', async () => {
    const snapshot = {
      id: 'r-1',
      feed_id: 'f-1',
      url: 'https://example.com/r-1',
      title: 'Restored Story',
      read: 0,
      saved: 0,
      hidden: 0,
      thumbs_up: 0,
      thumbs_down: 0,
    };
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({
        operationId: 'op-restore-1',
        changes: [{ changed: true, after: { hidden: false } }],
      }),
    );

    const online = await executeArticleTriage({
      articleId: 'r-1',
      action: 'restore',
      scope: 'user-1',
      cacheSnapshot: snapshot as never,
    });
    expect(online.mode).toBe('online');
    expect(mocks.cacheArticles).toHaveBeenCalledWith('user-1', [snapshot]);

    vi.stubGlobal('navigator', { onLine: false });
    const offline = await executeArticleTriage({
      articleId: 'r-1',
      action: 'restore',
      scope: 'user-1',
    });
    expect(offline).toEqual({ mode: 'offline' });
    expect(mocks.enqueueOfflineMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'r-1',
      type: 'restore',
    });
  });
});
