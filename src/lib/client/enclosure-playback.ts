import {
  ENCLOSURE_PLAYBACK_RATES,
  normalizeAudioPlaybackRate,
  normalizeAudioSkipSeconds,
  type EnclosurePlaybackRate,
} from '#lib/constants/audio-playback.ts';

export { ENCLOSURE_PLAYBACK_RATES, type EnclosurePlaybackRate };

export const ENCLOSURE_RESUME_STORAGE_KEY = 'fmm:enclosure-resume:v1';
export const ENCLOSURE_RESUME_MAX_ENTRIES = 200;
export const ENCLOSURE_RESUME_SAVE_INTERVAL_MS = 5000;
export const ENCLOSURE_RESUME_MIN_POSITION_SECONDS = 1;

export const ENCLOSURE_QUEUE_STORAGE_KEY = 'fmm:enclosure-queue:v1';
export const ENCLOSURE_QUEUE_MAX_ENTRIES = 100;

export interface StoredAudioTrack {
  articleId: string;
  articleTitle: string;
  feedId?: string | null;
  feedTitle: string | null;
  enclosureUrl: string;
  durationSeconds: number | null;
  audioPlaybackRate?: EnclosurePlaybackRate | null;
  audioSkipIntroSecs?: number | null;
  audioSkipOutroSecs?: number | null;
}

interface StoredResumeEntry {
  position: number;
  updatedAt: number;
}

type StoredResumeMap = Record<string, StoredResumeEntry>;

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function isNearEnclosureCompletion(
  positionSeconds: number,
  durationSeconds: number | null | undefined,
): boolean {
  if (
    !Number.isFinite(positionSeconds) ||
    positionSeconds < 0 ||
    typeof durationSeconds !== 'number' ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return false;
  }
  const nearEndWindow = Math.min(15, durationSeconds * 0.05);
  return (
    durationSeconds - positionSeconds <= nearEndWindow ||
    positionSeconds / durationSeconds >= 0.98
  );
}

