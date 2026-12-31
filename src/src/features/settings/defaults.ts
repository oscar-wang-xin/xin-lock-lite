import { THEMES } from '../../themes/themes.ts';
import { DEFAULT_QUICK_ORDER, normalizeQuickOrder } from '../../editor/commands.ts';
import { normalizeFontValue } from './fonts.ts';
import {
  AUTO_LOCK_DEFAULT,
  AUTO_LOCK_OPTIONS,
  FONT_SIZE_DEFAULT,
  LEADINGS,
  LEADING_DEFAULT,
  clampFontSize,
} from './typography.ts';
import type { AppConfig, AutoLockMin, Leading, RuleStyle, ShortcutMap, WindowState } from './types.ts';

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  search: 'Ctrl+F',
  bold: 'Ctrl+B',
  italic: 'Ctrl+I',
  del: 'Ctrl+Shift+D',
  strike: 'Ctrl+Shift+X',
  divider: 'Ctrl+Shift+L',
  settings: 'Ctrl+,',
  lock: 'Ctrl+Shift+Q',
};

export const DEFAULT_CONFIG: AppConfig = {
  theme: 'xuan',
  tone: 'light',
  lang: 'zh',
  leading: LEADING_DEFAULT,
  font: 'serif',
  size: FONT_SIZE_DEFAULT,
  ink: 0,
  rule: 'dashed',
  autoLock: AUTO_LOCK_DEFAULT,
  lineNumbers: false,
  showQuickbar: true,
  quickOrder: [...DEFAULT_QUICK_ORDER],
  shortcuts: { ...DEFAULT_SHORTCUTS },
};

export function cloneShortcuts(s: Partial<ShortcutMap> | undefined): ShortcutMap {
  const out = { ...DEFAULT_SHORTCUTS };
  if (s && typeof s === 'object') {
    for (const key of Object.keys(DEFAULT_SHORTCUTS) as Array<keyof ShortcutMap>) {
      const v = s[key];
      if (typeof v === 'string' && v.trim()) out[key] = v;
    }
  }
  return out;
}

export function cloneConfig(c: AppConfig): AppConfig {
  const out: AppConfig = {
    ...c,
    quickOrder: [...(c.quickOrder ?? DEFAULT_QUICK_ORDER)],
    shortcuts: { ...c.shortcuts },
  };
  if (c.window) out.window = { ...c.window };
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeWindow(raw: unknown): WindowState | undefined {
  if (!isRecord(raw)) return undefined;
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  const out: WindowState = { width, height };
  if (Number.isFinite(Number(raw.x))) out.x = Number(raw.x);
  if (Number.isFinite(Number(raw.y))) out.y = Number(raw.y);
  if (typeof raw.maximized === 'boolean') out.maximized = raw.maximized;
  return out;
}

/**
 * Normalize unknown config input using the same rules as the defaults:
 * template is synced: dark → {theme:'ye', tone:'dark'}, otherwise {theme:'xuan', tone:'light'},
 * lang → zh unless 'en',
 * font legacy → preset id, size clamped/rounded to 0.5px, etc.
 */
export function normalizeConfig(raw: unknown): AppConfig {
  const r = isRecord(raw) ? raw : {};
  const isDark = r.theme === 'ye' || r.tone === 'dark';
  const theme = isDark ? 'ye' : 'xuan';
  const tone = isDark ? 'dark' : 'light';
  const lang = r.lang === 'en' ? 'en' : 'zh';
  const leading: Leading = LEADINGS.includes(Number(r.leading) as Leading) ? (Number(r.leading) as Leading) : LEADING_DEFAULT;
  const leadingValue = leading;
  const autoLock: AutoLockMin = AUTO_LOCK_OPTIONS.includes(Number(r.autoLock) as AutoLockMin)
    ? (Number(r.autoLock) as AutoLockMin)
    : AUTO_LOCK_DEFAULT;
  const inkNum = Number(r.ink);
  const ink = Math.min(THEMES[theme].inks.length - 1, Math.max(0, Number.isFinite(inkNum) ? Math.trunc(inkNum) : 0));
  const rule: RuleStyle = r.rule === 'none' || r.rule === 'solid' || r.rule === 'dashed' ? r.rule : 'dashed';
  const out: AppConfig = {
    theme,
    tone,
    lang,
    leading: leadingValue,
    font: normalizeFontValue(r.font),
    size: clampFontSize(Number.isFinite(Number(r.size)) && Number(r.size) ? Number(r.size) : FONT_SIZE_DEFAULT),
    ink,
    rule,
    autoLock,
    lineNumbers: !!r.lineNumbers,
    showQuickbar: r.showQuickbar !== false,
    quickOrder: normalizeQuickOrder(r.quickOrder),
    shortcuts: cloneShortcuts(isRecord(r.shortcuts) ? (r.shortcuts as Partial<ShortcutMap>) : undefined),
  };
  const win = normalizeWindow(r.window);
  if (win) out.window = win;
  return out;
}
