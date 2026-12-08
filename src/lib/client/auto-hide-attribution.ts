import { tick } from 'svelte';
import { markSessionExpired } from '#lib/client/auth.ts';
import { fetchWithCsrf } from '#lib/client/csrf.ts';
import { addToast } from '#lib/stores/toast.svelte.ts';
import {
  createFocusGuard,
  type FocusGuard,
  type FocusTargetResolver,
} from '#lib/utils/focus.ts';
import {
  formatPreferenceLabel,
  formatPreferenceType,
  type AutoHideAttributionFeature,
} from '#lib/utils/preference-format.ts';

export const OFFLINE_ARCHIVE_PREFERENCE_MESSAGE =
  "You're offline. Reconnect to archive this preference.";
export const OFFLINE_RESTORE_PREFERENCE_MESSAGE =
  "You're offline. Reconnect to restore this preference.";

export function isAttributionOffline(offline?: boolean): boolean {
  return (
    offline === true ||
    (typeof navigator !== 'undefined' && navigator.onLine === false)
  );
}

export function updateAttributionFeaturesActiveState(
  features: readonly AutoHideAttributionFeature[] | undefined,
  target: Pick<AutoHideAttributionFeature, 'id' | 'type' | 'label'>,
  active: boolean,
): AutoHideAttributionFeature[] | undefined {
  if (!features?.length) return features ? [...features] : features;
  let changed = false;
  const next = features.map((item) => {
    if (
      item.id === target.id ||
      (item.type === target.type && item.label === target.label)
    ) {
      if (item.active !== active) {
        changed = true;
        return { ...item, active };
      }
    }
    return item;
  });
  return changed ? next : (features as AutoHideAttributionFeature[]);
}

function findChipMemoryLink(
  container: HTMLElement | null | undefined,
  featureId: string,
): HTMLElement | null {
  if (!container || !container.isConnected) return null;
  const chips = container.querySelectorAll<HTMLElement>(
    '[data-attribution-chip]',
  );
  for (const chip of chips) {
    if (chip.getAttribute('data-pref-id') === featureId) {
      const link = chip.querySelector<HTMLElement>('a[href]');
      if (link) return link;
    }
  }
  return null;
}

function findNextAttributionControl(
  container: HTMLElement | null | undefined,
  featureId: string,
): HTMLElement | null {
  if (!container || !container.isConnected) return null;
  const chips = container.querySelectorAll<HTMLElement>(
    '[data-attribution-chip]',
  );
  for (const chip of chips) {
    if (chip.getAttribute('data-pref-id') === featureId) continue;
    const button = chip.querySelector<HTMLElement>('button');
    if (button) return button;
    const link = chip.querySelector<HTMLElement>('a[href]');
    if (link) return link;
  }
  const memoryLink = container.querySelector<HTMLElement>(
    'a[href^="/settings/memory"]',
  );
  if (memoryLink) return memoryLink;
  return container.querySelector<HTMLElement>('button, a[href]');
}

export function buildAttributionFocusTargets(options: {
  featureId: string;
  container?: HTMLElement | null;
  fallbackTargets?: ReadonlyArray<FocusTargetResolver>;
}): FocusTargetResolver[] {
  const { featureId, container = null, fallbackTargets = [] } = options;
  return [
    () => findChipMemoryLink(container, featureId),
    () => findNextAttributionControl(container, featureId),
    ...fallbackTargets,
  ];
}

export async function restoreAttributionFocus(
  focusGuard: FocusGuard,
  options: {
    featureId: string;
    container?: HTMLElement | null;
    fallbackTargets?: ReadonlyArray<FocusTargetResolver>;
  },
): Promise<boolean> {
  await tick();
  return focusGuard.restore(buildAttributionFocusTargets(options), {
    preventScroll: true,
  });
}

export type ArchivePreferenceResult =
  | { status: 'offline' }
  | { status: 'unauthorized' }
  | { status: 'error'; message: string }
  | { status: 'archived'; restoredCount: number; message: string };

export type RestorePreferenceResult =
  | { status: 'offline' }
  | { status: 'unauthorized' }
  | { status: 'error'; message: string }
  | { status: 'restored'; message: string };

