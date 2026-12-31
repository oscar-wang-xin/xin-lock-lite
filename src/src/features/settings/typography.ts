import type { AutoLockMin, Leading, RuleStyle } from './types.ts';

export const FONT_SIZE_MIN = 12.5;
export const FONT_SIZE_MAX = 18.5;
export const FONT_SIZE_STEP = 0.5;
export const FONT_SIZE_DEFAULT = 14.5;

export const LEADINGS: readonly Leading[] = [1.65, 2.05, 2.45];
export const LEADING_DEFAULT: Leading = 2.05;
export const LEADING_OPTIONS: ReadonlyArray<{ value: Leading; labelZh: string; labelEn: string }> = [
  { value: 1.65, labelZh: '紧凑', labelEn: 'Compact' },
  { value: 2.05, labelZh: '标准', labelEn: 'Standard' },
  { value: 2.45, labelZh: '宽松', labelEn: 'Relaxed' },
];

export const AUTO_LOCK_OPTIONS: readonly AutoLockMin[] = [0, 1, 5, 15, 30];
export const AUTO_LOCK_DEFAULT: AutoLockMin = 5;

export const RULE_OPTIONS: ReadonlyArray<{ value: RuleStyle; labelZh: string; labelEn: string }> = [
  { value: 'none', labelZh: '无', labelEn: 'None' },
  { value: 'dashed', labelZh: '虚线', labelEn: 'Dashed' },
  { value: 'solid', labelZh: '实线', labelEn: 'Solid' },
];

export const INK_OPTION_COUNT = 4;

/**
 * Line-number gutter geometry.
 * numbers occupy 2–26px from paper left edge, 朱砂 line at 60px, body text starts at 80px.
 * Derived from `--gut: 60px`; padding-left = gut + 20 = 80,
 * number left = 2 - gut - 20 = -78 within the padded paper, width 24, right edge = 26.
 */
export const LINE_NUMBER_LAYOUT = {
  numberLeft: 2,
  numberRight: 26,
  marginLine: 60,
  bodyLeft: 80,
  gutter: 60,
} as const;

/**
 * Line-height formula:
 *   Math.round(size * leading * 2) / 2
 * Default 14.5 × 2.05 → Math.round(59.45) / 2 = 29.5px.
 * Rounds to the nearest 0.5px so ruled rows stay on the half-pixel grid.
 */
export function calcLh(size: number, leading: number): number {
  const s = Number(size) || FONT_SIZE_DEFAULT;
  const l = Number(leading) || LEADING_DEFAULT;
  return Math.round(s * l * 2) / 2;
}

export function clampFontSize(size: number): number {
  const n = Number(size);
  const rounded = Math.round((Number.isFinite(n) && n ? n : FONT_SIZE_DEFAULT) * 2) / 2;
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, rounded));
}

export function stepFontSize(current: number, direction: 1 | -1): number {
  return clampFontSize(clampFontSize(current) + direction * FONT_SIZE_STEP);
}
