import type { ThemeId, Tone } from '../../themes/themes.ts';
import type { FontId } from './fonts.ts';

export type Lang = 'zh' | 'en';
export type RuleStyle = 'none' | 'dashed' | 'solid';
export type Leading = 1.65 | 2.05 | 2.45;
export type AutoLockMin = 0 | 1 | 5 | 15 | 30;

export interface ShortcutMap {
  search: string;
  bold: string;
  italic: string;
  del: string;
  strike: string;
  divider: string;
  settings: string;
  lock: string;
}

/** Window geometry/position persisted in config (Tauri window state; optional in ). */
export interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

/**
 * Plaintext config.json shape (non-sensitive settings only).
 *
 * Config keys and defaults:
 *   theme, tone, lang, leading, font, size, ink, rule, autoLock,
 *   lineNumbers, showQuickbar, shortcuts (+ window for Tauri window state).
 *
 * `size` is the body font size (px); `autoLock` is the idle timeout (minutes).
 * `customQuick` lives in the encrypted VaultDoc (`VaultDoc.customQuick`) and is
 * never written to config.json.
 */
export interface AppConfig {
  theme: ThemeId;
  tone: Tone;
  lang: Lang;
  leading: Leading;
  font: FontId;
  /** Body font size in px; 12.5–18.5 step 0.5. */
  size: number;
  /** Index 0..3 into current theme's `inks` (4 theme-specific ink colors). */
  ink: number;
  rule: RuleStyle;
  /** Idle minutes before auto-lock; 0 = off. Values: 0 | 1 | 5 | 15 | 30. */
  autoLock: AutoLockMin;
  lineNumbers: boolean;
  showQuickbar: boolean;
  shortcuts: ShortcutMap;
  window?: WindowState;
}
