import { describe, expect, it } from 'vitest';
import {
  AUTO_LOCK_OPTIONS,
  DEFAULT_CONFIG,
  DEFAULT_SHORTCUTS,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  LEADINGS,
  LEADING_OPTIONS,
  LINE_NUMBER_LAYOUT,
  RULE_OPTIONS,
  calcLh,
  clampFontSize,
  cloneConfig,
  createConfigStore,
  normalizeConfig,
  queryOverrides,
  stepFontSize,
  applyConfigToDom,
} from '../src/features/settings/index.ts';
import { DEFAULT_QUICK_ORDER } from '../src/editor/commands.ts';

describe('calcLh (Math.round(size * leading * 2) / 2)', () => {
  it('default 14.5 × 2.05 → 29.5px', () => {
    expect(calcLh(14.5, 2.05)).toBe(29.5);
  });

  it('rounds to the nearest 0.5px', () => {
    expect(calcLh(14.5, 1.65)).toBe(24); // 23.925 → 24
    expect(calcLh(14.5, 2.45)).toBe(35.5); // 35.525 → 35.5
    expect(calcLh(12.5, 2.05)).toBe(25.5); // 25.625 → 25.5
    expect(calcLh(18.5, 2.45)).toBe(45.5); // 45.325 → 45.5
    expect(calcLh(13, 2.45)).toBe(32); // 31.85 → 32
    expect(calcLh(15, 1.65)).toBe(25); // 24.75 → Math.round(49.5)=50 → 25
    expect(calcLh(16, 1.65)).toBe(26.5); // 26.4 → 26.5
    expect(calcLh(15.5, 2.45)).toBe(38); // 37.975 → 38
  });

  it('rounds line-height consistently across the size grid', () => {
    for (let s = 12.5; s <= 18.5 + 1e-9; s += 0.5) {
      for (const l of LEADINGS) {
        expect(calcLh(s, l)).toBe(Math.round(s * l * 2) / 2);
        expect(calcLh(s, l) % 0.5).toBe(0);
      }
    }
  });

  it('falls back for invalid inputs', () => {
    expect(calcLh(0, 0)).toBe(29.5);
    expect(calcLh(NaN, 2.05)).toBe(29.5);
    expect(calcLh(14.5, NaN)).toBe(29.5);
  });
});

describe('font size bounds / stepping', () => {
  it('clamps to 12.5–18.5 and rounds to 0.5', () => {
    expect(FONT_SIZE_MIN).toBe(12.5);
    expect(FONT_SIZE_MAX).toBe(18.5);
    expect(clampFontSize(10)).toBe(12.5);
    expect(clampFontSize(30)).toBe(18.5);
    expect(clampFontSize(14.74)).toBe(14.5);
    expect(clampFontSize(14.76)).toBe(15);
    expect(clampFontSize(NaN)).toBe(14.5);
    expect(stepFontSize(14.5, 1)).toBe(15);
    expect(stepFontSize(14.5, -1)).toBe(14);
    expect(stepFontSize(18.5, 1)).toBe(18.5);
    expect(stepFontSize(12.5, -1)).toBe(12.5);
  });

  it('option sets match defaults', () => {
    expect(LEADINGS).toEqual([1.65, 2.05, 2.45]);
    expect(LEADING_OPTIONS.map((o) => o.value)).toEqual([1.65, 2.05, 2.45]);
    expect(LEADING_OPTIONS.map((o) => o.labelZh)).toEqual(['紧凑', '标准', '宽松']);
    expect('undoSteps' in DEFAULT_CONFIG).toBe(false);
    expect(AUTO_LOCK_OPTIONS).toEqual([0, 1, 5, 15, 30]);
    expect(RULE_OPTIONS.map((o) => o.value)).toEqual(['none', 'dashed', 'solid']);
    expect(LINE_NUMBER_LAYOUT.numberLeft).toBe(2);
    expect(LINE_NUMBER_LAYOUT.numberRight).toBe(26);
    expect(LINE_NUMBER_LAYOUT.marginLine).toBe(60);
    expect(LINE_NUMBER_LAYOUT.bodyLeft).toBe(80);
  });
});

