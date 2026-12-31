import { getTheme } from '../../themes/themes.ts';
import { fontStackOf } from './fonts.ts';
import { calcLh } from './typography.ts';
import type { AppConfig } from './types.ts';

/**
 * Apply config to the document root:
 * - theme + window tone via `data-theme` / `data-tone` (tokens.css selects 2 template blocks)
 * - `--fs`, `--lh`, `--ff-body`, `--body-ink` via inline custom properties
 * - `color-scheme` follows the paper darkness (`theme.dark`)
 */
export function applyConfigToDom(config: AppConfig, root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null): void {
  if (!root) return;
  const t = getTheme(config.theme);
  root.dataset.theme = config.theme;
  root.dataset.tone = config.tone === 'dark' ? 'dark' : 'light';
  const style = root.style;
  const fs = Number(config.size) || 14.5;
  style.setProperty('--fs', `${fs}px`);
  style.setProperty('--lh', `${calcLh(fs, config.leading)}px`);
  style.setProperty('--ff-body', fontStackOf(config.font));
  const ink = t.inks[config.ink] || t.inks[0];
  style.setProperty('--body-ink', ink.color);
  style.colorScheme = t.dark ? 'dark' : 'light';
}

/** Optional demo/e2e query overrides (`?theme=ye&tone=dark&lang=en&font=kai&size=16&leading=1.65…`). */
export function queryOverrides(search: string): Record<string, unknown> {
  const p = new URLSearchParams(search || '');
  const raw: Record<string, unknown> = {};
  const strKeys = ['theme', 'tone', 'lang', 'font', 'rule'] as const;
  for (const k of strKeys) if (p.has(k)) raw[k] = p.get(k);
  for (const k of ['size', 'leading', 'ink', 'autoLock'] as const) {
    if (p.has(k) && p.get(k) !== '') raw[k] = Number(p.get(k));
  }
  if (p.has('lineNumbers')) raw.lineNumbers = p.get('lineNumbers') === '1' || p.get('lineNumbers') === 'true';
  if (p.has('showQuickbar')) raw.showQuickbar = p.get('showQuickbar') !== '0' && p.get('showQuickbar') !== 'false';
  return raw;
}
