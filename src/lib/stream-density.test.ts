import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STREAM_DENSITY,
  isStreamDensityStorageEvent,
  parseStreamDensity,
  readStreamDensity,
  resolveStreamDensityFromEvent,
  STREAM_DENSITY_CHANGED_EVENT,
  STREAM_DENSITY_STORAGE_KEY,
  writeStreamDensity,
} from './stream-density.ts';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('stream-density helper', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to cards when storage is empty or unavailable', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(DEFAULT_STREAM_DENSITY).toBe('cards');
    expect(readStreamDensity()).toBe('cards');
    expect(readStreamDensity(null)).toBe('cards');
  });

  it('parses valid values and falls back to cards for unrecognized input', () => {
    expect(parseStreamDensity('cards')).toBe('cards');
    expect(parseStreamDensity('compact')).toBe('compact');
    expect(parseStreamDensity('magazine')).toBe('cards');
    expect(parseStreamDensity('')).toBe('cards');
    expect(parseStreamDensity(null)).toBe('cards');
    expect(parseStreamDensity(42)).toBe('cards');
  });

  it('reads and writes valid stream density and dispatches window event', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchSpy = vi.fn();
    vi.stubGlobal('window', { dispatchEvent: dispatchSpy });

    expect(writeStreamDensity('compact')).toBe('compact');
    expect(storage.getItem(STREAM_DENSITY_STORAGE_KEY)).toBe('compact');
    expect(readStreamDensity()).toBe('compact');
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const dispatchedEvent = dispatchSpy.mock.calls[0]?.[0] as CustomEvent<{
      density?: string;
    }>;
    expect(dispatchedEvent.type).toBe(STREAM_DENSITY_CHANGED_EVENT);
    expect(dispatchedEvent.detail).toEqual({ density: 'compact' });

    expect(writeStreamDensity('cards')).toBe('cards');
    expect(storage.getItem(STREAM_DENSITY_STORAGE_KEY)).toBe('cards');
    expect(readStreamDensity()).toBe('cards');
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to cards on corrupt storage values or throwing storage', () => {
    const storage = createMemoryStorage();
    storage.setItem(STREAM_DENSITY_STORAGE_KEY, '{corrupt');
    vi.stubGlobal('localStorage', storage);

    expect(readStreamDensity()).toBe('cards');

    storage.setItem(STREAM_DENSITY_STORAGE_KEY, 'list');
    expect(readStreamDensity()).toBe('cards');

    const dispatchSpy = vi.fn();
    vi.stubGlobal('window', { dispatchEvent: dispatchSpy });
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    });

    expect(readStreamDensity()).toBe('cards');
    expect(writeStreamDensity('compact')).toBe('compact');
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it('recognizes density storage and custom events and resolves density from event detail', () => {
    const storage = createMemoryStorage();
    storage.setItem(STREAM_DENSITY_STORAGE_KEY, 'cards');

    const customEvent = new CustomEvent(STREAM_DENSITY_CHANGED_EVENT, {
      detail: { density: 'compact' },
    });
    expect(isStreamDensityStorageEvent(customEvent)).toBe(true);
    expect(resolveStreamDensityFromEvent(customEvent, storage)).toBe('compact');

    expect(
      isStreamDensityStorageEvent(new Event(STREAM_DENSITY_CHANGED_EVENT)),
    ).toBe(true);
    expect(
      resolveStreamDensityFromEvent(
        new Event(STREAM_DENSITY_CHANGED_EVENT),
        storage,
      ),
    ).toBe('cards');

    expect(
      isStreamDensityStorageEvent({
        type: 'storage',
        key: STREAM_DENSITY_STORAGE_KEY,
      } as StorageEvent),
    ).toBe(true);
    expect(
      isStreamDensityStorageEvent({
        type: 'storage',
        key: null,
      } as StorageEvent),
    ).toBe(true);
    expect(
      isStreamDensityStorageEvent({
        type: 'storage',
        key: 'unrelated-key',
      } as StorageEvent),
    ).toBe(false);
  });
});