function readResumeMap(storage: Storage): StoredResumeMap {
  try {
    const raw = storage.getItem(ENCLOSURE_RESUME_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const entries: StoredResumeMap = {};
    for (const [id, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (!id || !value || typeof value !== 'object') continue;
      const record = value as { position?: unknown; updatedAt?: unknown };
      if (
        typeof record.position === 'number' &&
        Number.isFinite(record.position) &&
        record.position >= ENCLOSURE_RESUME_MIN_POSITION_SECONDS
      ) {
        entries[id] = {
          position: record.position,
          updatedAt:
            typeof record.updatedAt === 'number' &&
            Number.isFinite(record.updatedAt)
              ? record.updatedAt
              : 0,
        };
      }
    }
    return entries;
  } catch {
    return {};
  }
}

function writeResumeMap(storage: Storage, map: StoredResumeMap): void {
  const keys = Object.keys(map);
  let bounded = map;
  if (keys.length > ENCLOSURE_RESUME_MAX_ENTRIES) {
    const sorted = keys
      .map((id) => ({ id, entry: map[id] }))
      .sort((a, b) => b.entry.updatedAt - a.entry.updatedAt)
      .slice(0, ENCLOSURE_RESUME_MAX_ENTRIES);
    bounded = {};
    for (const item of sorted) {
      bounded[item.id] = item.entry;
    }
  }
  try {
    if (Object.keys(bounded).length === 0) {
      storage.removeItem(ENCLOSURE_RESUME_STORAGE_KEY);
    } else {
      storage.setItem(ENCLOSURE_RESUME_STORAGE_KEY, JSON.stringify(bounded));
    }
  } catch {
    // Ignore quota or private-mode storage exceptions.
  }
}

export function readEnclosureResumePosition(
  articleId: string,
  storage?: Storage | null,
): number | null {
  if (!articleId) return null;
  const resolved = resolveStorage(storage);
  if (!resolved) return null;
  const map = readResumeMap(resolved);
  const entry = map[articleId];
  return entry ? entry.position : null;
}

export function clearEnclosureResumePosition(
  articleId: string,
  storage?: Storage | null,
): void {
  if (!articleId) return;
  const resolved = resolveStorage(storage);
  if (!resolved) return;
  const map = readResumeMap(resolved);
  if (!(articleId in map)) return;
  delete map[articleId];
  writeResumeMap(resolved, map);
}

export function writeEnclosureResumePosition(
  articleId: string,
  positionSeconds: number,
  durationSeconds?: number | null,
  storage?: Storage | null,
  now: number = Date.now(),
): void {
  if (!articleId) return;
  const resolved = resolveStorage(storage);
  if (!resolved) return;
  if (
    !Number.isFinite(positionSeconds) ||
    positionSeconds < ENCLOSURE_RESUME_MIN_POSITION_SECONDS ||
    isNearEnclosureCompletion(positionSeconds, durationSeconds)
  ) {
    clearEnclosureResumePosition(articleId, resolved);
    return;
  }
  const map = readResumeMap(resolved);
  map[articleId] = {
    position: Math.floor(positionSeconds * 10) / 10,
    updatedAt: now,
  };
  writeResumeMap(resolved, map);
}

export function readEnclosureAudioQueue(
  storage?: Storage | null,
): StoredAudioTrack[] {
  const resolved = resolveStorage(storage);
  if (!resolved) return [];
  try {
    const raw = resolved.getItem(ENCLOSURE_QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: StoredAudioTrack[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as {
        articleId?: unknown;
        articleTitle?: unknown;
        feedId?: unknown;
        feedTitle?: unknown;
        enclosureUrl?: unknown;
        durationSeconds?: unknown;
        audioPlaybackRate?: unknown;
        audioSkipIntroSecs?: unknown;
        audioSkipOutroSecs?: unknown;
      };
      if (
        typeof record.articleId !== 'string' ||
        !record.articleId.trim() ||
        typeof record.enclosureUrl !== 'string' ||
        !record.enclosureUrl.trim()
      ) {
        continue;
      }
      const key = `${record.articleId}:${record.enclosureUrl}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const feedId =
        typeof record.feedId === 'string' && record.feedId.trim()
          ? record.feedId.trim()
          : undefined;
      const audioPlaybackRate = normalizeAudioPlaybackRate(
        record.audioPlaybackRate,
      );
      const audioSkipIntroSecs = normalizeAudioSkipSeconds(
        record.audioSkipIntroSecs,
      );
      const audioSkipOutroSecs = normalizeAudioSkipSeconds(
        record.audioSkipOutroSecs,
      );
      const item: StoredAudioTrack = {
        articleId: record.articleId,
        articleTitle:
          typeof record.articleTitle === 'string' ? record.articleTitle : '',
        feedTitle:
          typeof record.feedTitle === 'string' ? record.feedTitle : null,
        enclosureUrl: record.enclosureUrl,
        durationSeconds:
          typeof record.durationSeconds === 'number' &&
          Number.isFinite(record.durationSeconds) &&
          record.durationSeconds > 0
            ? Math.round(record.durationSeconds)
            : null,
      };
      if (feedId !== undefined) {
        item.feedId = feedId;
      }
      if (audioPlaybackRate !== null) {
        item.audioPlaybackRate = audioPlaybackRate;
      }
      if (audioSkipIntroSecs !== null) {
        item.audioSkipIntroSecs = audioSkipIntroSecs;
      }
      if (audioSkipOutroSecs !== null) {
        item.audioSkipOutroSecs = audioSkipOutroSecs;
      }
      items.push(item);
      if (items.length >= ENCLOSURE_QUEUE_MAX_ENTRIES) break;
    }
    return items;
  } catch {
    return [];
  }
}

export function writeEnclosureAudioQueue(
  queue: readonly StoredAudioTrack[],
  storage?: Storage | null,
): void {
  const resolved = resolveStorage(storage);
  if (!resolved) return;
  const bounded = queue.slice(0, ENCLOSURE_QUEUE_MAX_ENTRIES);
  try {
    if (bounded.length === 0) {
      resolved.removeItem(ENCLOSURE_QUEUE_STORAGE_KEY);
    } else {
      resolved.setItem(ENCLOSURE_QUEUE_STORAGE_KEY, JSON.stringify(bounded));
    }
  } catch {
    // Ignore quota or private-mode storage exceptions.
  }
}
