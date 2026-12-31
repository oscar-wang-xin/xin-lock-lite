// Preset fonts: 10 fixed presets (7 Chinese + 3 English), no local font enumeration.
// Font presets and labels.

export const FONTS = {
  serif: '"Songti SC","Noto Serif SC","Source Han Serif SC","STSong","SimSun",serif',
  sans: '"Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif',
  kai: '"KaiTi","STKaiti","Kaiti SC","KaiTi_GB2312","FangSong",serif',
  fangsong: '"FangSong","STFangsong","FangSong_GB2312","Songti SC",serif',
  hei: '"SimHei","STHeiti","Heiti SC","Microsoft YaHei",sans-serif',
  lisu: '"LiSu","STLiti","Baoli SC",serif',
  youyuan: '"YouYuan","STYuanti","Yuanti SC",sans-serif',
  georgia: 'Georgia,"Times New Roman","SimSun",serif',
  segoeui: '"Segoe UI",Arial,"Microsoft YaHei",sans-serif',
  consolas: 'Consolas,"Courier New","Microsoft YaHei",monospace',
} as const;

export type FontId = keyof typeof FONTS;
export type FontGroup = 'zh' | 'en';

export interface FontGroupDef {
  group: FontGroup;
  labelZh: string;
  labelEn: string;
  ids: FontId[];
}

export const FONT_GROUPS: FontGroupDef[] = [
  { group: 'zh', labelZh: '中文字体 · 7 款', labelEn: 'Chinese fonts · 7', ids: ['serif', 'sans', 'kai', 'fangsong', 'hei', 'lisu', 'youyuan'] },
  { group: 'en', labelZh: '英文字体 · 3 款', labelEn: 'English fonts · 3', ids: ['georgia', 'segoeui', 'consolas'] },
];

export const FONT_LABELS: Record<FontId, string> = {
  serif: '宋体（默认）',
  sans: '微软雅黑',
  kai: '楷体',
  fangsong: '仿宋',
  hei: '黑体',
  lisu: '隶书',
  youyuan: '幼圆',
  georgia: 'Georgia',
  segoeui: 'Segoe UI',
  consolas: 'Consolas',
};

// English labels for the Chinese presets.
export const FONT_LABELS_EN: Record<FontId, string> = {
  serif: 'SimSun (default)',
  sans: 'Microsoft YaHei',
  kai: 'KaiTi',
  fangsong: 'FangSong',
  hei: 'SimHei',
  lisu: 'LiSu',
  youyuan: 'YouYuan',
  georgia: 'Georgia',
  segoeui: 'Segoe UI',
  consolas: 'Consolas',
};

export interface FontPreset {
  id: FontId;
  labelZh: string;
  labelEn: string;
  group: FontGroup;
  stack: string;
}

export const FONT_LIST: FontPreset[] = FONT_GROUPS.flatMap((g) =>
  g.ids.map((id) => ({
    id,
    labelZh: FONT_LABELS[id],
    labelEn: FONT_LABELS_EN[id],
    group: g.group,
    stack: FONTS[id],
  })),
);

/** Legacy `f:<family>` values / common family names → preset id. */
export const FONT_LEGACY: Record<string, FontId> = {
  SimSun: 'serif',
  NSimSun: 'serif',
  宋体: 'serif',
  STSong: 'serif',
  'Songti SC': 'serif',
  'Noto Serif SC': 'serif',
  'Microsoft YaHei': 'sans',
  'Microsoft YaHei UI': 'sans',
  微软雅黑: 'sans',
  'PingFang SC': 'sans',
  KaiTi: 'kai',
  楷体: 'kai',
  STKaiti: 'kai',
  KaiTi_GB2312: 'kai',
  FangSong: 'fangsong',
  仿宋: 'fangsong',
  STFangsong: 'fangsong',
  SimHei: 'hei',
  黑体: 'hei',
  STHeiti: 'hei',
  'Heiti SC': 'hei',
  LiSu: 'lisu',
  隶书: 'lisu',
  STLiti: 'lisu',
  'Baoli SC': 'lisu',
  YouYuan: 'youyuan',
  幼圆: 'youyuan',
  STYuanti: 'youyuan',
  'Yuanti SC': 'youyuan',
  Georgia: 'georgia',
  'Times New Roman': 'georgia',
  'Segoe UI': 'segoeui',
  Arial: 'segoeui',
  Calibri: 'segoeui',
  Consolas: 'consolas',
  'Courier New': 'consolas',
};

/** Normalize preset id, legacy `f:<family>` value, or raw family name; fallback serif (宋体). */
export function normalizeFontValue(v: unknown): FontId {
  if (typeof v !== 'string') return 'serif';
  if (Object.prototype.hasOwnProperty.call(FONTS, v)) return v as FontId;
  if (v.startsWith('f:')) return FONT_LEGACY[v.slice(2)] || 'serif';
  return FONT_LEGACY[v] || 'serif';
}

export function fontStackOf(v: unknown): string {
  return FONTS[normalizeFontValue(v)];
}

export function fontLabel(id: FontId, lang: 'zh' | 'en' = 'zh'): string {
  return lang === 'en' ? FONT_LABELS_EN[id] : FONT_LABELS[id];
}
