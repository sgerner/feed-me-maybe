import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampReaderFontScale,
  cycleReaderProgressIndicator,
  DEFAULT_READER_TYPOGRAPHY,
  isDefaultReaderTypography,
  isReaderTypographyStorageEvent,
  LEGACY_READER_SCALE_STORAGE_KEY,
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  parseReaderColumnWidth,
  parseReaderFontFamily,
  parseReaderHideImages,
  parseReaderLineSpacing,
  parseReaderParagraphFocus,
  parseReaderProgressIndicator,
  parseReaderSurfaceTheme,
  READER_PROGRESS_INDICATOR_OPTIONS,
  READER_SURFACE_THEME_OPTIONS,
  READER_TYPOGRAPHY_CHANGED_EVENT,
  READER_TYPOGRAPHY_STORAGE_KEY,
  readReaderTypography,
  resetReaderTypography,
  resolveReaderTypographyCssVars,
  writeReaderTypography,
} from './reader-typography.ts';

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

describe('reader-typography helper', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clamps font scale to [0.85, 1.5] and falls back to 1.0 for invalid values', () => {
    expect(clampReaderFontScale(0.5)).toBe(MIN_FONT_SCALE);
    expect(clampReaderFontScale(2.4)).toBe(MAX_FONT_SCALE);
    expect(clampReaderFontScale(1.1500000001)).toBe(1.15);
    expect(clampReaderFontScale('1.35')).toBe(1.35);
    expect(clampReaderFontScale('lg')).toBe(1);
    expect(clampReaderFontScale('')).toBe(1);
    expect(clampReaderFontScale(0)).toBe(1);
    expect(clampReaderFontScale(-1)).toBe(1);
    expect(clampReaderFontScale(Number.NaN)).toBe(1);
    expect(clampReaderFontScale(null)).toBe(1);
  });

  it('parses typeface, line spacing, and column width with safe defaults', () => {
    expect(parseReaderFontFamily('serif')).toBe('serif');
    expect(parseReaderFontFamily('mono')).toBe('mono');
    expect(parseReaderFontFamily('comic-sans')).toBe('sans');

    expect(parseReaderLineSpacing('compact')).toBe('compact');
    expect(parseReaderLineSpacing('relaxed')).toBe('relaxed');
    expect(parseReaderLineSpacing('huge')).toBe('default');

    expect(parseReaderColumnWidth('narrow')).toBe('narrow');
    expect(parseReaderColumnWidth('medium')).toBe('medium');
    expect(parseReaderColumnWidth('full')).toBe('wide');

    expect(parseReaderSurfaceTheme('dark')).toBe('dark');
    expect(parseReaderSurfaceTheme('light')).toBe('light');
    expect(parseReaderSurfaceTheme('sepia')).toBe('sepia');
    expect(parseReaderSurfaceTheme('high-contrast')).toBe('high-contrast');
    expect(parseReaderSurfaceTheme('solarized')).toBe('dark');
    expect(parseReaderSurfaceTheme(null)).toBe('dark');
    expect(parseReaderHideImages(true)).toBe(true);
    expect(parseReaderHideImages(false)).toBe(false);
    expect(parseReaderHideImages('true')).toBe(false);
    expect(parseReaderHideImages(1)).toBe(false);
    expect(parseReaderHideImages(null)).toBe(false);
    expect(parseReaderHideImages(undefined)).toBe(false);
    expect(parseReaderParagraphFocus(true)).toBe(true);
    expect(parseReaderParagraphFocus(false)).toBe(false);
    expect(parseReaderParagraphFocus('true')).toBe(false);
    expect(parseReaderParagraphFocus(1)).toBe(false);
    expect(parseReaderParagraphFocus(null)).toBe(false);
    expect(parseReaderParagraphFocus(undefined)).toBe(false);
    expect(DEFAULT_READER_TYPOGRAPHY.paragraphFocus).toBe(false);
    expect(parseReaderProgressIndicator('time-left')).toBe('time-left');
    expect(parseReaderProgressIndicator('percent')).toBe('percent');
    expect(parseReaderProgressIndicator('hidden')).toBe('hidden');
    expect(parseReaderProgressIndicator('compact')).toBe('time-left');
    expect(parseReaderProgressIndicator(null)).toBe('time-left');
    expect(parseReaderProgressIndicator(undefined)).toBe('time-left');
    expect(DEFAULT_READER_TYPOGRAPHY.progressIndicator).toBe('time-left');
    expect(cycleReaderProgressIndicator('time-left')).toBe('percent');
    expect(cycleReaderProgressIndicator('percent')).toBe('hidden');
    expect(cycleReaderProgressIndicator('hidden')).toBe('time-left');
    expect(
      READER_PROGRESS_INDICATOR_OPTIONS.map((option) => option.value),
    ).toEqual(['time-left', 'percent', 'hidden']);
    expect(READER_SURFACE_THEME_OPTIONS.map((option) => option.value)).toEqual([
      'dark',
      'light',
      'sepia',
      'high-contrast',
    ]);
  });

  it('resolves CSS custom properties for presets', () => {
    const vars = resolveReaderTypographyCssVars({
      fontScale: 1.2,
      fontFamily: 'serif',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'sepia',
      hideImages: false,
      paragraphFocus: false,
      progressIndicator: 'time-left',
    });

    expect(vars['--reader-font-scale']).toBe('1.2');
    expect(vars['--reader-font-family']).toContain('Georgia');
    expect(vars['--reader-line-height']).toBe('2');
    expect(vars['--reader-max-width']).toBe('40rem');
  });

  it('migrates legacy feed-me-maybe:reader-scale when structured preferences are absent', () => {
    const storage = createMemoryStorage();
    storage.setItem(LEGACY_READER_SCALE_STORAGE_KEY, '1.2');
    vi.stubGlobal('localStorage', storage);

    expect(readReaderTypography()).toEqual({
      fontScale: 1.2,
      fontFamily: 'sans',
      lineSpacing: 'default',
      columnWidth: 'wide',
      surfaceTheme: 'dark',
      hideImages: false,
      paragraphFocus: false,
      progressIndicator: 'time-left',
    });

    // Out-of-range legacy scale is clamped cleanly
    storage.setItem(LEGACY_READER_SCALE_STORAGE_KEY, '2.0');
    expect(readReaderTypography().fontScale).toBe(MAX_FONT_SCALE);

    // Invalid legacy value falls back to default without mutating storage
    storage.setItem(LEGACY_READER_SCALE_STORAGE_KEY, 'lg');
    expect(readReaderTypography()).toEqual(DEFAULT_READER_TYPOGRAPHY);
    expect(storage.getItem(LEGACY_READER_SCALE_STORAGE_KEY)).toBe('lg');
  });

  it('defaults surfaceTheme to dark when reading legacy structured records without surfaceTheme or with invalid values', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    storage.setItem(
      READER_TYPOGRAPHY_STORAGE_KEY,
      JSON.stringify({
        fontScale: 1.15,
        fontFamily: 'serif',
        lineSpacing: 'relaxed',
        columnWidth: 'medium',
      }),
    );
    expect(readReaderTypography()).toEqual({
      fontScale: 1.15,
      fontFamily: 'serif',
      lineSpacing: 'relaxed',
      columnWidth: 'medium',
      surfaceTheme: 'dark',
      hideImages: false,
      paragraphFocus: false,
      progressIndicator: 'time-left',
    });

    storage.setItem(
      READER_TYPOGRAPHY_STORAGE_KEY,
      JSON.stringify({
        fontScale: 1.0,
        fontFamily: 'sans',
        lineSpacing: 'default',
        columnWidth: 'wide',
        surfaceTheme: 'invalid-theme',
        hideImages: 'yes',
        paragraphFocus: 'yes',
        progressIndicator: 'unknown-mode',
      }),
    );
    expect(readReaderTypography()).toEqual(DEFAULT_READER_TYPOGRAPHY);
  });

  it('persists structured preferences, mirrors legacy reader-scale, and resets cleanly', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchSpy = vi.fn();
    vi.stubGlobal('window', { dispatchEvent: dispatchSpy });

    const written = writeReaderTypography({
      fontScale: 1.3,
      fontFamily: 'serif',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'sepia',
      hideImages: true,
      paragraphFocus: true,
      progressIndicator: 'percent',
    });

    expect(written).toEqual({
      fontScale: 1.3,
      fontFamily: 'serif',
      lineSpacing: 'relaxed',
      columnWidth: 'narrow',
      surfaceTheme: 'sepia',
      hideImages: true,
      paragraphFocus: true,
      progressIndicator: 'percent',
    });
    expect(isDefaultReaderTypography(written)).toBe(false);
    expect(
      isDefaultReaderTypography({
        ...DEFAULT_READER_TYPOGRAPHY,
        surfaceTheme: 'light',
      }),
    ).toBe(false);
    expect(
      isDefaultReaderTypography({
        ...DEFAULT_READER_TYPOGRAPHY,
        hideImages: true,
      }),
    ).toBe(false);
    expect(
      isDefaultReaderTypography({
        ...DEFAULT_READER_TYPOGRAPHY,
        paragraphFocus: true,
      }),
    ).toBe(false);
    expect(
      isDefaultReaderTypography({
        ...DEFAULT_READER_TYPOGRAPHY,
        progressIndicator: 'hidden',
      }),
    ).toBe(false);
    expect(storage.getItem(LEGACY_READER_SCALE_STORAGE_KEY)).toBe('1.3');
    expect(
      JSON.parse(storage.getItem(READER_TYPOGRAPHY_STORAGE_KEY) ?? '{}'),
    ).toEqual(written);
    expect(readReaderTypography()).toEqual(written);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    const reset = resetReaderTypography();
    expect(reset).toEqual(DEFAULT_READER_TYPOGRAPHY);
    expect(reset.surfaceTheme).toBe('dark');
    expect(reset.hideImages).toBe(false);
    expect(reset.paragraphFocus).toBe(false);
    expect(reset.progressIndicator).toBe('time-left');
    expect(isDefaultReaderTypography(reset)).toBe(true);
    expect(storage.getItem(LEGACY_READER_SCALE_STORAGE_KEY)).toBe('1');
  });

  it('falls back gracefully when localStorage is unavailable or throws', () => {
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    });

    expect(readReaderTypography()).toEqual(DEFAULT_READER_TYPOGRAPHY);
    expect(
      writeReaderTypography({
        fontScale: 1.1,
        fontFamily: 'mono',
        lineSpacing: 'compact',
        columnWidth: 'medium',
        surfaceTheme: 'high-contrast',
        hideImages: true,
        paragraphFocus: true,
        progressIndicator: 'hidden',
      }),
    ).toEqual({
      fontScale: 1.1,
      fontFamily: 'mono',
      lineSpacing: 'compact',
      columnWidth: 'medium',
      surfaceTheme: 'high-contrast',
      hideImages: true,
      paragraphFocus: true,
      progressIndicator: 'hidden',
    });
  });

  it('recognizes typography storage and custom events', () => {
    expect(
      isReaderTypographyStorageEvent(
        new Event(READER_TYPOGRAPHY_CHANGED_EVENT),
      ),
    ).toBe(true);
    expect(
      isReaderTypographyStorageEvent({
        type: 'storage',
        key: READER_TYPOGRAPHY_STORAGE_KEY,
      } as StorageEvent),
    ).toBe(true);
    expect(
      isReaderTypographyStorageEvent({
        type: 'storage',
        key: LEGACY_READER_SCALE_STORAGE_KEY,
      } as StorageEvent),
    ).toBe(true);
    expect(
      isReaderTypographyStorageEvent({
        type: 'storage',
        key: null,
      } as StorageEvent),
    ).toBe(true);
    expect(
      isReaderTypographyStorageEvent({
        type: 'storage',
        key: 'unrelated-key',
      } as StorageEvent),
    ).toBe(false);
  });
});
