import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FIXED_SHORTCUTS,
  SHORTCUT_ACTIONS,
  applyShortcut,
  comboFromEvent,
  defaultShortcuts,
  isFixedShortcut,
  isValidShortcutCombo,
  normalizeShortcutCombo,
  validateShortcut,
} from '../src/features/shortcuts/model.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { DEFAULT_SHORTCUTS } from '../src/features/settings/defaults.ts';
import { clearSearch, getShortcuts, onSettingsShortcut, resetShortcuts, setDoc, setShortcut, setShortcutFromEvent } from '../src/editor/session.ts';
import { createSampleDoc } from '../src/editor/doc.ts';
import { toastState } from '../src/features/ui/toast.ts';
import { setLang } from '../src/i18n/index.ts';

function key(overrides: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  return {
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  } as KeyboardEvent;
}

beforeEach(() => {
  setLang('zh');
  setDoc(createSampleDoc(), { clean: true, emit: false });
  clearSearch();
  appConfigStore.setConfig({ shortcuts: { ...DEFAULT_SHORTCUTS } });
});

afterEach(() => {
  appConfigStore.setConfig({ shortcuts: { ...DEFAULT_SHORTCUTS } });
  setLang('zh');
});

describe('W3d shortcut model', () => {
  it('exposes the 8 configurable actions with prototype defaults', () => {
    expect(SHORTCUT_ACTIONS.map((a) => a.action)).toEqual([
      'search', 'bold', 'italic', 'del', 'strike', 'divider', 'settings', 'lock',
    ]);
    expect(SHORTCUT_ACTIONS.map((a) => a.defaultCombo)).toEqual([
      'Ctrl+F', 'Ctrl+B', 'Ctrl+I', 'Ctrl+Shift+D', 'Ctrl+Shift+X', 'Ctrl+Shift+L', 'Ctrl+,', 'Ctrl+Shift+Q',
    ]);
    expect(FIXED_SHORTCUTS).toEqual(['Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z', 'Ctrl+S', 'Ctrl+Enter']);
    expect(isFixedShortcut('Ctrl+Enter')).toBe(true);
    expect(isFixedShortcut('Ctrl+Shift+Enter')).toBe(false);
    expect(defaultShortcuts()).toEqual(DEFAULT_SHORTCUTS);
  });

  it('normalizes recorded events and shortcut strings', () => {
    expect(comboFromEvent(key({ key: 'f', ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+F');
    expect(comboFromEvent(key({ key: 'F1' }))).toBe('F1');
    expect(comboFromEvent(key({ key: ' ' , altKey: true }))).toBe('Alt+Space');
    expect(comboFromEvent(key({ key: 'Control', ctrlKey: true }))).toBe('');
    expect(comboFromEvent(key({ key: 'Shift', shiftKey: true }))).toBe('');
    expect(normalizeShortcutCombo('alt+ctrl+o')).toBe('Ctrl+Alt+O');
    expect(normalizeShortcutCombo('ctrl+shift+d')).toBe('Ctrl+Shift+D');
    expect(normalizeShortcutCombo('Ctrl+,')).toBe('Ctrl+,');
    expect(normalizeShortcutCombo('Ctrl+Shift++')).toBe('Ctrl+Shift++');
    expect(normalizeShortcutCombo('')).toBeNull();
    expect(normalizeShortcutCombo('Ctrl+')).toBeNull();
  });

  it('requires Ctrl/Alt or F1–F12 and rejects fixed/conflicting combos', () => {
    expect(isValidShortcutCombo('Ctrl+N')).toBe(true);
    expect(isValidShortcutCombo('Alt+N')).toBe(true);
    expect(isValidShortcutCombo('F12')).toBe(true);
    expect(isValidShortcutCombo('Shift+N')).toBe(false);
    expect(isValidShortcutCombo('N')).toBe(false);
    expect(isValidShortcutCombo('Ctrl+Shift+N')).toBe(true);
    for (const fixed of FIXED_SHORTCUTS) {
      expect(isFixedShortcut(fixed)).toBe(true);
      expect(validateShortcut(defaultShortcuts(), 'search', fixed)).toMatchObject({ ok: false, reason: 'fixed' });
    }
    expect(validateShortcut(defaultShortcuts(), 'search', 'Shift+K')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(validateShortcut(defaultShortcuts(), 'bold', 'Ctrl+B')).toMatchObject({ ok: true, combo: 'Ctrl+B' });
    expect(validateShortcut(defaultShortcuts(), 'bold', 'Ctrl+F')).toMatchObject({
      ok: false, reason: 'conflict', conflictAction: 'search', combo: 'Ctrl+F',
    });
    const applied = applyShortcut(defaultShortcuts(), 'bold', 'alt+b');
    expect(applied).toMatchObject({ ok: true, combo: 'Alt+B' });
    if (applied.ok) expect(applied.shortcuts.bold).toBe('Alt+B');
    // input map never mutated
    expect(defaultShortcuts().bold).toBe('Ctrl+B');
  });
});

describe('W3d session shortcut config', () => {
  it('updates config, shows localized success toast, and supports English', () => {
    const res = setShortcut('bold', 'alt+b');
    expect(res.ok).toBe(true);
    expect(getShortcuts().bold).toBe('Alt+B');
    expect(appConfigStore.config.shortcuts.bold).toBe('Alt+B');
    expect(toastState.text).toBe('快捷键已更新：加粗（选区 / 整行） → Alt+B');

    setLang('en');
    setShortcutFromEvent('strike', key({ key: 'k', ctrlKey: true, altKey: true }));
    expect(getShortcuts().strike).toBe('Ctrl+Alt+K');
    expect(toastState.text).toBe('Shortcut updated: Strike through & continue → Ctrl+Alt+K');
  });

  it('rejects invalid, fixed and conflicting shortcuts with prototype toasts', () => {
    const before = getShortcuts();
    expect(setShortcut('bold', 'Shift+B')).toMatchObject({ ok: false, reason: 'invalid' });
    expect(toastState.text).toBe('快捷键需包含 Ctrl 或 Alt，或使用 F1–F12');
    expect(setShortcut('bold', 'Ctrl+S')).toMatchObject({ ok: false, reason: 'fixed' });
    expect(toastState.text).toBe('Ctrl+S 是固定快捷键，换一个');
    expect(setShortcut('bold', 'Ctrl+Enter')).toMatchObject({ ok: false, reason: 'fixed' });
    expect(toastState.text).toBe('Ctrl+Enter 是固定快捷键，换一个');
    expect(setShortcut('bold', 'Ctrl+Shift+L')).toMatchObject({ ok: false, reason: 'conflict', conflictAction: 'divider' });
    expect(toastState.text).toBe('与「插入分隔线」冲突，请换一个');
    expect(getShortcuts()).toEqual(before);
    // Esc cancels capture and pure modifiers are ignored without changing config/toast
    const lastToast = toastState.text;
    expect(setShortcutFromEvent('bold', key({ key: 'Escape' }))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(toastState.text).toBe(lastToast);
    expect(setShortcutFromEvent('bold', key({ key: 'Control', ctrlKey: true }))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(toastState.text).toBe(lastToast);
    expect(getShortcuts()).toEqual(before);
  });

  it('supports F-key recording and resets all shortcuts to defaults', () => {
    expect(setShortcutFromEvent('search', key({ key: 'F3' }))).toMatchObject({ ok: true, combo: 'F3' });
    expect(getShortcuts().search).toBe('F3');
    expect(toastState.text).toBe('快捷键已更新：全局搜索 → F3');
    resetShortcuts();
    expect(getShortcuts()).toEqual(DEFAULT_SHORTCUTS);
    expect(toastState.text).toBe('快捷键已恢复默认');
  });

  it('dispatches the settings shortcut to registered listeners only when matched', () => {
    let opens = 0;
    const off = onSettingsShortcut(() => { opens += 1; });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(opens).toBe(1);
    setShortcut('settings', 'Alt+P');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true, cancelable: true }));
    expect(opens).toBe(2);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(opens).toBe(2);
    off();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true, cancelable: true }));
    expect(opens).toBe(2);
  });
});