export async function restoreAutoHidePreference(options: {
  feature: AutoHideAttributionFeature;
  offline?: boolean;
  getErrorMessage?: (response: Response, fallback: string) => Promise<string>;
  onUnauthorized?: () => void;
  onSuccess?: () => void | Promise<void>;
  onAnnounce?: (message: string) => void;
}): Promise<RestorePreferenceResult> {
  const {
    feature,
    offline,
    getErrorMessage,
    onUnauthorized,
    onSuccess,
    onAnnounce,
  } = options;
  if (isAttributionOffline(offline)) {
    onAnnounce?.(OFFLINE_RESTORE_PREFERENCE_MESSAGE);
    addToast(OFFLINE_RESTORE_PREFERENCE_MESSAGE, 'info');
    return { status: 'offline' };
  }

  const typeLabel = formatPreferenceType(feature.type, 'negative');
  const displayLabel = formatPreferenceLabel(feature.label, feature.type);

  try {
    const response = await fetchWithCsrf('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: `restore_pref_${feature.id}`,
        value: 'true',
      }),
    });
    if (response.status === 401) {
      markSessionExpired();
      onUnauthorized?.();
      return { status: 'unauthorized' };
    }
    if (!response.ok) {
      const message = getErrorMessage
        ? await getErrorMessage(response, 'Could not restore preference')
        : 'Could not restore preference';
      throw new Error(message);
    }
    await onSuccess?.();
    const message = `Restored '${typeLabel} · ${displayLabel}'.`;
    onAnnounce?.(message);
    addToast(message, 'success');
    return { status: 'restored', message };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Could not restore preference';
    addToast(message, 'error');
    return { status: 'error', message };
  }
}

export async function archiveAutoHidePreference(options: {
  feature: AutoHideAttributionFeature;
  trigger?: HTMLElement | null;
  container?: HTMLElement | null;
  fallbackTargets?: ReadonlyArray<FocusTargetResolver>;
  offline?: boolean;
  getErrorMessage?: (response: Response, fallback: string) => Promise<string>;
  onUnauthorized?: () => void;
  onArchived?: (info: { restoredCount: number }) => void | Promise<void>;
  onRestored?: () => void | Promise<void>;
  onAnnounce?: (message: string) => void;
}): Promise<ArchivePreferenceResult> {
  const {
    feature,
    trigger,
    container,
    fallbackTargets = [],
    offline,
    getErrorMessage,
    onUnauthorized,
    onArchived,
    onRestored,
    onAnnounce,
  } = options;

  if (isAttributionOffline(offline)) {
    onAnnounce?.(OFFLINE_ARCHIVE_PREFERENCE_MESSAGE);
    addToast(OFFLINE_ARCHIVE_PREFERENCE_MESSAGE, 'info');
    return { status: 'offline' };
  }

  const resolvedTrigger =
    trigger ??
    (typeof document !== 'undefined' &&
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null);
  const attributionContainer =
    container ??
    resolvedTrigger?.closest<HTMLElement>('[data-auto-hide-attribution]') ??
    null;
  const focusGuard = createFocusGuard(resolvedTrigger ?? undefined);

  const typeLabel = formatPreferenceType(feature.type, 'negative');
  const displayLabel = formatPreferenceLabel(feature.label, feature.type);

  try {
    const response = await fetchWithCsrf('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        key: `delete_pref_${feature.id}`,
        value: 'true',
      }),
    });
    if (response.status === 401) {
      markSessionExpired();
      onUnauthorized?.();
      return { status: 'unauthorized' };
    }
    if (!response.ok) {
      const message = getErrorMessage
        ? await getErrorMessage(response, 'Could not archive preference')
        : 'Could not archive preference';
      throw new Error(message);
    }
    const payload = (await response.json().catch(() => ({}))) as {
      restoredCount?: number;
    };
    const restoredCount =
      typeof payload.restoredCount === 'number' &&
      Number.isFinite(payload.restoredCount)
        ? Math.max(0, Math.floor(payload.restoredCount))
        : 0;

    await onArchived?.({ restoredCount });
    await restoreAttributionFocus(focusGuard, {
      featureId: feature.id,
      container: attributionContainer,
      fallbackTargets,
    });

    const toastLabel =
      restoredCount > 0
        ? `Archived '${typeLabel} · ${displayLabel}' and restored ${restoredCount} auto-hidden ${restoredCount === 1 ? 'story' : 'stories'}.`
        : `Archived '${typeLabel} · ${displayLabel}'.`;
    onAnnounce?.(toastLabel);
    addToast(toastLabel, 'success', 6000, {
      label: 'Undo',
      run: async () => {
        await restoreAutoHidePreference({
          feature,
          getErrorMessage,
          onUnauthorized,
          onSuccess: onRestored,
          onAnnounce,
        });
      },
    });
    return { status: 'archived', restoredCount, message: toastLabel };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Could not archive preference';
    addToast(message, 'error');
    return { status: 'error', message };
  }
}
