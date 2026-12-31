import { describe, expect, it } from 'vitest';
import {
  FONTS,
  FONT_GROUPS,
  FONT_LABELS,
  FONT_LABELS_EN,
  FONT_LEGACY,
  FONT_LIST,
  normalizeFontValue,
  fontStackOf,
  fontLabel,
} from '../src/features/settings/fonts.ts';

describe('preset fonts (10 = 7 zh + 3 en)', () => {
  it('defines 10 fonts with Chinese labels and legacy aliases', () => {
    expect(Object.keys(FONTS)).toEqual(['serif', 'sans', 'kai', 'fangsong', 'hei', 'lisu', 'youyuan', 'georgia', 'segoeui', 'consolas']);
    expect(FONT_LABELS.serif).toBe('宋体（默认）');
    expect(Object.keys(FONT_LABELS)).toEqual(Object.keys(FONTS));
    expect(Object.keys(FONT_LEGACY).length).toBeGreaterThan(0);
  });

  it('groups 7 zh + 3 en in order', () => {
    expect(FONT_GROUPS).toHaveLength(2);
    expect(FONT_GROUPS[0].group).toBe('zh');
    expect(FONT_GROUPS[0].labelZh).toBe('中文字体 · 7 款');
    expect(FONT_GROUPS[0].ids).toEqual(['serif', 'sans', 'kai', 'fangsong', 'hei', 'lisu', 'youyuan']);
    expect(FONT_GROUPS[1].group).toBe('en');
    expect(FONT_GROUPS[1].labelZh).toBe('英文字体 · 3 款');
    expect(FONT_GROUPS[1].ids).toEqual(['georgia', 'segoeui', 'consolas']);
  });

  it('FONT_LIST exposes id / labelZh / labelEn / group / stack', () => {
    expect(FONT_LIST).toHaveLength(10);
    expect(FONT_LIST.filter((f) => f.group === 'zh')).toHaveLength(7);
    expect(FONT_LIST.filter((f) => f.group === 'en')).toHaveLength(3);
    for (const f of FONT_LIST) {
      expect(f.id in FONTS).toBe(true);
      expect(f.stack).toBe(FONTS[f.id]);
      expect(f.labelZh).toBe(FONT_LABELS[f.id]);
      expect(f.labelZh.length).toBeGreaterThan(0);
      expect(f.labelEn.length).toBeGreaterThan(0);
    }
    for (const id of ['serif', 'sans', 'kai', 'fangsong', 'hei', 'lisu', 'youyuan'] as const) {
      expect(FONT_LABELS_EN[id].length).toBeGreaterThan(0);
    }
    expect(FONT_LABELS_EN.georgia).toBe('Georgia');
    expect(FONT_LABELS_EN.segoeui).toBe('Segoe UI');
    expect(FONT_LABELS_EN.consolas).toBe('Consolas');
    expect(fontLabel('serif', 'zh')).toBe('宋体（默认）');
    expect(fontLabel('serif', 'en')).toBe('SimSun (default)');
  });

  it('normalizes preset ids, legacy f: values, family names, and falls back to serif', () => {
    expect(normalizeFontValue('serif')).toBe('serif');
    expect(normalizeFontValue('kai')).toBe('kai');
    expect(normalizeFontValue('f:SimSun')).toBe('serif');
    expect(normalizeFontValue('f:宋体')).toBe('serif');
    expect(normalizeFontValue('f:KaiTi')).toBe('kai');
    expect(normalizeFontValue('f:FangSong')).toBe('fangsong');
    expect(normalizeFontValue('f:STHeiti')).toBe('hei');
    expect(normalizeFontValue('f:LiSu')).toBe('lisu');
    expect(normalizeFontValue('f:YouYuan')).toBe('youyuan');
    expect(normalizeFontValue('f:Georgia')).toBe('georgia');
    expect(normalizeFontValue('f:Arial')).toBe('segoeui');
    expect(normalizeFontValue('f:Consolas')).toBe('consolas');
    expect(normalizeFontValue('Georgia')).toBe('georgia');
    expect(normalizeFontValue('Times New Roman')).toBe('georgia');
    expect(normalizeFontValue('Microsoft YaHei')).toBe('sans');
    expect(normalizeFontValue('f:NotARealFont')).toBe('serif');
    expect(normalizeFontValue('SomeUnknownFamily')).toBe('serif');
    expect(normalizeFontValue('')).toBe('serif');
    expect(normalizeFontValue(undefined)).toBe('serif');
    expect(normalizeFontValue(null)).toBe('serif');
    expect(normalizeFontValue(42)).toBe('serif');
  });

  it('fontStackOf returns the exact stack for normalized values', () => {
    expect(fontStackOf('serif')).toBe(FONTS.serif);
    expect(fontStackOf('f:KaiTi')).toBe(FONTS.kai);
    expect(fontStackOf('unknown')).toBe(FONTS.serif);
    expect(FONTS.serif).toContain('Songti SC');
    expect(FONTS.serif).toContain('SimSun');
    expect(FONTS.serif.endsWith('serif')).toBe(true);
  });
});
