import { describe, expect, it, vi } from 'vitest';
import {
  resolveOpenCardTransition,
  safeExternalArticleUrl,
  shouldRecordArticleOpen,
  streamAllowsHiddenArticles,
  submitArticleOpenIntent,
} from './open-article';

describe('resolveOpenCardTransition', () => {
  const baseArticle = {
    id: 'article-1',
    url: 'https://example.com/post',
    read: false,
    saved: false,
    hidden: false,
    thumbs_down: false,
  };

  it('keeps tab cards visible and marks read on / when hideOnOpen is false', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: false,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...baseArticle,
        read: true,
      },
    });
  });

  it('removes unsaved cards and marks hidden on / when hideOnOpen is true', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: true,
      willAutoHide: true,
      nextArticle: {
        ...baseArticle,
        read: true,
        hidden: true,
      },
    });
  });

  it('protects saved items from auto-hiding and removal when hideOnOpen is true', () => {
    const savedArticle = { ...baseArticle, saved: true };
    const result = resolveOpenCardTransition({
      article: savedArticle,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...savedArticle,
        read: true,
      },
    });
  });

  it('keeps auto-hidden cards in boost review (/feeds/[id]?showHidden=1) so Keep & boost stays available', () => {
    const autoHidden = { ...baseArticle, hidden: true };
    const result = resolveOpenCardTransition({
      article: autoHidden,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'boost',
      unreadOnly: false,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...autoHidden,
        read: true,
      },
    });
  });

  it('keeps cards mounted when streamAllowsHiddenArticles is active (e.g. /search?q=is:hidden)', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: true,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: false,
      allowHidden: true,
    });

    expect(result).toEqual({
      shouldRemove: false,
      willAutoHide: false,
      nextArticle: {
        ...baseArticle,
        read: true,
      },
    });
  });

  it('removes opened cards from unread-only streams without auto-hiding when hideOnOpen is false', () => {
    const result = resolveOpenCardTransition({
      article: baseArticle,
      hideOnOpen: false,
      savedOnly: false,
      feedbackMode: 'standard',
      unreadOnly: true,
    });

    expect(result).toEqual({
      shouldRemove: true,
      willAutoHide: false,
      nextArticle: {
        ...baseArticle,
        read: true,
      },
    });
  });
});

describe('streamAllowsHiddenArticles and shouldRecordArticleOpen', () => {
  it('detects hidden-tolerant streams across boost review, saved, /feeds?showHidden=1, and /search is:hidden/is:rejected', () => {
    expect(
      streamAllowsHiddenArticles({
        pathname: '/feeds/feed-1',
        searchParams: new URLSearchParams('showHidden=1'),
      }),
    ).toBe(true);
    expect(
      streamAllowsHiddenArticles({
        pathname: '/search',
        searchParams: new URLSearchParams('q=kernel+is%3Ahidden'),
      }),
    ).toBe(true);
    expect(
      streamAllowsHiddenArticles({
        pathname: '/search',
        searchParams: new URLSearchParams('q=kernel+is%3Arejected'),
      }),
    ).toBe(true);
    expect(
      streamAllowsHiddenArticles({
        pathname: '/search',
        searchParams: new URLSearchParams('q=kernel+"is%3Ahidden"'),
      }),
    ).toBe(false);
    expect(streamAllowsHiddenArticles({ pathname: '/' })).toBe(false);
  });

  it('skips open recording for rejected or disliked articles', () => {
    expect(
      shouldRecordArticleOpen({ rejected: false, thumbs_down: false }),
    ).toBe(true);
    expect(
      shouldRecordArticleOpen({ rejected: true, thumbs_down: false }),
    ).toBe(false);
    expect(
      shouldRecordArticleOpen({ rejected: false, thumbs_down: true }),
    ).toBe(false);
  });
});

