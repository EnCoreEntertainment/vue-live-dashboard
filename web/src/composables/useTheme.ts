import { ref } from 'vue';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'live-dashboard-theme';

function readInitialTheme(): Theme {
  if (typeof window === 'undefined') return 'light';
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // localStorage may be unavailable (private mode / sandbox)
  }
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function useTheme() {
  const theme = ref<Theme>(readInitialTheme());

  const apply = (): void => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = theme.value;
    }
  };

  const persist = (): void => {
    try {
      window.localStorage.setItem(STORAGE_KEY, theme.value);
    } catch {
      // ignore storage errors
    }
  };

  const setTheme = (next: Theme): void => {
    theme.value = next;
    apply();
    persist();
  };

  const toggleTheme = (): void => {
    setTheme(theme.value === 'dark' ? 'light' : 'dark');
  };

  apply();

  return { theme, setTheme, toggleTheme };
}
