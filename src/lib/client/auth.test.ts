import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineReplayResult } from '#lib/offline/types.ts';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  clearOfflinePrivateData: vi.fn(async () => undefined),
  clearPrivateCacheStorage: vi.fn(async () => undefined),
  clearReaderWebStorage: vi.fn(() => undefined),
  getOfflineMutations: vi.fn(async () => []),
  replayOfflineMutations: vi.fn<() => Promise<OfflineReplayResult>>(
    async () => ({
      state: 'idle',
      synced: 0,
      retried: 0,
      blocked: 0,
      conflicts: 0,
      remaining: 0,
      nextAttemptAt: null,
      lastError: null,
    }),
  ),
}));

vi.mock('$app/navigation', () => ({ goto: mocks.goto }));
vi.mock('#lib/client/csrf.ts', () => ({ fetchWithCsrf: mocks.fetchWithCsrf }));
vi.mock('#lib/stores/toast.svelte.ts', () => ({ addToast: mocks.addToast }));
vi.mock('#lib/offline/index.ts', () => ({
  clearOfflinePrivateData: mocks.clearOfflinePrivateData,
  clearPrivateCacheStorage: mocks.clearPrivateCacheStorage,
  clearReaderWebStorage: mocks.clearReaderWebStorage,
  getOfflineMutations: mocks.getOfflineMutations,
  replayOfflineMutations: mocks.replayOfflineMutations,
}));

import {
  buildSignInHref,
  isSignedInShellActive,
  performLogout,
  sanitizeClientReturnTo,
} from './auth';
import { safeReturnTo } from '#lib/server/auth/redirect.ts';

