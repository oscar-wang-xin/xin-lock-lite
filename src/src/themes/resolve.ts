// Mirrors the theme variable mapping so that
// `document.documentElement.dataset.theme/tone` produces the exact same CSS
// custom properties written inline.
import type { ThemeColors, Tone } from './themes.ts';

export type CssVarMap = Record<`--${string}`, string>;

export function hexToRgb(hex: string): string {
  const h = String(hex).replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
}

export function rgba(hex: string, alpha: number): string {
  return `rgba(${hexToRgb(hex)},${alpha})`;
}

/** All theme-dependent CSS variables for one (theme, window-tone) combination. */
export function resolveThemeVars(t: ThemeColors, tone: Tone): CssVarMap {
  const lightBar = tone !== 'dark'; // 浅色 / 深色只决定窗口标题栏 + 配置窗口（抽屉）底色
  const b1 = lightBar ? t.lf1 : t.frame1;
  const b2 = lightBar ? t.lf2 : t.frame2;
  const bOn = lightBar ? t.lfInk : t.onFrame;
  return {
    '--board': t.board,
    '--glow1': rgba(t.glow1, 0.55),
    '--glow2': rgba(t.glow2, 0.5),
    '--frame1': t.frame1,
    '--frame2': t.frame2,
    '--onframe': t.onFrame,
    '--onframe-muted': rgba(t.onFrame, 0.68),
    '--onframe-faint': rgba(t.onFrame, 0.4),
    '--onframe-line': rgba(t.onFrame, 0.14),
    '--onframe-hover': rgba(t.onFrame, 0.09),
    '--bar1': b1,
    '--bar2': b2,
    '--bar-on': bOn,
    '--bar-muted': rgba(bOn, lightBar ? 0.74 : 0.68),
    '--bar-faint': rgba(bOn, lightBar ? 0.68 : 0.4),
    '--bar-line': rgba(bOn, lightBar ? 0.16 : 0.14),
    '--bar-hover': rgba(bOn, lightBar ? 0.06 : 0.09),
    '--bar-field': lightBar ? 'rgba(0,0,0,.05)' : 'rgba(0,0,0,.22)',
    '--bar-chip': lightBar ? 'rgba(0,0,0,.05)' : 'rgba(0,0,0,.15)',
    '--bar-shadow': lightBar ? '-24px 0 50px -24px rgba(0,0,0,.35)' : '-24px 0 50px -20px rgba(0,0,0,.6)',
    '--bar-arrow': `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='8' height='5' viewBox='0 0 8 5'><path d='M0 0l4 5 4-5z' fill='%23${lightBar ? bOn.slice(1) : 'B9B09E'}'/></svg>")`,
    '--paper': t.paper,
    '--paper2': t.paper2,
    '--paper3': t.paper3,
    '--statusbg': t.status,
    '--line': t.line,
    '--rule-dashed': rgba(t.rule, t.dark ? 0.22 : 0.27),
    '--rule-solid': rgba(t.rule, t.dark ? 0.17 : 0.2),
    '--ink': t.ink,
    '--muted': t.muted,
    '--faint': t.faint,
    '--oldink': t.oldInk,
    '--tag': t.tag,
    '--seal': t.seal,
    '--seal-rgb': hexToRgb(t.seal),
    '--seal-deep': t.sealDeep,
    '--gold': t.gold,
    '--gold-rgb': hexToRgb(t.gold),
    '--jade': t.jade,
    '--mark': t.mark,
    '--mark-old': t.markOld,
    '--badge-bg': t.badgeBg,
    '--badge-ink': t.badgeInk,
    '--watermark': rgba(t.watermark, t.wmAlpha),
    '--sheen': t.dark ? 'rgba(255,255,255,.035)' : 'rgba(255,255,255,.24)',
    '--dot': t.dot,
    '--strike': t.dark ? rgba(t.onFrame, 0.4) : 'rgba(58,51,42,.48)',
    '--hover': t.dark ? 'rgba(255,255,255,.06)' : 'rgba(255,255,255,.30)',
    '--paper-margin': rgba(t.seal, t.dark ? 0.3 : 0.22),
  };
}

/** CSS `color-scheme` value for a theme's paper. */
export function themeColorScheme(t: ThemeColors): 'dark' | 'light' {
  return t.dark ? 'dark' : 'light';
}
