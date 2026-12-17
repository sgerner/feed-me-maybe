export type EnclosureKind = 'audio' | 'video';

export type ResolvedReaderEnclosure = {
  url: string;
  kind: EnclosureKind;
  type: string | null;
  length: number | null;
};

const AUDIO_EXTENSION_PATTERN =
  /\.(?:mp3|m4a|ogg|oga|opus|wav|aac|flac|weba)(?:[?#]|$)/i;
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i;
const MAX_ENCLOSURE_TYPE_LENGTH = 128;

export function normalizeEnclosureKind(value: unknown): EnclosureKind | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'audio' || normalized === 'video') return normalized;
  return null;
}

export function normalizeEnclosureType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const essence = value.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!essence || essence.length > MAX_ENCLOSURE_TYPE_LENGTH) return null;
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(essence)) {
    return null;
  }
  return essence;
}

export function parseEnclosureLength(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function safeEnclosureHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function classifyEnclosureKind(
  mimeType: string | null | undefined,
  url: string | null | undefined,
  medium?: string | null | undefined,
): EnclosureKind | null {
  const normalizedType = normalizeEnclosureType(mimeType);
  if (normalizedType) {
    if (normalizedType.startsWith('audio/')) return 'audio';
    if (normalizedType.startsWith('video/')) return 'video';
    if (
      normalizedType !== 'application/octet-stream' &&
      normalizedType !== 'binary/octet-stream'
    ) {
      return null;
    }
  }

  const normalizedMedium =
    typeof medium === 'string' ? medium.trim().toLowerCase() : '';
  if (normalizedMedium === 'audio') return 'audio';
  if (normalizedMedium === 'video') return 'video';

  if (typeof url === 'string' && url.trim()) {
    let target = url.trim();
    try {
      target = new URL(target).pathname;
    } catch {
      // Keep raw string for relative URLs when called before resolution.
    }
    if (AUDIO_EXTENSION_PATTERN.test(target)) return 'audio';
    if (VIDEO_EXTENSION_PATTERN.test(target)) return 'video';
  }

  return null;
}

export function resolveReaderEnclosure(article: {
  enclosure_url?: string | null;
  enclosure_type?: string | null;
  enclosure_kind?: string | null;
  enclosure_length?: number | null;
}): ResolvedReaderEnclosure | null {
  const url = safeEnclosureHttpUrl(article.enclosure_url);
  if (!url) return null;
  const type = normalizeEnclosureType(article.enclosure_type);
  const kind = classifyEnclosureKind(
    type,
    url,
    normalizeEnclosureKind(article.enclosure_kind),
  );
  if (!kind) return null;
  return {
    url,
    kind,
    type,
    length: parseEnclosureLength(article.enclosure_length),
  };
}

export function formatEnclosureSize(bytes: number | null | undefined): string {
  const normalized = parseEnclosureLength(bytes);
  if (normalized === null) return '';
  if (normalized < 1024) return `${normalized} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = normalized / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const formatted =
    value >= 100
      ? Math.round(value).toString()
      : value.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${units[unitIndex]}`;
}