describe('client auth, shell gating, returnTo, and logout helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { onLine: true });
  });

  it('gates signed-in shell off on /login, /onboarding, missing sessionId, or unconfigured sessions', () => {
    expect(isSignedInShellActive('sess-1', '/')).toBe(true);
    expect(isSignedInShellActive('sess-1', '/saved', true)).toBe(true);
    expect(isSignedInShellActive('sess-1', '/saved', undefined)).toBe(true);
    expect(isSignedInShellActive('sess-1', '/', false)).toBe(false);
    expect(isSignedInShellActive('sess-1', '/saved', false)).toBe(false);
    expect(isSignedInShellActive('sess-1', '/onboarding', false)).toBe(false);
    expect(isSignedInShellActive('sess-1', '/onboarding', true)).toBe(false);
    expect(isSignedInShellActive('sess-1', '/onboarding/step-2', true)).toBe(
      false,
    );
    expect(isSignedInShellActive('sess-1', '/login')).toBe(false);
    expect(isSignedInShellActive('sess-1', '/login/')).toBe(false);
    expect(isSignedInShellActive(undefined, '/', true)).toBe(false);
    expect(isSignedInShellActive(undefined, '/', true, true)).toBe(true);
    expect(isSignedInShellActive(undefined, '/saved', undefined, true)).toBe(
      true,
    );
    expect(isSignedInShellActive(undefined, '/', false, true)).toBe(false);
    expect(isSignedInShellActive(undefined, '/login', true, true)).toBe(false);
    expect(isSignedInShellActive(undefined, '/onboarding', true, true)).toBe(
      false,
    );
    expect(isSignedInShellActive(undefined, '/', true, false)).toBe(false);
  });

  it('preserves reading routes in buildSignInHref and matches server safeReturnTo sanitization', () => {
    expect(buildSignInHref('/saved', '?sort=newest')).toBe(
      '/login?returnTo=%2Fsaved%3Fsort%3Dnewest',
    );
    expect(buildSignInHref('/articles/a-1', '?from=%2Finbox')).toBe(
      '/login?returnTo=%2Farticles%2Fa-1%3Ffrom%3D%252Finbox',
    );
    expect(buildSignInHref('/login', '?returnTo=%2Fsaved')).toBe(
      '/login?returnTo=%2F',
    );

    const maliciousInputs = [
      'https://evil.example/phish',
      '//evil.example/phish',
      '/\\evil.example',
      '/login',
      '/login?returnTo=/saved',
      '/login/nested',
      '/api',
      '/api/logout',
      '/inbox\r\nSet-Cookie: bad=1',
    ];
    for (const candidate of maliciousInputs) {
      expect(sanitizeClientReturnTo(candidate)).toBe('/');
      expect(safeReturnTo(candidate)).toBe('/');
    }
  });

  it('blocks offline logout with an error toast and keeps private data intact', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const onAborted = vi.fn();

    const result = await performLogout({ scope: 'admin', onAborted });

    expect(result).toBe(false);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.clearOfflinePrivateData).not.toHaveBeenCalled();
    expect(onAborted).toHaveBeenCalledOnce();
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('offline'),
      'error',
    );
  });

  it('aborts cleanup when POST /api/logout fails so surviving cookies never bounce /login', async () => {
    const onBeforeLogoutRequest = vi.fn();
    const onAborted = vi.fn();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      new Response('Server error', { status: 500 }),
    );

    const result = await performLogout({
      scope: 'admin',
      onBeforeLogoutRequest,
      onAborted,
    });

    expect(result).toBe(false);
    expect(onBeforeLogoutRequest).toHaveBeenCalledOnce();
    expect(onAborted).toHaveBeenCalledOnce();
    expect(mocks.clearOfflinePrivateData).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      expect.stringContaining('Could not log out'),
      'error',
    );
  });

  it('flushes pending actions before online logout, confirms unsynced items, and purges private data on 200', async () => {
    const pendingItem = {
      id: 'm-1',
      state: 'pending',
    };
    mocks.getOfflineMutations
      .mockResolvedValueOnce([pendingItem as never])
      .mockResolvedValueOnce([pendingItem as never]);
    const confirmCancel = vi.fn(() => false);

    const cancelled = await performLogout({
      scope: 'admin',
      confirmUnsynced: confirmCancel,
    });

    expect(cancelled).toBe(false);
    expect(mocks.replayOfflineMutations).toHaveBeenCalledWith('admin');
    expect(confirmCancel).toHaveBeenCalledWith(1);
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.clearOfflinePrivateData).not.toHaveBeenCalled();

    mocks.getOfflineMutations
      .mockResolvedValueOnce([pendingItem as never])
      .mockResolvedValueOnce([]);
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true }, { status: 200 }),
    );

    const completed = await performLogout({ scope: 'admin' });

    expect(completed).toBe(true);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith('/api/logout', {
      method: 'POST',
    });
    expect(mocks.clearOfflinePrivateData).toHaveBeenCalledOnce();
    expect(mocks.goto).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('guards mid-flush 401 auth loss during performLogout so remaining blocked mutations are preserved unless confirmed', async () => {
    const m1 = { id: 'm-1', state: 'pending' };
    const m2Blocked = { id: 'm-2', state: 'blocked', blockedStatus: 401 };
    const m3Pending = { id: 'm-3', state: 'pending' };
    const onAborted = vi.fn();

    mocks.getOfflineMutations
      .mockResolvedValueOnce([m1 as never, m3Pending as never])
      .mockResolvedValueOnce([m2Blocked as never, m3Pending as never]);
    mocks.replayOfflineMutations.mockResolvedValueOnce({
      state: 'blocked',
      synced: 1,
      retried: 0,
      blocked: 1,
      conflicts: 0,
      remaining: 2,
      nextAttemptAt: null,
      lastError: 'Unauthorized',
    });

    const confirmAbort = vi.fn(() => false);
    const aborted = await performLogout({
      scope: 'admin',
      confirmUnsynced: confirmAbort,
      onAborted,
    });

    expect(aborted).toBe(false);
    expect(mocks.replayOfflineMutations).toHaveBeenCalledWith('admin');
    expect(confirmAbort).toHaveBeenCalledWith(2);
    expect(onAborted).toHaveBeenCalledOnce();
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.clearOfflinePrivateData).not.toHaveBeenCalled();

    mocks.getOfflineMutations
      .mockResolvedValueOnce([m2Blocked as never, m3Pending as never])
      .mockResolvedValueOnce([m2Blocked as never, m3Pending as never]);
    mocks.replayOfflineMutations.mockResolvedValueOnce({
      state: 'blocked',
      synced: 0,
      retried: 0,
      blocked: 1,
      conflicts: 0,
      remaining: 2,
      nextAttemptAt: null,
      lastError: 'Unauthorized',
    });
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true }, { status: 200 }),
    );
    const confirmProceed = vi.fn(() => true);

    const forceLoggedOut = await performLogout({
      scope: 'admin',
      confirmUnsynced: confirmProceed,
    });

    expect(forceLoggedOut).toBe(true);
    expect(confirmProceed).toHaveBeenCalledWith(2);
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith('/api/logout', {
      method: 'POST',
    });
    expect(mocks.clearOfflinePrivateData).toHaveBeenCalledOnce();
    expect(mocks.goto).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('keeps the unsynced-action warning active when reading the IndexedDB outbox fails before or after replay', async () => {
    const windowConfirm = vi.fn<(message?: string) => boolean>(() => false);
    const assign = vi.fn();
    vi.stubGlobal('window', {
      confirm: windowConfirm,
      location: { assign },
    });
    const onAborted = vi.fn();

    try {
      // 1. Initial IndexedDB outbox read fails -> default window.confirm warns and aborts on cancel
      mocks.getOfflineMutations.mockRejectedValueOnce(
        new Error('IDB UnknownError: unable to read outbox'),
      );

      const abortedInitialRead = await performLogout({
        scope: 'admin',
        onAborted,
      });

      expect(abortedInitialRead).toBe(false);
      expect(windowConfirm).toHaveBeenCalledOnce();
      expect(windowConfirm.mock.calls[0]?.[0]).toContain(
        'Unsynced offline actions may be lost',
      );
      expect(onAborted).toHaveBeenCalledOnce();
      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
      expect(mocks.clearOfflinePrivateData).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();

      // 2. Post-replay IndexedDB outbox read fails -> confirmUnsynced receives null and aborts on false
      const pendingItem = { id: 'm-1', state: 'pending' };
      mocks.getOfflineMutations
        .mockResolvedValueOnce([pendingItem as never])
        .mockRejectedValueOnce(
          new Error('IDB transaction aborted post-replay'),
        );
      const confirmCancelPostReplay = vi.fn(() => false);

      const abortedPostReplayRead = await performLogout({
        scope: 'admin',
        confirmUnsynced: confirmCancelPostReplay,
        onAborted,
      });

      expect(abortedPostReplayRead).toBe(false);
      expect(mocks.replayOfflineMutations).toHaveBeenCalledWith('admin');
      expect(confirmCancelPostReplay).toHaveBeenCalledWith(null);
      expect(onAborted).toHaveBeenCalledTimes(2);
      expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();

      // 3. Explicit user confirmation after failed outbox read proceeds to server logout and exits shell
      windowConfirm.mockReturnValueOnce(true);
      mocks.getOfflineMutations.mockRejectedValueOnce(
        new Error('IDB UnknownError: corrupted store'),
      );
      mocks.fetchWithCsrf.mockResolvedValueOnce(
        Response.json({ success: true }, { status: 200 }),
      );

      const confirmedLogout = await performLogout({ scope: 'admin' });

      expect(confirmedLogout).toBe(true);
      expect(windowConfirm).toHaveBeenCalledTimes(2);
      expect(mocks.fetchWithCsrf).toHaveBeenCalledWith('/api/logout', {
        method: 'POST',
      });
      expect(assign).toHaveBeenCalledWith('/login');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exits the authenticated shell safely and runs fallback cache/storage cleanup when post-logout cleanup fails', async () => {
    const postMessage = vi.fn();
    const assign = vi.fn(() => {
      throw new Error('navigation blocked');
    });
    vi.stubGlobal('navigator', {
      onLine: true,
      serviceWorker: { controller: { postMessage } },
    });
    vi.stubGlobal('window', {
      location: { assign },
    });
    const removeItem = vi.fn();
    vi.stubGlobal('localStorage', { removeItem });
    mocks.clearReaderWebStorage.mockImplementationOnce(() => {
      throw new Error('cleanup unavailable');
    });

    const onServerLoggedOut = vi.fn();
    const onAborted = vi.fn();
    mocks.fetchWithCsrf.mockResolvedValueOnce(
      Response.json({ success: true }, { status: 200 }),
    );
    mocks.clearOfflinePrivateData.mockRejectedValueOnce(
      new Error('IndexedDB clear transaction failed'),
    );

    try {
      const result = await performLogout({
        scope: 'admin',
        onServerLoggedOut,
        onAborted,
      });

      expect(result).toBe(true);
      expect(onServerLoggedOut).toHaveBeenCalledOnce();
      expect(onAborted).not.toHaveBeenCalled();
      expect(mocks.clearReaderWebStorage).toHaveBeenCalledOnce();
      expect(removeItem).toHaveBeenCalledWith('fmm:enclosure-queue:v1');
      expect(mocks.clearPrivateCacheStorage).toHaveBeenCalledOnce();
      expect(postMessage).toHaveBeenCalledWith({
        type: 'FEED_ME_MAYBE_CLEAR_PRIVATE_DATA',
      });
      expect(mocks.addToast).toHaveBeenCalledWith(
        expect.stringContaining('Signed out'),
        'warning',
      );
      expect(assign).toHaveBeenCalledWith('/login');
      expect(mocks.goto).toHaveBeenCalledWith('/login', { replace: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
