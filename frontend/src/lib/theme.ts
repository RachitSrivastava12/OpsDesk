export type Theme = 'dark' | 'light';
const KEY = 'opsdesk.theme';

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function applyStoredTheme() {
  const stored = localStorage.getItem(KEY);
  document.documentElement.dataset.theme = stored === 'light' ? 'light' : 'dark';
}

export function setTheme(theme: Theme) {
  localStorage.setItem(KEY, theme);
  document.documentElement.dataset.theme = theme;
  window.dispatchEvent(new Event('opsdesk:theme'));
}
