import { browser } from '$app/env';

export const THEMES = [
  { name: 'cerberus', label: 'Cerberus', themeColor: '#121212' },
  { name: 'modern', label: 'Modern', themeColor: '#292e6e' },
  { name: 'catppuccin', label: 'Catppuccin', themeColor: '#1e1e2e' },
  { name: 'rose', label: 'Rose', themeColor: '#252228' },
  { name: 'pine', label: 'Pine', themeColor: '#1d2218' },
  { name: 'seafoam', label: 'Seafoam', themeColor: '#1f4052' },
] as const;

export type ThemeOption = (typeof THEMES)[number];
export type ThemeName = ThemeOption['name'];

const DEFAULT_THEME: ThemeOption = THEMES[0];

export function resolveThemeOption(
  candidate: string | null | undefined,
): ThemeOption {
  return THEMES.find((theme) => theme.name === candidate) ?? DEFAULT_THEME;
}

function readStoredTheme(): ThemeName {
  if (!browser) return DEFAULT_THEME.name;
  try {
    return resolveThemeOption(localStorage.getItem('theme')).name;
  } catch {
    return DEFAULT_THEME.name;
  }
}

function syncDocumentTheme(option: ThemeOption): void {
  if (!browser || typeof document === 'undefined') return;
  document.documentElement?.setAttribute('data-theme', option.name);
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute('content', option.themeColor);
  } else if (document.head && typeof document.createElement === 'function') {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', option.themeColor);
    document.head.appendChild(meta);
  }
}

class ThemeStore {
  current = $state<ThemeName>(readStoredTheme());

  constructor() {
    if (browser) {
      syncDocumentTheme(resolveThemeOption(this.current));
      if (
        typeof window !== 'undefined' &&
        typeof window.addEventListener === 'function'
      ) {
        window.addEventListener('storage', (event: StorageEvent) => {
          if (event.key !== 'theme' && event.key !== null) return;
          const nextOption =
            event.key === 'theme'
              ? resolveThemeOption(event.newValue)
              : resolveThemeOption(readStoredTheme());
          this.current = nextOption.name;
          syncDocumentTheme(nextOption);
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
      syncDocumentTheme(option);
    }
  }
}

export const themeStore = new ThemeStore();
