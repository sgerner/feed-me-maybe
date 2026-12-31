export const READER_TYPOGRAPHY_STORAGE_KEY = 'feed-me-maybe:reader-typography';
export const LEGACY_READER_SCALE_STORAGE_KEY = 'feed-me-maybe:reader-scale';
export const READER_TYPOGRAPHY_CHANGED_EVENT =
  'feed-me-maybe:reader-typography-changed';

export const MIN_FONT_SCALE = 0.85;
export const MAX_FONT_SCALE = 1.5;
export const FONT_SCALE_STEP = 0.05;
export const DEFAULT_FONT_SCALE = 1;

export type ReaderFontFamily = 'sans' | 'serif' | 'mono';
export type ReaderLineSpacing = 'compact' | 'default' | 'relaxed';
export type ReaderColumnWidth = 'narrow' | 'medium' | 'wide';
export type ReaderSurfaceTheme = 'dark' | 'light' | 'sepia' | 'high-contrast';
export type ReaderProgressIndicator = 'time-left' | 'percent' | 'hidden';

export interface ReaderTypographyPreferences {
  fontScale: number;
  fontFamily: ReaderFontFamily;
  lineSpacing: ReaderLineSpacing;
  columnWidth: ReaderColumnWidth;
  surfaceTheme: ReaderSurfaceTheme;
  hideImages: boolean;
  paragraphFocus: boolean;
  progressIndicator: ReaderProgressIndicator;
}

export interface ReaderTypographyCssVars {
  '--reader-font-scale': string;
  '--reader-font-family': string;
  '--reader-line-height': string;
  '--reader-max-width': string;
}

export const READER_FONT_FAMILY_OPTIONS: ReadonlyArray<{
  value: ReaderFontFamily;
  label: string;
  stack: string;
}> = [
  {
    value: 'sans',
    label: 'Sans',
    stack:
      'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  },
  {
    value: 'serif',
    label: 'Serif',
    stack: 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
  },
  {
    value: 'mono',
    label: 'Mono',
    stack:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
  },
];

export const READER_LINE_SPACING_OPTIONS: ReadonlyArray<{
  value: ReaderLineSpacing;
  label: string;
  lineHeight: number;
}> = [
  { value: 'compact', label: 'Compact', lineHeight: 1.5 },
  { value: 'default', label: 'Default', lineHeight: 1.75 },
  { value: 'relaxed', label: 'Relaxed', lineHeight: 2.0 },
];

export const READER_COLUMN_WIDTH_OPTIONS: ReadonlyArray<{
  value: ReaderColumnWidth;
  label: string;
  maxWidth: string;
}> = [
  { value: 'narrow', label: 'Narrow', maxWidth: '40rem' },
  { value: 'medium', label: 'Medium', maxWidth: '48rem' },
  { value: 'wide', label: 'Wide', maxWidth: '56rem' },
];

export const READER_SURFACE_THEME_OPTIONS: ReadonlyArray<{
  value: ReaderSurfaceTheme;
  label: string;
  swatchBg: string;
  swatchFg: string;
  swatchBorder: string;
}> = [
  {
    value: 'dark',
    label: 'Dark',
    swatchBg: '#18181b',
    swatchFg: '#f4f4f5',
    swatchBorder: '#3f3f46',
  },
  {
    value: 'light',
    label: 'Light',
    swatchBg: '#faf9f6',
    swatchFg: '#1f2937',
    swatchBorder: '#cbd5e1',
  },
  {
    value: 'sepia',
    label: 'Sepia',
    swatchBg: '#f4ecd8',
    swatchFg: '#3b2f20',
    swatchBorder: '#d6c6a5',
  },
  {
    value: 'high-contrast',
    label: 'High contrast',
    swatchBg: '#000000',
    swatchFg: '#ffffff',
    swatchBorder: '#ffffff',
  },
];

export const READER_PROGRESS_INDICATOR_OPTIONS: ReadonlyArray<{
  value: ReaderProgressIndicator;
  label: string;
}> = [
  { value: 'time-left', label: 'Time left' },
  { value: 'percent', label: 'Percent' },
  { value: 'hidden', label: 'Hidden' },
];

export const DEFAULT_READER_TYPOGRAPHY: Readonly<ReaderTypographyPreferences> =
  {
    fontScale: DEFAULT_FONT_SCALE,
    fontFamily: 'sans',
    lineSpacing: 'default',
    columnWidth: 'wide',
    surfaceTheme: 'dark',
    hideImages: false,
    paragraphFocus: false,
    progressIndicator: 'time-left',
  };

const FONT_FAMILY_STACKS: Record<ReaderFontFamily, string> = {
  sans: READER_FONT_FAMILY_OPTIONS[0].stack,
  serif: READER_FONT_FAMILY_OPTIONS[1].stack,
  mono: READER_FONT_FAMILY_OPTIONS[2].stack,
};

const LINE_SPACING_VALUES: Record<ReaderLineSpacing, number> = {
  compact: 1.5,
  default: 1.75,
  relaxed: 2.0,
};

const COLUMN_WIDTH_VALUES: Record<ReaderColumnWidth, string> = {
  narrow: '40rem',
  medium: '48rem',
  wide: '56rem',
};

export function clampReaderFontScale(value: unknown): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return DEFAULT_FONT_SCALE;
  }
  const clamped = Math.max(MIN_FONT_SCALE, Math.min(MAX_FONT_SCALE, numeric));
  return Math.round(clamped * 100) / 100;
}

