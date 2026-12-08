import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoHideAttributionFeature } from '#lib/utils/preference-format.ts';

const mocks = vi.hoisted(() => ({
  fetchWithCsrf: vi.fn(),
  addToast: vi.fn(),
  markSessionExpired: vi.fn(),
}));

vi.mock('#lib/client/csrf.ts', () => ({
  fetchWithCsrf: (...args: unknown[]) => mocks.fetchWithCsrf(...args),
}));

vi.mock('#lib/stores/toast.svelte.ts', () => ({
  addToast: (...args: unknown[]) => mocks.addToast(...args),
}));

vi.mock('#lib/client/auth.ts', () => ({
  markSessionExpired: (...args: unknown[]) => mocks.markSessionExpired(...args),
}));

import {
  archiveAutoHidePreference,
  OFFLINE_ARCHIVE_PREFERENCE_MESSAGE,
  OFFLINE_RESTORE_PREFERENCE_MESSAGE,
  restoreAutoHidePreference,
  updateAttributionFeaturesActiveState,
} from '#lib/client/auto-hide-attribution.ts';

const SAMPLE_FEATURE: AutoHideAttributionFeature = {
  id: 'pref-crypto',
  type: 'topic',
  label: 'topic:crypto',
  contribution: -1.5,
  active: true,
};

describe('auto-hide-attribution client helper', () => {
  const originalNavigator = globalThis.navigator;

  beforeEach(() => {
    mocks.fetchWithCsrf.mockReset();
    mocks.addToast.mockReset();
    mocks.markSessionExpired.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: originalNavigator,
    });
  });

  it('blocks archive and restore requests when navigator.onLine is false and shows offline toasts', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: false },
    });

    const onAnnounce = vi.fn();
    const archiveResult = await archiveAutoHidePreference({
      feature: SAMPLE_FEATURE,
      onAnnounce,
    });
    expect(archiveResult).toEqual({ status: 'offline' });
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      OFFLINE_ARCHIVE_PREFERENCE_MESSAGE,
      'info',
    );
    expect(onAnnounce).toHaveBeenCalledWith(OFFLINE_ARCHIVE_PREFERENCE_MESSAGE);

    mocks.addToast.mockClear();
    onAnnounce.mockClear();

    const restoreResult = await restoreAutoHidePreference({
      feature: { ...SAMPLE_FEATURE, active: false },
      onAnnounce,
    });
    expect(restoreResult).toEqual({ status: 'offline' });
    expect(mocks.fetchWithCsrf).not.toHaveBeenCalled();
    expect(mocks.addToast).toHaveBeenCalledWith(
      OFFLINE_RESTORE_PREFERENCE_MESSAGE,
      'info',
    );
    expect(onAnnounce).toHaveBeenCalledWith(OFFLINE_RESTORE_PREFERENCE_MESSAGE);
  });

  it('archives a preference online, updates state, announces result, and wires Undo to restore', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { onLine: true },
    });

    mocks.fetchWithCsrf
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, restoredCount: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const onArchived = vi.fn();
    const onRestored = vi.fn();
    const onAnnounce = vi.fn();

    const result = await archiveAutoHidePreference({
      feature: SAMPLE_FEATURE,
      onArchived,
      onRestored,
      onAnnounce,
    });

    expect(result).toEqual({
      status: 'archived',
      restoredCount: 2,
      message: "Archived 'Topic · Crypto' and restored 2 auto-hidden stories.",
    });
    expect(mocks.fetchWithCsrf).toHaveBeenCalledWith('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: 'delete_pref_pref-crypto',
        value: 'true',
      }),
    });
    expect(onArchived).toHaveBeenCalledWith({ restoredCount: 2 });
    expect(onAnnounce).toHaveBeenCalledWith(
      "Archived 'Topic · Crypto' and restored 2 auto-hidden stories.",
    );

    const toastCall = mocks.addToast.mock.calls[0];
    expect(toastCall?.[0]).toBe(
      "Archived 'Topic · Crypto' and restored 2 auto-hidden stories.",
    );
    expect(toastCall?.[1]).toBe('success');
    const undoAction = toastCall?.[3] as {
      label: string;
      run: () => Promise<void>;
    };
    expect(undoAction.label).toBe('Undo');

    await undoAction.run();
    expect(mocks.fetchWithCsrf).toHaveBeenLastCalledWith('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: 'restore_pref_pref-crypto',
        value: 'true',
      }),
    });
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenLastCalledWith(
      "Restored 'Topic · Crypto'.",
      'success',
    );
  });

  it('immutably updates matching attribution features active state', () => {
    const initial: AutoHideAttributionFeature[] = [
      SAMPLE_FEATURE,
      {
        id: 'pref-sponsored',
        type: 'phrase',
        label: 'phrase:sponsored',
        contribution: -1.1,
        active: true,
      },
    ];
    const archived = updateAttributionFeaturesActiveState(
      initial,
      SAMPLE_FEATURE,
      false,
    );
    expect(archived).not.toBe(initial);
    expect(archived?.[0]?.active).toBe(false);
    expect(archived?.[1]?.active).toBe(true);
    expect(initial[0]?.active).toBe(true);
  });
});
