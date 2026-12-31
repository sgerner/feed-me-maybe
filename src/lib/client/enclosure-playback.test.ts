import { describe, expect, it } from 'vitest';
import {
  clearEnclosureResumePosition,
  ENCLOSURE_QUEUE_STORAGE_KEY,
  ENCLOSURE_RESUME_MAX_ENTRIES,
  ENCLOSURE_RESUME_STORAGE_KEY,
  isNearEnclosureCompletion,
  readEnclosureAudioQueue,
  readEnclosureResumePosition,
  writeEnclosureAudioQueue,
  writeEnclosureResumePosition,
} from './enclosure-playback.ts';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('enclosure playback resume storage', () => {
  it('writes, reads, and clears resume positions keyed by article ID', () => {
    const storage = createMemoryStorage();
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();

    writeEnclosureResumePosition('ep-1', 124.78, 1800, storage, 1000);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(124.7);

    clearEnclosureResumePosition('ep-1', storage);
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
    expect(storage.getItem(ENCLOSURE_RESUME_STORAGE_KEY)).toBeNull();
  });

  it('clears saved position when near completion or at the start', () => {
    const storage = createMemoryStorage();
    writeEnclosureResumePosition('ep-1', 600, 1800, storage, 1000);
    expect(readEnclosureResumePosition('ep-1', storage)).toBe(600);

    // Within 15s of the end of a 30-minute episode.
    expect(isNearEnclosureCompletion(1790, 1800)).toBe(true);
    writeEnclosureResumePosition('ep-1', 1790, 1800, storage, 2000);
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();

    // Re-save and verify position < 1s clears entry.
    writeEnclosureResumePosition('ep-1', 120, 1800, storage, 3000);
    writeEnclosureResumePosition('ep-1', 0.4, 1800, storage, 4000);
    expect(readEnclosureResumePosition('ep-1', storage)).toBeNull();
  });

  it('bounds storage to ENCLOSURE_RESUME_MAX_ENTRIES by evicting oldest entries', () => {
    const storage = createMemoryStorage();
    for (let i = 0; i < ENCLOSURE_RESUME_MAX_ENTRIES + 15; i += 1) {
      writeEnclosureResumePosition(
        `ep-${i}`,
        45 + i,
        3600,
        storage,
        10_000 + i,
      );
    }

    const raw = JSON.parse(
      storage.getItem(ENCLOSURE_RESUME_STORAGE_KEY) ?? '{}',
    ) as Record<string, unknown>;
    expect(Object.keys(raw)).toHaveLength(ENCLOSURE_RESUME_MAX_ENTRIES);
    // Oldest 15 entries evicted.
    expect(readEnclosureResumePosition('ep-0', storage)).toBeNull();
    expect(readEnclosureResumePosition('ep-14', storage)).toBeNull();
    // Newer entries preserved.
    expect(readEnclosureResumePosition('ep-15', storage)).toBe(60);
    expect(
      readEnclosureResumePosition(
        `ep-${ENCLOSURE_RESUME_MAX_ENTRIES + 14}`,
        storage,
      ),
    ).toBe(45 + ENCLOSURE_RESUME_MAX_ENTRIES + 14);
  });

  it('swallows storage quota and access exceptions cleanly', () => {
    const throwingStorage: Storage = {
      length: 0,
      clear() {
        throw new Error('blocked');
      },
      getItem() {
        throw new Error('blocked');
      },
      key() {
        return null;
      },
      removeItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };

    expect(() =>
      readEnclosureResumePosition('ep-1', throwingStorage),
    ).not.toThrow();
    expect(readEnclosureResumePosition('ep-1', throwingStorage)).toBeNull();
    expect(() =>
      writeEnclosureResumePosition('ep-1', 90, 1800, throwingStorage),
    ).not.toThrow();
    expect(() =>
      clearEnclosureResumePosition('ep-1', throwingStorage),
    ).not.toThrow();
  });

  it('round-trips feedId and per-feed audio preferences in queue storage while keeping legacy entries compatible', () => {
    const storage = createMemoryStorage();
    writeEnclosureAudioQueue(
      [
        {
          articleId: 'ep-1',
          articleTitle: 'Interview',
          feedId: 'feed-1',
          feedTitle: 'Interview Show',
          enclosureUrl: 'https://cdn.example.com/ep1.mp3',
          durationSeconds: 1800,
          audioPlaybackRate: 1.5,
          audioSkipIntroSecs: 45,
          audioSkipOutroSecs: 30,
        },
      ],
      storage,
    );

    expect(readEnclosureAudioQueue(storage)).toEqual([
      {
        articleId: 'ep-1',
        articleTitle: 'Interview',
        feedId: 'feed-1',
        feedTitle: 'Interview Show',
        enclosureUrl: 'https://cdn.example.com/ep1.mp3',
        durationSeconds: 1800,
        audioPlaybackRate: 1.5,
        audioSkipIntroSecs: 45,
        audioSkipOutroSecs: 30,
      },
    ]);

    // Legacy queued entries without feedId or audio preferences still parse cleanly
    storage.setItem(
      ENCLOSURE_QUEUE_STORAGE_KEY,
      JSON.stringify([
        {
          articleId: 'ep-legacy',
          articleTitle: 'Legacy Episode',
          feedTitle: 'Old Show',
          enclosureUrl: 'https://cdn.example.com/legacy.mp3',
          durationSeconds: 900,
        },
      ]),
    );
    expect(readEnclosureAudioQueue(storage)).toEqual([
      {
        articleId: 'ep-legacy',
        articleTitle: 'Legacy Episode',
        feedTitle: 'Old Show',
        enclosureUrl: 'https://cdn.example.com/legacy.mp3',
        durationSeconds: 900,
      },
    ]);
  });
});
