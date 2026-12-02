import { useSyncExternalStore } from 'react';

export type ThemeId = 'minimal' | 'anime-sexy' | 'peaceful' | 'fun';

export interface ThemeDef {
  id: ThemeId;
  label: string;
  note: string;
  bg: string;
  preview: string;
}

export const THEMES: ThemeDef[] = [
  {
    id: 'minimal',
    label: 'Tối giản',
    note: 'Gọn gàng, không hình nền',
    bg: '',
    preview: 'linear-gradient(135deg, #e8edf5 0%, #f4f6fb 100%)',
  },
  {
    id: 'anime-sexy',
    label: 'Anime Sexy',
    note: 'Nóng bỏng, phong cách anime',
    bg: 'https://w.wallhaven.cc/full/yj/wallhaven-yjzzlk.jpg',
    preview: 'linear-gradient(135deg, #2d1b3d 0%, #e91e63 100%)',
  },
  {
    id: 'peaceful',
    label: 'Yên bình',
    note: 'Thiên nhiên, nhẹ nhàng',
    bg: 'https://images.unsplash.com/photo-1506744038136-46273834b3fb?auto=format&fit=crop&w=1920&q=80',
    preview: 'linear-gradient(135deg, #e0f2f1 0%, #c8e6c9 100%)',
  },
  {
    id: 'fun',
    label: 'Omoshiroi',
    note: 'Rực rỡ, vui nhộn',
    bg: 'https://images.unsplash.com/photo-1782069243619-ed7c9dd3eb05?auto=format&fit=crop&w=1920&q=80',
    preview: 'linear-gradient(135deg, #e1bee7 0%, #ffccbc 100%)',
  },
];

const KEY = 'kaipass.theme';

let current: ThemeId = 'minimal';
try { current = (localStorage.getItem(KEY) as ThemeId) || 'minimal'; } catch {}

const listeners = new Set<() => void>();

export function getTheme(): ThemeId { return current; }

export function setTheme(id: ThemeId): void {
  current = id;
  try { localStorage.setItem(KEY, id); } catch {}
  applyTheme(id);
  listeners.forEach(cb => cb());
}

export function useTheme(): ThemeId {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => current,
  );
}

export function applyTheme(id: ThemeId): void {
  const html = document.documentElement;
  html.setAttribute('data-theme', id);
  const def = THEMES.find(t => t.id === id);
  if (def?.bg) {
    html.style.setProperty('--theme-bg', `url("${def.bg}")`);
  } else {
    html.style.removeProperty('--theme-bg');
  }
}
