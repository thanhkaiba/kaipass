import { useSyncExternalStore } from 'react';

export type ThemeId = 'minimal' | 'anime-sexy' | 'peaceful' | 'fun';

export interface ThemeDef {
  id: ThemeId;
  label: string;
  note: string;
  bg: string;
  bgs?: string[];
  preview: string;
}

const ANIME_SEXY_BGS = [
  'https://w.wallhaven.cc/full/yj/wallhaven-yjzzlk.jpg',
  'https://konachan.com/image/ab9821d6c0bdea412037093b7bb8308f/Konachan.com%20-%20293226%20animal_ears%20aqua_eyes%20aqua_hair%20boots%20bra%20breasts%20catgirl%20collar%20flowers%20gloves%20long_hair%20panties%20tail%20tattoo%20twintails%20underwear%20vocaloid%20wokada.png',
  'https://konachan.com/image/304739207d642ef76bea6d23f53f37ea/Konachan.com%20-%20162120%20animal_ears%20aqua_eyes%20black_hair%20blush%20book%20catgirl%20couch%20drink%20hood%20long_hair%20naked_shirt%20navel%20no_bra%20open_shirt%20tail%20tamako_market%20thighhighs.jpg',
  'https://konachan.com/image/a6df9c2c6b6de0884911d4d052a96151/Konachan.com%20-%20155193%20ass%20atomix%20barefoot%20bed%20blush%20bow%20breasts%20buneary%20glasses%20long_hair%20nipples%20no_bra%20original%20panties%20paper%20pokemon%20riolu%20shirt%20underwear%20watermark.jpg',
  'https://cdn.donmai.us/original/e3/61/e36105fa2a5e1a6ecc3d80e11c6946aa.jpg',
  'https://cdn.donmai.us/original/38/af/38af72436c553f52390095ac8748d944.jpg',
  'https://files.yande.re/image/704cc30052779e8f6cfe57bc7b8e80d0/yande.re%201237194%20bikini%20breasts%20digital_version%20mignon%20nipples%20panty_pull%20see_through%20swimsuits%20translated%20wet%20wet_clothes.png',
  'https://files.yande.re/image/2c4642ea6d33e909ee4987aa15f64e9d/yande.re%20591931%20ass%20bathing%20breast_hold%20hyoudou_michiru%20jpeg_artifacts%20kasumigaoka_utaha%20katou_megumi%20misaki_kurehito%20naked%20sawamura_spencer_eriri%20wet.jpg',
];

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
    bg: ANIME_SEXY_BGS[0],
    bgs: ANIME_SEXY_BGS,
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
const BG_KEY = 'kaipass.theme-bg-idx';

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

function pickBg(def: ThemeDef): string {
  if (!def.bgs || def.bgs.length <= 1) return def.bg;
  let idx: number;
  try {
    const stored = localStorage.getItem(BG_KEY);
    idx = stored != null ? ((+stored + 1) % def.bgs.length) : Math.floor(Math.random() * def.bgs.length);
    localStorage.setItem(BG_KEY, String(idx));
  } catch {
    idx = Math.floor(Math.random() * def.bgs.length);
  }
  return def.bgs[idx];
}

export function applyTheme(id: ThemeId): void {
  const html = document.documentElement;
  html.setAttribute('data-theme', id);
  const def = THEMES.find(t => t.id === id);
  if (def?.bg) {
    const url = pickBg(def);
    html.style.setProperty('--theme-bg', `url("${url}")`);
  } else {
    html.style.removeProperty('--theme-bg');
  }
}
