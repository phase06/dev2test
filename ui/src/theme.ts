import { useSyncExternalStore } from 'react';

export const THEMES = [
  { id: 'crew', name: 'Crew', note: 'Warm paper and rounded corners. The default.' },
  { id: 'pixel', name: 'Agent Desktop', note: 'Pixel-art desktop: square edges, hard shadows, lime and magenta.' },
] as const;
export const MODES = [
  { id: 'system', name: 'System' },
  { id: 'light', name: 'Light' },
  { id: 'dark', name: 'Dark' },
] as const;
export type ThemeId = (typeof THEMES)[number]['id'];
export type Mode = (typeof MODES)[number]['id'];
export type ThemePref = { theme: ThemeId; mode: Mode };

const KEY = 'crew.theme';
const dark = matchMedia('(prefers-color-scheme: dark)');
let applied: ThemePref = { theme: 'crew', mode: 'system' };
const listeners = new Set<() => void>();

export function readPref(): ThemePref {
  let raw: any = null;
  try { raw = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { /* private mode or bad JSON */ }
  return {
    theme: THEMES.find((t) => t.id === raw?.theme)?.id ?? 'crew',
    mode: MODES.find((m) => m.id === raw?.mode)?.id ?? 'system',
  };
}

const resolveMode = (mode: Mode, systemDark = dark.matches) => (mode === 'system' ? (systemDark ? 'dark' : 'light') : mode);

export function applyTheme(pref: ThemePref) {
  applied = pref;
  document.documentElement.dataset.theme = pref.theme;
  document.documentElement.dataset.mode = resolveMode(pref.mode);
  listeners.forEach((l) => l());
}
const onApply = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
export const useThemeId = () => useSyncExternalStore(onApply, () => applied.theme);
dark.addEventListener('change', () => applyTheme(applied));
const onSystemChange = (cb: () => void) => {
  dark.addEventListener('change', cb);
  return () => dark.removeEventListener('change', cb);
};

export function useTheme() {
  const pref = useSyncExternalStore(onApply, () => applied);
  const systemDark = useSyncExternalStore(onSystemChange, () => dark.matches);
  const set = (next: ThemePref) => {
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode */ }
    applyTheme(next);
  };
  return [pref, set, resolveMode(pref.mode, systemDark)] as const;
}
