// Theme palette data.
//
// xin-lock-lite: two templates only — light (宣纸 xuan + light window chrome)
// and dark (夜墨 ye + dark window chrome). Internal theme/tone fields are kept
// (xuan/light, ye/dark) for config compatibility.
import { en } from '../i18n/en.ts';

export type Tone = 'light' | 'dark';

export interface ThemeInk {
  /** Chinese label, e.g. 墨黑 */
  name: string;
  color: string;
}

export interface ThemeColors {
  name: string;
  sub: string;
  /** true only for 夜墨 (dark paper); unrelated to the window-tone setting */
  dark: boolean;
  board: string;
  glow1: string;
  glow2: string;
  frame1: string;
  frame2: string;
  onFrame: string;
  paper: string;
  paper2: string;
  paper3: string;
  status: string;
  line: string;
  rule: string;
  ink: string;
  muted: string;
  faint: string;
  oldInk: string;
  tag: string;
  seal: string;
  sealDeep: string;
  gold: string;
  jade: string;
  mark: string;
  markOld: string;
  badgeBg: string;
  badgeInk: string;
  watermark: string;
  wmAlpha: number;
  dot: string;
  /** light window chrome (title bar + drawer) */
  lf1: string;
  lf2: string;
  lfInk: string;
  inks: [ThemeInk, ThemeInk, ThemeInk, ThemeInk];
}

export const THEME_ORDER = ['xuan', 'ye'] as const;

export type ThemeId = (typeof THEME_ORDER)[number];

export const THEMES: Record<ThemeId, ThemeColors> = {
  xuan: {
    name: '宣纸',
    sub: '墨松 · 朱砂',
    dark: false,
    board: '#14211C',
    glow1: '#466253',
    glow2: '#2B4037',
    frame1: '#23352D',
    frame2: '#1A2822',
    onFrame: '#EEE5D2',
    paper: '#F5F0E5',
    paper2: '#ECE4D4',
    paper3: '#F0E9DC',
    status: '#EEE7D9',
    line: '#D6CBB7',
    rule: '#7A7162',
    ink: '#24211C',
    muted: '#5F5749',
    faint: '#7E7462',
    oldInk: '#797062',
    tag: '#6A604F',
    seal: '#A33A2B',
    sealDeep: '#8B3023',
    gold: '#B08A4A',
    jade: '#3F6B55',
    mark: '#F1D88E',
    markOld: '#E6D9B6',
    badgeBg: '#EBD28E',
    badgeInk: '#51411F',
    watermark: '#A33A2B',
    wmAlpha: 0.05,
    dot: 'rgba(88,72,46,.055)',
    lf1: '#E8F0EC',
    lf2: '#D6E3DD',
    lfInk: '#24211C',
    inks: [
      { name: '墨黑', color: '#24211C' },
      { name: '墨松', color: '#1D2B26' },
      { name: '茶褐', color: '#5A4635' },
      { name: '朱砂', color: '#8B3023' },
    ],
  },
  ye: {
    name: '夜墨',
    sub: '灯下 · 深色',
    dark: true,
    board: '#0B110F',
    glow1: '#344E44',
    glow2: '#1E2D28',
    frame1: '#161F1B',
    frame2: '#101714',
    onFrame: '#E9E1CE',
    paper: '#1D2521',
    paper2: '#161D1A',
    paper3: '#1A221E',
    status: '#141B18',
    line: '#33413A',
    rule: '#D2C4A6',
    ink: '#E8DFCB',
    muted: '#A79C88',
    faint: '#8A8172',
    oldInk: '#9A9282',
    tag: '#B3A791',
    seal: '#BE4234',
    sealDeep: '#D77664',
    gold: '#C8A15E',
    jade: '#6FA98B',
    mark: '#5A4A28',
    markOld: '#3B3320',
    badgeBg: '#5E4C28',
    badgeInk: '#F3E7CC',
    watermark: '#C4473A',
    wmAlpha: 0.09,
    dot: 'rgba(232,223,203,.035)',
    lf1: '#E9EFEC',
    lf2: '#D7E2DD',
    lfInk: '#1C2823',
    inks: [
      { name: '象牙', color: '#E8DFCB' },
      { name: '月白', color: '#C9D6D0' },
      { name: '旧金', color: '#D3B47B' },
      { name: '朱砂', color: '#E08575' },
    ],
  },
};

/** Resolve a raw config theme id; unknown ids fall back to 宣纸 (xuan). */
export function getTheme(id: string | null | undefined): ThemeColors {
  return THEMES[id as ThemeId] || THEMES.xuan;
}

export function isThemeId(id: unknown): id is ThemeId {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(THEMES, id);
}

export interface ThemeInkListEntry extends ThemeInk {
  nameEn: string;
}

/** One template entry. */
export interface ThemeListEntry {
  id: ThemeId;
  name: string;
  nameEn: string;
  sub: string;
  subEn: string;
  /** paper tone convenience: 'dark' only for 夜墨 */
  tone: Tone;
  dark: boolean;
  inks: ThemeInkListEntry[];
  lf1: string;
  lf2: string;
  lfInk: string;
  frame1: string;
  frame2: string;
  onFrame: string;
}

function enOf(zhText: string): string {
  return en[zhText] || zhText;
}

export const THEME_LIST: ReadonlyArray<ThemeListEntry> = THEME_ORDER.map((id) => {
  const t = THEMES[id];
  return {
    id,
    name: t.name,
    nameEn: enOf(t.name),
    sub: t.sub,
    subEn: enOf(t.sub),
    tone: t.dark ? 'dark' : 'light',
    dark: t.dark,
    inks: t.inks.map((ink) => ({ ...ink, nameEn: enOf(ink.name) })),
    lf1: t.lf1,
    lf2: t.lf2,
    lfInk: t.lfInk,
    frame1: t.frame1,
    frame2: t.frame2,
    onFrame: t.onFrame,
  };
});

/** The two templates: xuan:light and ye:dark. */
export interface ThemeVariant {
  key: string;
  id: ThemeId;
  /** window tone (title bar + drawer chrome only) */
  tone: Tone;
  name: string;
  nameEn: string;
  sub: string;
  subEn: string;
  dark: boolean;
  inks: ThemeInkListEntry[];
}

export const THEME_VARIANTS: ReadonlyArray<ThemeVariant> = [
  { id: 'xuan' as const, tone: 'light' as const },
  { id: 'ye' as const, tone: 'dark' as const },
].map(({ id, tone }) => {
  const t = THEME_LIST.find((x) => x.id === id)!;
  return {
    key: `${id}:${tone}`,
    id,
    tone,
    name: t.name,
    nameEn: t.nameEn,
    sub: t.sub,
    subEn: t.subEn,
    dark: t.dark,
    inks: t.inks,
  };
});
