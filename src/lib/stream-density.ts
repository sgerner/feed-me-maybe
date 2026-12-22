export const STREAM_DENSITY_STORAGE_KEY = 'feed-me-maybe:stream-density';
export const STREAM_DENSITY_CHANGED_EVENT =
  'feed-me-maybe:stream-density-changed';

export type StreamDensity = 'cards' | 'compact';

export const DEFAULT_STREAM_DENSITY: StreamDensity = 'cards';

export const STREAM_DENSITY_OPTIONS: ReadonlyArray<{
  value: StreamDensity;
  label: string;
}> = [
  { value: 'cards', label: 'Cards' },
  { value: 'compact', label: 'Compact' },
];

export function parseStreamDensity(value: unknown): StreamDensity {
  if (value === 'cards' || value === 'compact') {
    return value;
  }
  return DEFAULT_STREAM_DENSITY;
}

type StreamDensityStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

function getBrowserStorage(
  storage?: StreamDensityStorage | null,
): StreamDensityStorage | null {
  if (storage !== undefined) return storage;
  try {
    const candidate = (globalThis as { localStorage?: StreamDensityStorage })
      .localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

function dispatchStreamDensityChanged(density: StreamDensity): void {
  const target = (
    globalThis as {
      window?: { dispatchEvent?: (event: Event) => boolean };
    }
  ).window;
  if (
    !target ||
    typeof target.dispatchEvent !== 'function' ||
    typeof CustomEvent === 'undefined'
  ) {
    return;
  }
  try {
    target.dispatchEvent(
      new CustomEvent(STREAM_DENSITY_CHANGED_EVENT, {
        detail: { density },
      }),
    );
  } catch {
    // Ignore restricted event environments.
  }
}

export function isStreamDensityStorageEvent(event?: Event | null): boolean {
  if (!event) return true;
  if (event.type === STREAM_DENSITY_CHANGED_EVENT) return true;
  if (event.type !== 'storage') return false;
  const key = (event as StorageEvent).key;
  return key === null || key === STREAM_DENSITY_STORAGE_KEY;
}

export function resolveStreamDensityFromEvent(
  event?: Event | null,
  storage?: StreamDensityStorage | null,
): StreamDensity {
  if (event && event.type === STREAM_DENSITY_CHANGED_EVENT) {
    const detail = (event as CustomEvent<{ density?: unknown }>).detail;
    if (
      detail &&
      (detail.density === 'cards' || detail.density === 'compact')
    ) {
      return detail.density;
    }
  }
  return readStreamDensity(storage);
}

export function readStreamDensity(
  storage?: StreamDensityStorage | null,
): StreamDensity {
  const resolvedStorage = getBrowserStorage(storage);
  if (!resolvedStorage) {
    return DEFAULT_STREAM_DENSITY;
  }
  try {
    const raw = resolvedStorage.getItem(STREAM_DENSITY_STORAGE_KEY);
    if (raw === null) {
      return DEFAULT_STREAM_DENSITY;
    }
    return parseStreamDensity(raw.trim());
  } catch {
    return DEFAULT_STREAM_DENSITY;
  }
}

export function writeStreamDensity(
  density: unknown,
  storage?: StreamDensityStorage | null,
): StreamDensity {
  const normalized = parseStreamDensity(density);
  const resolvedStorage = getBrowserStorage(storage);
  if (resolvedStorage) {
    try {
      resolvedStorage.setItem(STREAM_DENSITY_STORAGE_KEY, normalized);
    } catch {
      // Stream density controls remain usable when storage is unavailable.
    }
  }
  dispatchStreamDensityChanged(normalized);
  return normalized;
}
