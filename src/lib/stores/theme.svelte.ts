import { browser } from '$app/env';

export const THEMES = [
  {
    name: 'cerberus',
    label: 'Cerberus',
    lightThemeColor: '#f8f8fa',
    themeColor: '#121212',
  },
  {
    name: 'catppuccin',
    label: 'Catppuccin',
    lightThemeColor: '#eff1f5',
    themeColor: '#1e1e2e',
  },
  {
    name: 'concord',
    label: 'Concord',
    lightThemeColor: '#f5f6fa',
    themeColor: '#12131a',
  },
  {
    name: 'crimson',
    label: 'Crimson',
    lightThemeColor: '#faf7f7',
    themeColor: '#1a1113',
  },
  {
    name: 'dracula',
    label: 'Dracula',
    lightThemeColor: '#f8f8f2',
    themeColor: '#191a21',
  },
  {
    name: 'fennec',
    label: 'Fennec',
    lightThemeColor: '#faf8f5',
    themeColor: '#171412',
  },
  {
    name: 'hamlindigo',
    label: 'Hamlindigo',
    lightThemeColor: '#f4f5fa',
    themeColor: '#141726',
  },
  {
    name: 'legacy',
    label: 'Legacy',
    lightThemeColor: '#f4f6f9',
    themeColor: '#131720',
  },
  {
    name: 'mint',
    label: 'Mint',
    lightThemeColor: '#f2faf7',
    themeColor: '#101d19',
  },
  {
    name: 'modern',
    label: 'Modern',
    lightThemeColor: '#f4f5fc',
    themeColor: '#1a1d3b',
  },
  {
    name: 'mona',
    label: 'Mona',
    lightThemeColor: '#faf7f5',
    themeColor: '#1a1514',
  },
  {
    name: 'nosh',
    label: 'Nosh',
    lightThemeColor: '#faf7f2',
    themeColor: '#1a1612',
  },
  {
    name: 'nouveau',
    label: 'Nouveau',
    lightThemeColor: '#f7f5fa',
    themeColor: '#17141f',
  },
  {
    name: 'pine',
    label: 'Pine',
    lightThemeColor: '#f4f7f2',
    themeColor: '#151a13',
  },
  {
    name: 'reign',
    label: 'Reign',
    lightThemeColor: '#f8f6f2',
    themeColor: '#191612',
  },
  {
    name: 'rocket',
    label: 'Rocket',
    lightThemeColor: '#f4f6f9',
    themeColor: '#12171f',
  },
  {
    name: 'rose',
    label: 'Rose',
    lightThemeColor: '#faf5f7',
    themeColor: '#1f191d',
  },
  {
    name: 'rosepine',
    label: 'Rosé Pine',
    lightThemeColor: '#faf4ed',
    themeColor: '#191724',
  },
  {
    name: 'sahara',
    label: 'Sahara',
    lightThemeColor: '#faf6ee',
    themeColor: '#1c1710',
  },
  {
    name: 'seafoam',
    label: 'Seafoam',
    lightThemeColor: '#f2f9f8',
    themeColor: '#13262e',
  },
  {
    name: 'terminus',
    label: 'Terminus',
    lightThemeColor: '#f5f5f5',
    themeColor: '#0f0f10',
  },
  {
    name: 'vintage',
    label: 'Vintage',
    lightThemeColor: '#f8f4ec',
    themeColor: '#1b1713',
  },
  {
    name: 'vox',
    label: 'Vox',
    lightThemeColor: '#f6f5fa',
    themeColor: '#16141f',
  },
  {
    name: 'wintry',
    label: 'Wintry',
    lightThemeColor: '#f3f7fb',
    themeColor: '#101926',
  },
] as const;

export const COLOR_MODES = ['system', 'light', 'dark'] as const;
export type ColorModePreference = (typeof COLOR_MODES)[number];
export type ResolvedColorMode = 'light' | 'dark';

export type ThemeOption = (typeof THEMES)[number];
export type ThemeName = ThemeOption['name'];

const DEFAULT_THEME: ThemeOption = THEMES[0];
const COLOR_MODE_STORAGE_KEY = 'color-mode';

export function resolveThemeOption(
  candidate: string | null | undefined,
): ThemeOption {
  return THEMES.find((theme) => theme.name === candidate) ?? DEFAULT_THEME;
}