export function parseReaderFontFamily(value: unknown): ReaderFontFamily {
  if (value === 'sans' || value === 'serif' || value === 'mono') {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.fontFamily;
}

export function parseReaderLineSpacing(value: unknown): ReaderLineSpacing {
  if (value === 'compact' || value === 'default' || value === 'relaxed') {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.lineSpacing;
}

export function parseReaderColumnWidth(value: unknown): ReaderColumnWidth {
  if (value === 'narrow' || value === 'medium' || value === 'wide') {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.columnWidth;
}

export function parseReaderSurfaceTheme(value: unknown): ReaderSurfaceTheme {
  if (
    value === 'dark' ||
    value === 'light' ||
    value === 'sepia' ||
    value === 'high-contrast'
  ) {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.surfaceTheme;
}

export function parseReaderHideImages(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.hideImages;
}

export function parseReaderParagraphFocus(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.paragraphFocus;
}

export function parseReaderProgressIndicator(
  value: unknown,
): ReaderProgressIndicator {
  if (value === 'time-left' || value === 'percent' || value === 'hidden') {
    return value;
  }
  return DEFAULT_READER_TYPOGRAPHY.progressIndicator;
}

export function cycleReaderProgressIndicator(
  current: ReaderProgressIndicator,
): ReaderProgressIndicator {
  if (current === 'time-left') return 'percent';
  if (current === 'percent') return 'hidden';
  return 'time-left';
}

export function normalizeReaderTypography(
  candidate?: Partial<
    Record<keyof ReaderTypographyPreferences, unknown>
  > | null,
): ReaderTypographyPreferences {
  if (!candidate || typeof candidate !== 'object') {
    return { ...DEFAULT_READER_TYPOGRAPHY };
  }
  return {
    fontScale: clampReaderFontScale(candidate.fontScale),
    fontFamily: parseReaderFontFamily(candidate.fontFamily),
    lineSpacing: parseReaderLineSpacing(candidate.lineSpacing),
    columnWidth: parseReaderColumnWidth(candidate.columnWidth),
    surfaceTheme: parseReaderSurfaceTheme(candidate.surfaceTheme),
    hideImages: parseReaderHideImages(candidate.hideImages),
    paragraphFocus: parseReaderParagraphFocus(candidate.paragraphFocus),
    progressIndicator: parseReaderProgressIndicator(
      candidate.progressIndicator,
    ),
  };
}

export function isDefaultReaderTypography(
  prefs: ReaderTypographyPreferences,
): boolean {
  return (
    prefs.fontScale === DEFAULT_READER_TYPOGRAPHY.fontScale &&
    prefs.fontFamily === DEFAULT_READER_TYPOGRAPHY.fontFamily &&
    prefs.lineSpacing === DEFAULT_READER_TYPOGRAPHY.lineSpacing &&
    prefs.columnWidth === DEFAULT_READER_TYPOGRAPHY.columnWidth &&
    prefs.surfaceTheme === DEFAULT_READER_TYPOGRAPHY.surfaceTheme &&
    prefs.hideImages === DEFAULT_READER_TYPOGRAPHY.hideImages &&
    prefs.paragraphFocus === DEFAULT_READER_TYPOGRAPHY.paragraphFocus &&
    prefs.progressIndicator === DEFAULT_READER_TYPOGRAPHY.progressIndicator
  );
}

export function resolveReaderTypographyCssVars(
  prefs: ReaderTypographyPreferences,
): ReaderTypographyCssVars {
  const normalized = normalizeReaderTypography(prefs);
  return {
    '--reader-font-scale': String(normalized.fontScale),
    '--reader-font-family': FONT_FAMILY_STACKS[normalized.fontFamily],
    '--reader-line-height': String(LINE_SPACING_VALUES[normalized.lineSpacing]),
    '--reader-max-width': COLUMN_WIDTH_VALUES[normalized.columnWidth],
  };
}

type TypographyStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

function getBrowserStorage(
  storage?: TypographyStorage | null,
): TypographyStorage | null {
  if (storage !== undefined) return storage;
  try {
    const candidate = (globalThis as { localStorage?: TypographyStorage })
      .localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

function dispatchReaderTypographyChanged(): void {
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
    target.dispatchEvent(new CustomEvent(READER_TYPOGRAPHY_CHANGED_EVENT));
  } catch {
    // Ignore restricted event environments.
  }
}

export function isReaderTypographyStorageEvent(event?: Event | null): boolean {
  if (!event) return true;
  if (event.type === READER_TYPOGRAPHY_CHANGED_EVENT) return true;
  if (event.type !== 'storage') return false;
  const key = (event as StorageEvent).key;
  return (
    key === null ||
    key === READER_TYPOGRAPHY_STORAGE_KEY ||
    key === LEGACY_READER_SCALE_STORAGE_KEY
  );
}

function readLegacyReaderScale(
  storage: TypographyStorage | null,
): number | null {
  if (!storage) return null;
  try {
    const rawScale = storage.getItem(LEGACY_READER_SCALE_STORAGE_KEY);
    if (rawScale === null || rawScale.trim() === '') {
      return null;
    }
    const parsed = Number(rawScale);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return null;
    }
    return clampReaderFontScale(parsed);
  } catch {
    return null;
  }
}

export function readReaderTypography(
  storage?: TypographyStorage | null,
): ReaderTypographyPreferences {
  const resolvedStorage = getBrowserStorage(storage);
  if (!resolvedStorage) {
    return { ...DEFAULT_READER_TYPOGRAPHY };
  }
  try {
    const raw = resolvedStorage.getItem(READER_TYPOGRAPHY_STORAGE_KEY);
    if (raw !== null && raw.trim() !== '') {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const hasValidFontScale =
          typeof record.fontScale === 'number'
            ? Number.isFinite(record.fontScale) && record.fontScale > 0
            : typeof record.fontScale === 'string' &&
                record.fontScale.trim() !== ''
              ? Number.isFinite(Number(record.fontScale)) &&
                Number(record.fontScale) > 0
              : false;
        return normalizeReaderTypography({
          ...record,
          fontScale: hasValidFontScale
            ? record.fontScale
            : (readLegacyReaderScale(resolvedStorage) ?? DEFAULT_FONT_SCALE),
        });
      }
    }
  } catch {
    // Fall back to legacy reader-scale key or defaults when storage is invalid/unavailable.
  }

  const legacyScale = readLegacyReaderScale(resolvedStorage);
  if (legacyScale !== null) {
    return {
      ...DEFAULT_READER_TYPOGRAPHY,
      fontScale: legacyScale,
    };
  }
  return { ...DEFAULT_READER_TYPOGRAPHY };
}

export function writeReaderTypography(
  prefs: Partial<ReaderTypographyPreferences>,
  storage?: TypographyStorage | null,
): ReaderTypographyPreferences {
  const normalized = normalizeReaderTypography(prefs);
  const resolvedStorage = getBrowserStorage(storage);
  if (resolvedStorage) {
    try {
      resolvedStorage.setItem(
        READER_TYPOGRAPHY_STORAGE_KEY,
        JSON.stringify(normalized),
      );
      resolvedStorage.setItem(
        LEGACY_READER_SCALE_STORAGE_KEY,
        String(normalized.fontScale),
      );
      dispatchReaderTypographyChanged();
    } catch {
      // Reader controls remain useful when storage is unavailable.
    }
  }
  return normalized;
}

export function resetReaderTypography(
  storage?: TypographyStorage | null,
): ReaderTypographyPreferences {
  return writeReaderTypography(DEFAULT_READER_TYPOGRAPHY, storage);
}
