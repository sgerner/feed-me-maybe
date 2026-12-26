import {
  normalizeEnclosureType,
  safeEnclosureHttpUrl,
} from '#lib/utils/enclosure.ts';

export interface PodcastChapter {
  startTime: number;
  title: string;
  url?: string;
  img?: string;
}

export interface PodcastChaptersPayload {
  version: string;
  chapters: PodcastChapter[];
}

export const SUPPORTED_PODCAST_CHAPTERS_MIME_TYPES = [
  'application/json+chapters',
  'application/json',
] as const;

const MAX_PODCAST_CHAPTERS = 500;
const MAX_CHAPTER_TITLE_LENGTH = 300;
const MAX_CHAPTER_VERSION_LENGTH = 32;

export function isSupportedChaptersMimeType(
  value: string | null | undefined,
): boolean {
  if (value === null || value === undefined || value.trim() === '') {
    return true;
  }
  const normalized = normalizeEnclosureType(value);
  if (!normalized) return false;
  return (
    normalized === 'application/json+chapters' ||
    normalized === 'application/json'
  );
}

export function parsePodcastChaptersJson(
  raw: unknown,
): PodcastChaptersPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const rawVersion =
    typeof record.version === 'string' ? record.version.trim() : '';
  if (!rawVersion || rawVersion.length > MAX_CHAPTER_VERSION_LENGTH) {
    return null;
  }

  if (!Array.isArray(record.chapters)) {
    return null;
  }

  const chapters: Array<{ chapter: PodcastChapter; index: number }> = [];
  for (
    let i = 0;
    i < record.chapters.length && chapters.length < MAX_PODCAST_CHAPTERS;
    i++
  ) {
    const entry = record.chapters[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const item = entry as Record<string, unknown>;
    if (item.toc === false) {
      continue;
    }

    const startTime = item.startTime;
    if (
      typeof startTime !== 'number' ||
      !Number.isFinite(startTime) ||
      startTime < 0
    ) {
      continue;
    }

    const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
    if (!rawTitle) {
      continue;
    }

    const chapter: PodcastChapter = {
      startTime,
      title: rawTitle.slice(0, MAX_CHAPTER_TITLE_LENGTH),
    };

    const safeUrl = safeEnclosureHttpUrl(item.url);
    if (safeUrl) {
      chapter.url = safeUrl;
    }

    const safeImg = safeEnclosureHttpUrl(item.img);
    if (safeImg) {
      chapter.img = safeImg;
    }

    chapters.push({ chapter, index: i });
  }

  chapters.sort(
    (a, b) => a.chapter.startTime - b.chapter.startTime || a.index - b.index,
  );

  return {
    version: rawVersion,
    chapters: chapters.map((entry) => entry.chapter),
  };
}

export function findActiveChapterIndex(
  chapters: readonly PodcastChapter[],
  currentTime: number,
): number {
  if (
    chapters.length === 0 ||
    !Number.isFinite(currentTime) ||
    currentTime < 0
  ) {
    return -1;
  }

  let activeIndex = -1;
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].startTime <= currentTime) {
      activeIndex = i;
    } else {
      break;
    }
  }
  return activeIndex;
}

const MAX_CACHED_CHAPTER_ENTRIES = 64;
const podcastChaptersCache = new Map<string, PodcastChapter[]>();

export function getCachedPodcastChapters(
  cacheKey: string,
): PodcastChapter[] | undefined {
  return podcastChaptersCache.get(cacheKey);
}

export function setCachedPodcastChapters(
  cacheKey: string,
  chapters: PodcastChapter[],
): void {
  if (podcastChaptersCache.has(cacheKey)) {
    podcastChaptersCache.delete(cacheKey);
  }
  podcastChaptersCache.set(cacheKey, chapters);
  if (podcastChaptersCache.size > MAX_CACHED_CHAPTER_ENTRIES) {
    const oldestKey = podcastChaptersCache.keys().next().value;
    if (oldestKey !== undefined) {
      podcastChaptersCache.delete(oldestKey);
    }
  }
}

export function clearPodcastChaptersCacheForTests(): void {
  podcastChaptersCache.clear();
}