export function resolveColorModePreference(
  candidate: string | null | undefined,
): ColorModePreference {
  if (candidate === 'light' || candidate === 'dark' || candidate === 'system') {
    return candidate;
  }
  return 'system';
}

function getSystemColorMode(): ResolvedColorMode {
  if (
    !browser ||
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return 'dark';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';
}

function resolveEffectiveMode(
  preference: ColorModePreference,
): ResolvedColorMode {
  return preference === 'system' ? getSystemColorMode() : preference;
}

function readStoredTheme(): ThemeName {
  if (!browser) return DEFAULT_THEME.name;
  try {
    return resolveThemeOption(localStorage.getItem('theme')).name;
  } catch {
    return DEFAULT_THEME.name;
  }
}

function readStoredColorMode(): ColorModePreference {
  if (!browser) return 'system';
  try {
    return resolveColorModePreference(
      localStorage.getItem(COLOR_MODE_STORAGE_KEY),
    );
  } catch {
    return 'system';
  }
}

function syncDocumentTheme(
  option: ThemeOption,
  resolvedMode: ResolvedColorMode,
): void {
  if (!browser || typeof document === 'undefined') return;
  document.documentElement?.setAttribute('data-theme', option.name);
  document.documentElement?.setAttribute('data-mode', resolvedMode);
  const color =
    resolvedMode === 'light' ? option.lightThemeColor : option.themeColor;
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute('content', color);
  } else if (document.head && typeof document.createElement === 'function') {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', color);
    document.head.appendChild(meta);
  }
}

class ThemeStore {
  current = $state<ThemeName>(readStoredTheme());
  mode = $state<ColorModePreference>(readStoredColorMode());
  resolvedMode = $state<ResolvedColorMode>(
    resolveEffectiveMode(readStoredColorMode()),
  );

  constructor() {
    if (browser) {
      this.resolvedMode = resolveEffectiveMode(this.mode);
      syncDocumentTheme(resolveThemeOption(this.current), this.resolvedMode);
      if (
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function'
      ) {
        const media = window.matchMedia('(prefers-color-scheme: dark)');
        const onMediaChange = () => {
          if (this.mode !== 'system') return;
          this.resolvedMode = media.matches ? 'dark' : 'light';
          syncDocumentTheme(
            resolveThemeOption(this.current),
            this.resolvedMode,
          );
        };
        media.addEventListener?.('change', onMediaChange);
      }
      if (
        typeof window !== 'undefined' &&
        typeof window.addEventListener === 'function'
      ) {
        window.addEventListener('storage', (event: StorageEvent) => {
          if (
            event.key !== 'theme' &&
            event.key !== COLOR_MODE_STORAGE_KEY &&
            event.key !== null
          ) {
            return;
          }
          if (event.key === 'theme' || event.key === null) {
            const nextOption =
              event.key === 'theme'
                ? resolveThemeOption(event.newValue)
                : resolveThemeOption(readStoredTheme());
            this.current = nextOption.name;
          }
          if (event.key === COLOR_MODE_STORAGE_KEY || event.key === null) {
            const nextMode =
              event.key === COLOR_MODE_STORAGE_KEY
                ? resolveColorModePreference(event.newValue)
                : readStoredColorMode();
            this.mode = nextMode;
            this.resolvedMode = resolveEffectiveMode(nextMode);
          }
          syncDocumentTheme(
            resolveThemeOption(this.current),
            this.resolvedMode,
          );
        });
      }
    }
  }

  set(newTheme: string) {
    const option = resolveThemeOption(newTheme);
    this.current = option.name;
    if (browser) {
      try {
        localStorage.setItem('theme', option.name);
      } catch {
        // Storage can be blocked in private browsing or sandboxed contexts.
      }
      syncDocumentTheme(option, this.resolvedMode);
    }
  }

  setMode(nextMode: ColorModePreference) {
    const preference = resolveColorModePreference(nextMode);
    this.mode = preference;
    this.resolvedMode = resolveEffectiveMode(preference);
    if (browser) {
      try {
        localStorage.setItem(COLOR_MODE_STORAGE_KEY, preference);
      } catch {
        // Storage can be blocked in private browsing or sandboxed contexts.
      }
      syncDocumentTheme(resolveThemeOption(this.current), this.resolvedMode);
    }
  }

  toggleMode() {
    this.setMode(this.resolvedMode === 'dark' ? 'light' : 'dark');
  }
}

export const themeStore = new ThemeStore();
