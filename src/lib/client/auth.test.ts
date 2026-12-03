import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineReplayResult } from '#lib/offline/types.ts';

const mocks = vi.hoisted(() => ({
  goto: vi.fn(async () => undefined),
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  clearOfflinePrivateData: vi.fn(async () => undefined),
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

  it('gates signed-in shell off when sessionId is missing or pathname is /login', () => {
    expect(isSignedInShellActive('sess-1', '/')).toBe(true);
    expect(isSignedInShellActive('sess-1', '/saved')).toBe(true);
    expect(isSignedInShellActive('sess-1', '/login')).toBe(false);
    expect(isSignedInShellActive('sess-1', '/login/')).toBe(false);
    expect(isSignedInShellActive(undefined, '/')).toBe(false);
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
  });
});