describe('defaults and normalization', () => {
  it('DEFAULT_CONFIG matches defaults (minus vault-only customQuick)', () => {
    const defaultShortcuts = {
      search: 'Ctrl+F', bold: 'Ctrl+B', italic: 'Ctrl+I', del: 'Ctrl+Shift+D',
      strike: 'Ctrl+Shift+X', divider: 'Ctrl+Shift+L', settings: 'Ctrl+,', lock: 'Ctrl+Shift+Q',
    };
    expect(DEFAULT_SHORTCUTS).toEqual(defaultShortcuts);
    expect(DEFAULT_CONFIG).toEqual({
      theme: 'xuan',
      tone: 'light',
      lang: 'zh',
      leading: 2.05,
      font: 'serif',
      size: 14.5,
      ink: 0,
      rule: 'dashed',
      autoLock: 5,
      lineNumbers: false,
      showQuickbar: true,
      quickOrder: [...DEFAULT_QUICK_ORDER],
      shortcuts: defaultShortcuts,
    });
    expect('customQuick' in DEFAULT_CONFIG).toBe(false);
    expect(DEFAULT_CONFIG.window).toBeUndefined();
  });

  it('cloneConfig deep-clones shortcuts / quickOrder / window', () => {
    const c = cloneConfig({ ...DEFAULT_CONFIG, window: { width: 1280, height: 860 } });
    c.shortcuts.search = 'Ctrl+K';
    c.quickOrder.reverse();
    c.window!.width = 1;
    expect(DEFAULT_CONFIG.shortcuts.search).toBe('Ctrl+F');
    expect(DEFAULT_CONFIG.quickOrder).toEqual([...DEFAULT_QUICK_ORDER]);
    expect(DEFAULT_CONFIG.window).toBeUndefined();
  });

  it('normalizeConfig rejects invalid values', () => {
    const n = normalizeConfig({
      theme: 'nope',
      tone: 'weird',
      lang: 'fr',
      leading: 2,
      font: 'f:KaiTi',
      size: 99,
      ink: 9,
      rule: 'zigzag',
      autoLock: 7,
      lineNumbers: 1,
      showQuickbar: false,
      quickOrder: ['fmt:b', 'unknown', 'fmt:b', 'token:date'],
      shortcuts: { search: '', bold: 'Alt+B' },
      window: { width: 1280, height: 860, x: 10, y: 20, maximized: true },
    });
    expect(n.theme).toBe('xuan');
    expect(n.tone).toBe('light');
    expect(n.lang).toBe('zh');
    expect(n.leading).toBe(2.05);
    expect(n.font).toBe('kai');
    expect(n.size).toBe(18.5);
    expect(n.ink).toBe(3); // clamp to 4 inks - 1
    expect(n.rule).toBe('dashed');
    expect(n.autoLock).toBe(5);
    expect('undoSteps' in n).toBe(false);
    expect(n.lineNumbers).toBe(true);
    expect(n.showQuickbar).toBe(false);
    expect(n.quickOrder.slice(0, 2)).toEqual(['fmt:b', 'token:date']);
    expect(n.quickOrder).toHaveLength(DEFAULT_QUICK_ORDER.length);
    expect(n.shortcuts.search).toBe('Ctrl+F');
    expect(n.shortcuts.bold).toBe('Alt+B');
    expect(n.window).toEqual({ width: 1280, height: 860, x: 10, y: 20, maximized: true });

    const n2 = normalizeConfig({ theme: 'ye', tone: 'dark', lang: 'en', size: 1, ink: -3, lineNumbers: false, showQuickbar: undefined });
    expect(n2.theme).toBe('ye');
    expect(n2.tone).toBe('dark');
    expect(n2.lang).toBe('en');
    expect(n2.size).toBe(12.5);
    expect(n2.ink).toBe(0);
    expect(n2.lineNumbers).toBe(false);
    expect(n2.showQuickbar).toBe(true);

    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG);
    expect(normalizeConfig({ window: { width: -1, height: 0 } }).window).toBeUndefined();
  });
});

describe('applyConfigToDom', () => {
  it('writes dataset.theme/tone, typography vars and body ink', () => {
    const root = document.createElement('div');
    applyConfigToDom(DEFAULT_CONFIG, root);
    expect(root.dataset.theme).toBe('xuan');
    expect(root.dataset.tone).toBe('light');
    expect(root.style.getPropertyValue('--fs')).toBe('14.5px');
    expect(root.style.getPropertyValue('--lh')).toBe('29.5px');
    expect(root.style.getPropertyValue('--ff-body')).toContain('Songti SC');
    expect(root.style.getPropertyValue('--body-ink')).toBe('#24211C');
    expect(root.style.colorScheme).toBe('light');

    applyConfigToDom(
      { ...DEFAULT_CONFIG, theme: 'ye', tone: 'dark', font: 'kai', size: 16, leading: 1.65, ink: 3 },
      root,
    );
    expect(root.dataset.theme).toBe('ye');
    expect(root.dataset.tone).toBe('dark');
    expect(root.style.getPropertyValue('--fs')).toBe('16px');
    expect(root.style.getPropertyValue('--lh')).toBe('26.5px');
    expect(root.style.getPropertyValue('--ff-body')).toContain('KaiTi');
    expect(root.style.getPropertyValue('--body-ink')).toBe('#E08575');
    expect(root.style.colorScheme).toBe('dark');
  });
});

describe('config store + demo query overrides', () => {
  it('setConfig merges/normalizes, snapshot is a clone, reset restores defaults', () => {
    const store = createConfigStore();
    const dark = store.setConfig({ theme: 'ye', tone: 'dark', size: 16, leading: 1.65 });
    expect(dark.theme).toBe('ye');
    expect(dark.tone).toBe('dark');
    expect(dark.size).toBe(16);
    expect(dark.leading).toBe(1.65);
    expect(store.config.theme).toBe('ye');
    const next = store.setConfig({ theme: 'xuan', tone: 'light' });
    expect(next.theme).toBe('xuan');
    expect(next.tone).toBe('light');
    expect(store.config.theme).toBe('xuan');
    store.config.shortcuts.search = 'Ctrl+K';
    expect(store.snapshot().shortcuts.search).toBe('Ctrl+K');
    store.resetConfig();
    expect(store.config).toEqual(DEFAULT_CONFIG);
    const snap = store.snapshot();
    snap.theme = 'ye';
    expect(store.config.theme).toBe('xuan');
  });

  it('queryOverrides parses demo/e2e params', () => {
    expect(queryOverrides('')).toEqual({});
    expect(
      queryOverrides('?theme=ye&tone=dark&lang=en&font=kai&size=16&leading=1.65&ink=2&rule=solid&lineNumbers=1'),
    ).toEqual({
      theme: 'ye',
      tone: 'dark',
      lang: 'en',
      font: 'kai',
      size: 16,
      leading: 1.65,
      ink: 2,
      rule: 'solid',
      lineNumbers: true,
    });
    expect(queryOverrides('?showQuickbar=0')).toEqual({ showQuickbar: false });
    const store = createConfigStore({ theme: 'ye', lang: 'en' });
    expect(store.config.theme).toBe('ye');
    expect(store.config.tone).toBe('dark');
    expect(store.config.lang).toBe('en');
    expect(store.config.size).toBe(14.5);
  });
});
