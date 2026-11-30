import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark';

interface ThemeState {
  theme: ThemeMode;
  initialize: () => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
}

const STORAGE_KEY = 'originos-theme-mode';
const THEME_TRANSITION_CLASS = 'theme-transition';
const THEME_TRANSITION_DURATION_MS = 860;
const THEME_SURFACE_SWAP_DELAY_MS = 340;

let transitionTimer: number | undefined;
let themeApplyTimer: number | undefined;

function commitTheme(root: HTMLElement, theme: ThemeMode): void {
  root.classList.remove('light', 'dark');
  root.classList.add(theme);
  root.style.colorScheme = theme;
}

function applyTheme(theme: ThemeMode, animate = false): void {
  if (typeof document === 'undefined') {
    return;
  }

  const root = document.documentElement;
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  if (animate && !reduceMotion) {
    // Remove and re-add the class so a quick second toggle restarts the
    // specular sweep instead of inheriting the previous animation frame.
    root.classList.remove(THEME_TRANSITION_CLASS);
    void root.offsetWidth;
    root.classList.add(THEME_TRANSITION_CLASS);
    if (transitionTimer) {
      window.clearTimeout(transitionTimer);
    }
    if (themeApplyTimer) {
      window.clearTimeout(themeApplyTimer);
    }
    themeApplyTimer = window.setTimeout(() => {
      commitTheme(root, theme);
      themeApplyTimer = undefined;
    }, THEME_SURFACE_SWAP_DELAY_MS);
    transitionTimer = window.setTimeout(() => {
      root.classList.remove(THEME_TRANSITION_CLASS);
      transitionTimer = undefined;
    }, THEME_TRANSITION_DURATION_MS);
    return;
  }

  if (themeApplyTimer) {
    window.clearTimeout(themeApplyTimer);
    themeApplyTimer = undefined;
  }
  commitTheme(root, theme);
}

function readStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') {
    return 'light';
  }
  return window.localStorage.getItem(STORAGE_KEY) === 'dark' ? 'dark' : 'light';
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: 'light',
  initialize: (): void => {
    const theme = readStoredTheme();
    applyTheme(theme);
    set({ theme });
  },
  setTheme: (theme): void => {
    applyTheme(theme, true);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY, theme);
    }
    set({ theme });
  },
  toggleTheme: (): void => {
    get().setTheme(get().theme === 'light' ? 'dark' : 'light');
  },
}));
