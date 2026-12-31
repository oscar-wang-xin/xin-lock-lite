import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  THEME_LIST,
  THEME_ORDER,
  THEME_VARIANTS,
  THEMES,
  getTheme,
  isThemeId,
  type ThemeColors,
} from '../src/themes/themes.ts';
import { resolveThemeVars, hexToRgb, rgba, themeColorScheme } from '../src/themes/resolve.ts';
import { generateTokensCss, BASE_ROOT_TOKENS } from '../src/themes/gen-tokens.ts';
import { contrastRatio, evaluateContrast, KNOWN_LOW_WHITELIST } from '../src/themes/contrast.ts';
const productRoot = path.resolve(__dirname, '..');

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const HEX_FIELDS: Array<keyof ThemeColors> = [
  'board', 'glow1', 'glow2', 'frame1', 'frame2', 'onFrame',
  'paper', 'paper2', 'paper3', 'status', 'line', 'rule',
  'ink', 'muted', 'faint', 'oldInk', 'tag', 'seal', 'sealDeep',
  'gold', 'jade', 'mark', 'markOld', 'badgeBg', 'badgeInk', 'watermark',
  'lf1', 'lf2', 'lfInk',
];

describe('theme data source', () => {
  it('has exactly the two default templates: xuan (浅色) and ye (深色)', () => {
    expect(THEME_ORDER).toEqual(['xuan', 'ye']);
    expect(Object.keys(THEMES)).toEqual([...THEME_ORDER]);
    expect(THEMES.xuan.dark).toBe(false);
    expect(THEMES.ye.dark).toBe(true);
  });

  it('every theme has all required token keys, valid hex colors, 4 inks', () => {
    for (const id of THEME_ORDER) {
      const t = THEMES[id];
      for (const f of HEX_FIELDS) {
        const v = t[f];
        expect(typeof v, `${id}.${f} type`).toBe('string');
        expect(v, `${id}.${f} hex`).toMatch(HEX_RE);
      }
      expect(typeof t.dark, `${id}.dark`).toBe('boolean');
      expect(typeof t.wmAlpha, `${id}.wmAlpha`).toBe('number');
      expect(t.wmAlpha, `${id}.wmAlpha range`).toBeGreaterThanOrEqual(0);
      expect(t.wmAlpha, `${id}.wmAlpha range`).toBeLessThanOrEqual(1);
      expect(t.dot, `${id}.dot`).toMatch(/^rgba\(\d+,\d+,\d+,0?\.\d+\)$/);
      expect(t.inks, `${id}.inks`).toHaveLength(4);
      for (const ink of t.inks) {
        expect(ink.name.length).toBeGreaterThan(0);
        expect(ink.color).toMatch(HEX_RE);
      }
    }
  });

  it('only 夜墨 has dark paper; seals follow the palette', () => {
    expect(THEME_ORDER.filter((id) => THEMES[id].dark)).toEqual(['ye']);
    for (const id of THEME_ORDER) {
      if (id === 'ye') {
        expect(THEMES[id].seal).toBe('#BE4234');
        expect(THEMES[id].sealDeep).toBe('#D77664');
        expect(THEMES[id].watermark).toBe('#C4473A');
      } else {
        expect(THEMES[id].seal).toBe('#A33A2B');
        expect(THEMES[id].sealDeep).toBe('#8B3023');
        expect(THEMES[id].watermark).toBe('#A33A2B');
      }
    }
  });

  it('getTheme / isThemeId fall back to xuan', () => {
    expect(getTheme('ye').name).toBe('夜墨');
    expect(getTheme('nope')).toBe(THEMES.xuan);
    expect(getTheme(null)).toBe(THEMES.xuan);
    expect(isThemeId('ye')).toBe(true);
    expect(isThemeId('qing')).toBe(false);
    expect(isThemeId('nope')).toBe(false);
    expect(isThemeId(123)).toBe(false);
  });
});