describe('submitArticleOpenIntent', () => {
  const sampleArticle = {
    id: 'article-ext-1',
    url: 'https://example.com/ext-1',
    title: 'External 1',
    read: false,
    saved: false,
    hidden: false,
  };

  it('dispatches idempotent open online and updates cached article as open (never read)', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ success: true }));
    const applyCachedMutation = vi.fn(async () => undefined);
    const enqueueMutation = vi.fn();
    const onSynced = vi.fn();

    const result = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      hideOnOpen: true,
      idempotencyKey: 'article-ext-1:fixed-key',
      isOnline: true,
      fetchImpl,
      applyCachedMutation: applyCachedMutation as never,
      enqueueMutation: enqueueMutation as never,
      onSynced,
    });

    expect(result).toEqual({
      mode: 'online',
      idempotencyKey: 'article-ext-1:fixed-key',
    });
    expect(fetchImpl).toHaveBeenCalledWith('/api/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'article-ext-1:fixed-key',
      },
      body: JSON.stringify({
        articleId: 'article-ext-1',
        type: 'open',
        idempotencyKey: 'article-ext-1:fixed-key',
        hideOnOpen: true,
      }),
      keepalive: true,
    });
    expect(applyCachedMutation).toHaveBeenCalledWith(
      'user-1',
      'article-ext-1',
      'open',
      {
        hideOnOpen: true,
        fallbackArticle: sampleArticle,
      },
    );
    expect(enqueueMutation).not.toHaveBeenCalled();
    expect(onSynced).toHaveBeenCalledOnce();
  });

  it('queues idempotent open (never implicit read) with preserved idempotencyKey, queuedAt, and hideOnOpen when offline or when online fetch fails', async () => {
    const enqueueMutation = vi.fn(async () => ({}));
    const applyCachedMutation = vi.fn(async () => undefined);

    const offlineResult = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      hideOnOpen: true,
      idempotencyKey: 'article-ext-1:offline-key',
      queuedAt: 10_500,
      isOnline: false,
      applyCachedMutation: applyCachedMutation as never,
      enqueueMutation: enqueueMutation as never,
    });

    expect(offlineResult).toEqual({
      mode: 'queued',
      idempotencyKey: 'article-ext-1:offline-key',
    });
    expect(enqueueMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'article-ext-1',
      type: 'open',
      idempotencyKey: 'article-ext-1:offline-key',
      queuedAt: 10_500,
      hideOnOpen: true,
      articleSnapshot: sampleArticle,
    });

    enqueueMutation.mockClear();
    let seenOnlineIdempotencyHeader: string | null = null;
    let seenOnlineBody: Record<string, unknown> | null = null;
    const failedOnlineResult = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      hideOnOpen: false,
      queuedAt: 20_750,
      isOnline: true,
      fetchImpl: async (_input, init) => {
        seenOnlineIdempotencyHeader = new Headers(init?.headers).get(
          'Idempotency-Key',
        );
        seenOnlineBody = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        return new Response('Server error', { status: 502 });
      },
      applyCachedMutation: applyCachedMutation as never,
      enqueueMutation: enqueueMutation as never,
    });

    expect(failedOnlineResult.mode).toBe('queued');
    expect(applyCachedMutation).not.toHaveBeenCalled();
    expect(seenOnlineIdempotencyHeader).toBe(failedOnlineResult.idempotencyKey);
    expect(seenOnlineBody).toEqual({
      articleId: 'article-ext-1',
      type: 'open',
      idempotencyKey: failedOnlineResult.idempotencyKey,
      hideOnOpen: false,
    });
    expect(enqueueMutation).toHaveBeenCalledWith('user-1', {
      articleId: 'article-ext-1',
      type: 'open',
      idempotencyKey: failedOnlineResult.idempotencyKey,
      queuedAt: 20_750,
      hideOnOpen: false,
      articleSnapshot: sampleArticle,
    });
  });

  it('queues blockedStatus 401 with lastError Unauthorized, emits sign-in toast, skips Background Sync, discards 404 without queuing, queues 502 as pending, and rejects permanent 4xx', async () => {
    const enqueueMutation = vi.fn(async () => ({}));
    const applyCachedMutation = vi.fn(async () => undefined);
    const syncRegister = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', {
      onLine: true,
      serviceWorker: {
        ready: Promise.resolve({
          sync: { register: syncRegister },
        }),
      },
    });

    try {
      const expiredResult = await submitArticleOpenIntent({
        scope: 'user-1',
        article: sampleArticle,
        hideOnOpen: true,
        idempotencyKey: 'article-ext-1:auth-401',
        queuedAt: 30_000,
        isOnline: true,
        fetchImpl: async () =>
          Response.json({ error: 'Unauthorized' }, { status: 401 }),
        applyCachedMutation: applyCachedMutation as never,
        enqueueMutation: enqueueMutation as never,
      });

      expect(expiredResult).toEqual({
        mode: 'queued',
        idempotencyKey: 'article-ext-1:auth-401',
      });
      expect(applyCachedMutation).not.toHaveBeenCalled();
      expect(enqueueMutation).toHaveBeenCalledWith('user-1', {
        articleId: 'article-ext-1',
        type: 'open',
        idempotencyKey: 'article-ext-1:auth-401',
        queuedAt: 30_000,
        hideOnOpen: true,
        articleSnapshot: sampleArticle,
        blockedStatus: 401,
        lastError: 'Unauthorized',
      });
      expect(syncRegister).not.toHaveBeenCalled();

      const { getToasts, removeToast } =
        await import('#lib/stores/toast.svelte.ts');
      expect(getToasts()).toContainEqual(
        expect.objectContaining({
          message: 'Session expired — action saved. Sign in to sync.',
          type: 'warning',
        }),
      );
      for (const toast of [...getToasts()]) removeToast(toast.id);

      // HTTP 404 skips enqueueMutation, returns mode: 'not_found', and does not call applyCachedMutation
      enqueueMutation.mockClear();
      const notFoundResult = await submitArticleOpenIntent({
        scope: 'user-1',
        article: sampleArticle,
        hideOnOpen: true,
        idempotencyKey: 'article-ext-1:not-found-404',
        queuedAt: 31_000,
        isOnline: true,
        fetchImpl: async () =>
          Response.json({ error: 'Article not found' }, { status: 404 }),
        applyCachedMutation: applyCachedMutation as never,
        enqueueMutation: enqueueMutation as never,
      });
      expect(notFoundResult).toEqual({
        mode: 'not_found',
        idempotencyKey: 'article-ext-1:not-found-404',
      });
      expect(enqueueMutation).not.toHaveBeenCalled();
      expect(applyCachedMutation).not.toHaveBeenCalled();
      expect(syncRegister).not.toHaveBeenCalled();

      // Permanent 4xx (400, 403) rejects without queuing
      await expect(
        submitArticleOpenIntent({
          scope: 'user-1',
          article: sampleArticle,
          hideOnOpen: true,
          idempotencyKey: 'article-ext-1:bad-request-400',
          queuedAt: 32_000,
          isOnline: true,
          fetchImpl: async () =>
            Response.json({ error: 'Invalid request' }, { status: 400 }),
          applyCachedMutation: applyCachedMutation as never,
          enqueueMutation: enqueueMutation as never,
        }),
      ).rejects.toThrow('Invalid request');
      expect(enqueueMutation).not.toHaveBeenCalled();
      expect(syncRegister).not.toHaveBeenCalled();

      // Transient HTTP 408, 425, 429, and 502 queue pending opens without blockedStatus
      for (const status of [408, 425, 429, 502] as const) {
        enqueueMutation.mockClear();
        const transientResult = await submitArticleOpenIntent({
          scope: 'user-1',
          article: sampleArticle,
          hideOnOpen: true,
          idempotencyKey: `article-ext-1:transient-${status}`,
          queuedAt: 33_000 + status,
          isOnline: true,
          fetchImpl: async () => new Response('Transient error', { status }),
          applyCachedMutation: applyCachedMutation as never,
          enqueueMutation: enqueueMutation as never,
        });
        expect(transientResult).toEqual({
          mode: 'queued',
          idempotencyKey: `article-ext-1:transient-${status}`,
        });
        expect(enqueueMutation).toHaveBeenCalledWith('user-1', {
          articleId: 'article-ext-1',
          type: 'open',
          idempotencyKey: `article-ext-1:transient-${status}`,
          queuedAt: 33_000 + status,
          hideOnOpen: true,
          articleSnapshot: sampleArticle,
        });
      }

      // When server keeps hidden=false on an already-read story, cache reconciliation honors hidden: false
      const alreadyRead = { ...sampleArticle, read: true, hidden: false };
      expect(
        resolveOpenCardTransition({
          article: alreadyRead,
          hideOnOpen: true,
          savedOnly: false,
          feedbackMode: 'standard',
          unreadOnly: false,
        }),
      ).toEqual({
        shouldRemove: false,
        willAutoHide: false,
        nextArticle: alreadyRead,
      });

      await submitArticleOpenIntent({
        scope: 'user-1',
        article: alreadyRead,
        hideOnOpen: true,
        idempotencyKey: 'article-ext-1:already-read',
        isOnline: true,
        fetchImpl: async () =>
          Response.json({ success: true, read: true, hidden: false }),
        applyCachedMutation: applyCachedMutation as never,
        enqueueMutation: enqueueMutation as never,
      });
      expect(applyCachedMutation).toHaveBeenCalledWith(
        'user-1',
        'article-ext-1',
        'open',
        {
          hideOnOpen: false,
          fallbackArticle: alreadyRead,
        },
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('clears superseded outbox entries and dispatches feed-me-maybe:outbox-changed on HTTP 200 success', async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal('window', { dispatchEvent });
    try {
      const clearSupersededMutations = vi.fn(async () => ['mut-unread-1']);
      const applyCachedMutation = vi.fn(async () => undefined);
      const onSynced = vi.fn();

      const result = await submitArticleOpenIntent({
        scope: 'user-1',
        article: sampleArticle,
        hideOnOpen: true,
        idempotencyKey: 'article-ext-1:clear-200',
        isOnline: true,
        fetchImpl: async () =>
          Response.json({ success: true, read: true, hidden: true }),
        applyCachedMutation: applyCachedMutation as never,
        clearSupersededMutations: clearSupersededMutations as never,
        onSynced,
      });

      expect(result).toEqual({
        mode: 'online',
        idempotencyKey: 'article-ext-1:clear-200',
      });
      expect(clearSupersededMutations).toHaveBeenCalledWith(
        'user-1',
        'article-ext-1',
        'open',
      );
      expect(dispatchEvent).toHaveBeenCalledTimes(1);
      expect(dispatchEvent.mock.calls[0]?.[0]).toBeInstanceOf(CustomEvent);
      expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).type).toBe(
        'feed-me-maybe:outbox-changed',
      );
      expect((dispatchEvent.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({
        scope: 'user-1',
      });
      expect(onSynced).toHaveBeenCalledOnce();

      // When no outbox entries were removed, do not emit a redundant outbox-changed event
      dispatchEvent.mockClear();
      clearSupersededMutations.mockResolvedValueOnce([]);
      await submitArticleOpenIntent({
        scope: 'user-1',
        article: sampleArticle,
        hideOnOpen: true,
        idempotencyKey: 'article-ext-1:clear-200-empty',
        isOnline: true,
        fetchImpl: async () =>
          Response.json({ success: true, read: true, hidden: true }),
        applyCachedMutation: applyCachedMutation as never,
        clearSupersededMutations: clearSupersededMutations as never,
      });
      expect(dispatchEvent).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('propagates enqueueMutation storage failures on network, HTTP 401, and transient HTTP fallbacks without emitting saved toast or outbox-changed', async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal('window', { dispatchEvent });
    const quotaError = new DOMException('Quota exceeded', 'QuotaExceededError');
    const enqueueMutation = vi.fn(async () => {
      throw quotaError;
    });
    const notifyToast = vi.fn();
    const { clearSessionExpired, isSessionExpired } =
      await import('#lib/client/session-auth.ts');

    try {
      // 1. Network error fallback propagates QuotaExceededError
      clearSessionExpired();
      await expect(
        submitArticleOpenIntent({
          scope: 'user-1',
          article: sampleArticle,
          hideOnOpen: true,
          idempotencyKey: 'article-ext-1:net-quota',
          isOnline: true,
          fetchImpl: async () => {
            throw new TypeError('Failed to fetch');
          },
          enqueueMutation: enqueueMutation as never,
          notifyToast: notifyToast as never,
        }),
      ).rejects.toBe(quotaError);
      expect(notifyToast).not.toHaveBeenCalled();
      expect(dispatchEvent).not.toHaveBeenCalled();

      // 2. HTTP 401 fallback marks session expired, propagates QuotaExceededError,
      //    and does not emit outbox-changed or the saved warning toast
      clearSessionExpired();
      await expect(
        submitArticleOpenIntent({
          scope: 'user-1',
          article: sampleArticle,
          hideOnOpen: true,
          idempotencyKey: 'article-ext-1:401-quota',
          isOnline: true,
          fetchImpl: async () =>
            Response.json({ error: 'Unauthorized' }, { status: 401 }),
          enqueueMutation: enqueueMutation as never,
          notifyToast: notifyToast as never,
        }),
      ).rejects.toBe(quotaError);
      expect(isSessionExpired()).toBe(true);
      expect(notifyToast).not.toHaveBeenCalled();
      expect(dispatchEvent).not.toHaveBeenCalled();

      // 3. Transient HTTP status (e.g. 502) fallback propagates QuotaExceededError
      clearSessionExpired();
      await expect(
        submitArticleOpenIntent({
          scope: 'user-1',
          article: sampleArticle,
          hideOnOpen: true,
          idempotencyKey: 'article-ext-1:502-quota',
          isOnline: true,
          fetchImpl: async () => new Response('Bad gateway', { status: 502 }),
          enqueueMutation: enqueueMutation as never,
          notifyToast: notifyToast as never,
        }),
      ).rejects.toBe(quotaError);
      expect(notifyToast).not.toHaveBeenCalled();
      expect(dispatchEvent).not.toHaveBeenCalled();

      // 4. HTTP 200 success path still resolves online even if applyCachedMutation rejects
      const applyCachedMutation = vi.fn(async () => {
        throw quotaError;
      });
      const onSynced = vi.fn();
      const onlineResult = await submitArticleOpenIntent({
        scope: 'user-1',
        article: sampleArticle,
        hideOnOpen: true,
        idempotencyKey: 'article-ext-1:200-cache-quota',
        isOnline: true,
        fetchImpl: async () =>
          Response.json({ success: true, read: true, hidden: true }),
        applyCachedMutation: applyCachedMutation as never,
        clearSupersededMutations: (async () => []) as never,
        onSynced,
      });
      expect(onlineResult).toEqual({
        mode: 'online',
        idempotencyKey: 'article-ext-1:200-cache-quota',
      });
      expect(onSynced).toHaveBeenCalledOnce();
    } finally {
      clearSessionExpired();
      vi.unstubAllGlobals();
    }
  });

  it('propagates articleIds online across POST /api/interactions, outbox cleanup, and per-ID cache updates', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ success: true, read: true, hidden: true }),
    );
    const applyCachedMutation = vi.fn(async () => undefined);
    const clearSupersededMutations = vi.fn(async () => []);
    const onSynced = vi.fn();

    const result = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      articleIds: ['article-ext-1', 'sib-1', 'sib-2', 'sib-1'],
      hideOnOpen: true,
      idempotencyKey: 'article-ext-1:cluster-online',
      isOnline: true,
      fetchImpl,
      applyCachedMutation: applyCachedMutation as never,
      clearSupersededMutations: clearSupersededMutations as never,
      onSynced,
    });

    expect(result).toEqual({
      mode: 'online',
      idempotencyKey: 'article-ext-1:cluster-online',
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/interactions',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          articleId: 'article-ext-1',
          articleIds: ['article-ext-1', 'sib-1', 'sib-2'],
          feedbackArticleIds: ['article-ext-1'],
          type: 'open',
          idempotencyKey: 'article-ext-1:cluster-online',
          hideOnOpen: true,
        }),
      }),
    );
    expect(clearSupersededMutations).toHaveBeenCalledTimes(3);
    expect(clearSupersededMutations).toHaveBeenNthCalledWith(
      1,
      'user-1',
      'article-ext-1',
      'open',
    );
    expect(clearSupersededMutations).toHaveBeenNthCalledWith(
      2,
      'user-1',
      'sib-1',
      'open',
    );
    expect(clearSupersededMutations).toHaveBeenNthCalledWith(
      3,
      'user-1',
      'sib-2',
      'open',
    );
    expect(applyCachedMutation).toHaveBeenCalledTimes(3);
    expect(applyCachedMutation).toHaveBeenNthCalledWith(
      1,
      'user-1',
      'article-ext-1',
      'open',
      { hideOnOpen: true, fallbackArticle: sampleArticle },
    );
    expect(applyCachedMutation).toHaveBeenNthCalledWith(
      2,
      'user-1',
      'sib-1',
      'open',
      { hideOnOpen: true },
    );
    expect(applyCachedMutation).toHaveBeenNthCalledWith(
      3,
      'user-1',
      'sib-2',
      'open',
      { hideOnOpen: true },
    );
    expect(onSynced).toHaveBeenCalledOnce();
  });

  it('enqueues per-ID open mutations with suffixed idempotency keys when offline or retrying clustered opens', async () => {
    const enqueueMutation = vi.fn(async () => ({}));
    const notifyToast = vi.fn();

    const offlineResult = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      articleIds: ['article-ext-1', 'sib-1', 'sib-2'],
      hideOnOpen: true,
      idempotencyKey: 'cluster-key-1',
      queuedAt: 12_345,
      isOnline: false,
      enqueueMutation: enqueueMutation as never,
    });

    expect(offlineResult).toEqual({
      mode: 'queued',
      idempotencyKey: 'cluster-key-1',
    });
    expect(enqueueMutation).toHaveBeenCalledTimes(3);
    expect(enqueueMutation).toHaveBeenNthCalledWith(1, 'user-1', {
      articleId: 'article-ext-1',
      type: 'open',
      idempotencyKey: 'cluster-key-1',
      queuedAt: 12_345,
      hideOnOpen: true,
      articleSnapshot: sampleArticle,
    });
    expect(enqueueMutation).toHaveBeenNthCalledWith(2, 'user-1', {
      articleId: 'sib-1',
      type: 'open',
      idempotencyKey: 'cluster-key-1:sib-1',
      queuedAt: 12_345,
      hideOnOpen: true,
      feedbackArticleIds: [],
    });
    expect(enqueueMutation).toHaveBeenNthCalledWith(3, 'user-1', {
      articleId: 'sib-2',
      type: 'open',
      idempotencyKey: 'cluster-key-1:sib-2',
      queuedAt: 12_345,
      hideOnOpen: true,
      feedbackArticleIds: [],
    });

    enqueueMutation.mockClear();
    const transientResult = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      articleIds: ['article-ext-1', 'sib-1'],
      hideOnOpen: false,
      idempotencyKey: 'cluster-key-503',
      queuedAt: 22_000,
      isOnline: true,
      fetchImpl: async () => new Response('Unavailable', { status: 503 }),
      enqueueMutation: enqueueMutation as never,
      notifyToast: notifyToast as never,
    });
    expect(transientResult).toEqual({
      mode: 'queued',
      idempotencyKey: 'cluster-key-503',
    });
    expect(enqueueMutation).toHaveBeenCalledTimes(2);
    expect(enqueueMutation).toHaveBeenNthCalledWith(1, 'user-1', {
      articleId: 'article-ext-1',
      type: 'open',
      idempotencyKey: 'cluster-key-503',
      queuedAt: 22_000,
      hideOnOpen: false,
      articleSnapshot: sampleArticle,
    });
    expect(enqueueMutation).toHaveBeenNthCalledWith(2, 'user-1', {
      articleId: 'sib-1',
      type: 'open',
      idempotencyKey: 'cluster-key-503:sib-1',
      queuedAt: 22_000,
      hideOnOpen: false,
      feedbackArticleIds: [],
    });

    enqueueMutation.mockClear();
    const networkFallbackResult = await submitArticleOpenIntent({
      scope: 'user-1',
      article: sampleArticle,
      articleIds: ['article-ext-1', 'sib-1'],
      hideOnOpen: false,
      idempotencyKey: 'cluster-key-net',
      queuedAt: 33_000,
      isOnline: true,
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
      enqueueMutation: enqueueMutation as never,
    });
    expect(networkFallbackResult).toEqual({
      mode: 'queued',
      idempotencyKey: 'cluster-key-net',
    });
    expect(enqueueMutation).toHaveBeenCalledTimes(2);
    expect(enqueueMutation).toHaveBeenNthCalledWith(1, 'user-1', {
      articleId: 'article-ext-1',
      type: 'open',
      idempotencyKey: 'cluster-key-net',
      queuedAt: 33_000,
      hideOnOpen: false,
      articleSnapshot: sampleArticle,
    });
    expect(enqueueMutation).toHaveBeenNthCalledWith(2, 'user-1', {
      articleId: 'sib-1',
      type: 'open',
      idempotencyKey: 'cluster-key-net:sib-1',
      queuedAt: 33_000,
      hideOnOpen: false,
      feedbackArticleIds: [],
    });
  });
});

describe('safeExternalArticleUrl', () => {
  it('accepts valid http and https publisher URLs', () => {
    expect(safeExternalArticleUrl('https://example.com/article?id=1')).toBe(
      'https://example.com/article?id=1',
    );
    expect(safeExternalArticleUrl('  http://example.org/news  ')).toBe(
      'http://example.org/news',
    );
  });

  it('rejects non-http schemes, relative paths, and embedded credentials', () => {
    expect(safeExternalArticleUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalArticleUrl('data:text/html,<h1>hi</h1>')).toBeNull();
    expect(safeExternalArticleUrl('file:///etc/passwd')).toBeNull();
    expect(
      safeExternalArticleUrl('https://user:secret@example.com/private'),
    ).toBeNull();
    expect(safeExternalArticleUrl('/relative/path')).toBeNull();
    expect(safeExternalArticleUrl('')).toBeNull();
    expect(safeExternalArticleUrl(null)).toBeNull();
  });
});