describe('THEME_LIST / THEME_VARIANTS', () => {
  it('THEME_LIST = 2 template entries with EN names/subs/inks', () => {
    expect(THEME_LIST).toHaveLength(2);
    expect(THEME_LIST.map((t) => t.id)).toEqual([...THEME_ORDER]);
    const xuan = THEME_LIST[0];
    expect(xuan.name).toBe('宣纸');
    expect(xuan.nameEn).toBe('Xuan Paper');
    expect(xuan.subEn).toBe('Pine · Cinnabar');
    expect(xuan.inks.map((i) => i.nameEn)).toEqual(['Ink Black', 'Pine Ink', 'Tea Brown', 'Cinnabar']);
    expect(THEME_LIST.find((t) => t.id === 'ye')?.nameEn).toBe('Ink Night');
    expect(THEME_LIST.every((t) => t.inks.every((i) => i.nameEn.length > 0))).toBe(true);
  });
  it('THEME_VARIANTS = exactly xuan:light and ye:dark', () => {
    expect(THEME_VARIANTS).toHaveLength(2);
    expect(THEME_VARIANTS.map((v) => v.key)).toEqual(['xuan:light', 'ye:dark']);
    expect(THEME_VARIANTS[0].tone).toBe('light');
    expect(THEME_VARIANTS[1].tone).toBe('dark');
    expect(THEME_VARIANTS.every((v) => typeof v.nameEn === 'string' && v.inks.length === 4)).toBe(true);
  });
});
describe('resolveThemeVars / tokens.css generation', () => {
  it('resolves variables for xuan light and ye dark', () => {
    const xuanLight = resolveThemeVars(THEMES.xuan, 'light');
    expect(xuanLight['--paper']).toBe('#F5F0E5');
    expect(xuanLight['--bar1']).toBe('#E8F0EC');
    expect(xuanLight['--bar2']).toBe('#D6E3DD');
    expect(xuanLight['--bar-on']).toBe('#24211C');
    expect(xuanLight['--bar-muted']).toBe('rgba(36,33,28,0.74)');
    expect(xuanLight['--bar-faint']).toBe('rgba(36,33,28,0.68)');
    expect(xuanLight['--bar-arrow']).toContain('fill=\'%2324211C\'');
    expect(xuanLight['--rule-dashed']).toBe('rgba(122,113,98,0.27)');
    expect(xuanLight['--rule-solid']).toBe('rgba(122,113,98,0.2)');
    expect(xuanLight['--seal-rgb']).toBe('163,58,43');
    expect(xuanLight['--gold-rgb']).toBe('176,138,74');
    expect(xuanLight['--watermark']).toBe('rgba(163,58,43,0.05)');
    expect(xuanLight['--hover']).toBe('rgba(255,255,255,.30)');

    const ye = resolveThemeVars(THEMES.ye, 'dark');
    expect(ye['--paper']).toBe('#1D2521');
    expect(ye['--rule-dashed']).toBe('rgba(210,196,166,0.22)');
    expect(ye['--rule-solid']).toBe('rgba(210,196,166,0.17)');
    expect(ye['--sheen']).toBe('rgba(255,255,255,.035)');
    expect(ye['--strike']).toBe('rgba(233,225,206,0.4)');
    expect(ye['--hover']).toBe('rgba(255,255,255,.06)');
    expect(ye['--paper-margin']).toBe('rgba(190,66,52,0.3)');
    expect(themeColorScheme(THEMES.ye)).toBe('dark');
    expect(themeColorScheme(THEMES.xuan)).toBe('light');
  });

  it('hexToRgb / rgba helpers', () => {
    expect(hexToRgb('#A33A2B')).toBe('163,58,43');
    expect(hexToRgb('#fff')).toBe('255,255,255');
    expect(rgba('#7A7162', 0.27)).toBe('rgba(122,113,98,0.27)');
  });

  it('generated tokens.css is up to date and has :root + 2 template blocks', () => {
    const css = generateTokensCss();
    const onDisk = fs.readFileSync(path.join(productRoot, 'src/styles/tokens.css'), 'utf8');
    expect(onDisk, 'run `pnpm gen:tokens` — tokens.css is stale').toBe(css);
    expect(css).toContain('--lh:29.5px;');
    for (const [k, v] of BASE_ROOT_TOKENS) expect(css).toContain(`${k}:${v};`);
    expect(css).toContain('--ff-serif:"Songti SC"');
    let blocks = 0;
    const variants = [['xuan', 'light'], ['ye', 'dark']] as const;
    for (const [id, tone] of variants) {
      const marker = `[data-theme="${id}"][data-tone="${tone}"] {`;
      expect(css, `missing block ${id}:${tone}`).toContain(marker);
      blocks++;
      const start = css.indexOf(marker);
      const end = css.indexOf('}', start);
      const block = css.slice(start, end);
      const vars = resolveThemeVars(THEMES[id], tone);
      for (const [k, v] of Object.entries(vars)) {
        expect(block, `${id}:${tone} ${k}`).toContain(`${k}:${v};`);
      }
    }
    expect(blocks).toBe(2);
    expect((css.match(/^\[data-theme=/gm) || []).length).toBe(2);
  });
});
describe('WCAG contrast', () => {
  it('implements sRGB relative luminance correctly', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrastRatio('#FFFFFF', '#FFFFFF')).toBeCloseTo(1, 5);
    expect(contrastRatio('#777777', '#FFFFFF')).toBeCloseTo(4.478, 2);
    expect(contrastRatio('#24211C', '#F5F0E5')).toBeCloseTo(14.11, 1);
    expect(contrastRatio('#F8F0E1', '#A33A2B')).toBeCloseTo(5.8, 1);
    expect(contrastRatio('#F8F0E1', '#BE4234')).toBeCloseTo(4.61, 1);
  });

  it('both templates meet thresholds (or are explicitly whitelisted known lows)', () => {
    const report = evaluateContrast();
    expect(report.variantKeys).toEqual(['xuan:light', 'ye:dark']);
    expect(report.unexpectedFailures).toEqual([]);
    // Every failure must be explained by the explicit whitelist, never silent.
    const expectedWhitelistPairs = new Set(['onFrameFaint/frame1', 'onFrameFaint/frame2', 'barFaint/bar1', 'barFaint/bar2']);
    for (const c of report.whitelistedLows) {
      expect(expectedWhitelistPairs.has(c.pair), `unexpected whitelisted pair ${c.pair}`).toBe(true);
      if (c.pair.startsWith('barFaint')) expect(c.tone).toBe('dark');
      expect(c.ratio).toBeLessThan(4.5);
      expect(c.note).toContain('Known low accepted');
    }
    // 2 templates × 2 onFrameFaint + 1 dark template × 2 barFaint = 6 explicit known-low checks.
    expect(report.whitelistedLows).toHaveLength(6);
    expect(KNOWN_LOW_WHITELIST).toHaveLength(4);
    // Required pairs never fail for any variant, regardless of tone.
    const requiredPairs = [
      'ink/paper', 'muted/paper', 'tag/paper', 'sealDeep/paper', 'oldInk/paper', 'faint/paper',
      'sealWhite/seal', 'onFrame/frame1', 'jade/paper', 'badgeInk/badgeBg', 'ink/mark',
      'ink/paper2', 'muted/paper2', 'ink1/paper', 'ink2/paper', 'ink3/paper', 'ink4/paper',
    ];
    for (const c of report.checks) {
      if (requiredPairs.includes(c.pair)) expect(c.passed, `${c.variant} ${c.pair}=${c.ratio.toFixed(2)}`).toBe(true);
    }
  });

  it('faint ≥ 3.8 and oldInk ≥ 4.0 across all themes', () => {
    for (const id of THEME_ORDER) {
      const t = THEMES[id];
      expect(contrastRatio(t.faint, t.paper), `${id} faint/paper`).toBeGreaterThanOrEqual(3.8);
      expect(contrastRatio(t.oldInk, t.paper), `${id} oldInk/paper`).toBeGreaterThanOrEqual(4.0);
    }
  });
});
