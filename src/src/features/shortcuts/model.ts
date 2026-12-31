/**
 * 快捷键配置：8 个可配置动作 + 固定快捷键校验 + 录制事件归一化。
 * 纯逻辑（无 DOM 依赖），供 session / 设置抽屉（/）与测试复用。
 */
import { DEFAULT_SHORTCUTS } from '../settings/defaults.ts';
import type { ShortcutMap } from '../settings/types.ts';

export type ShortcutAction = keyof ShortcutMap;

export interface ShortcutActionMeta {
  action: ShortcutAction;
  /** i18n key (zh source text) used for labels in toasts and the settings drawer. */
  label: string;
  defaultCombo: string;
}

export const SHORTCUT_ACTIONS: readonly ShortcutActionMeta[] = [
  { action: 'search', label: '全局搜索', defaultCombo: DEFAULT_SHORTCUTS.search },
  { action: 'bold', label: '加粗（选区 / 整行）', defaultCombo: DEFAULT_SHORTCUTS.bold },
  { action: 'italic', label: '斜体（选区 / 整行）', defaultCombo: DEFAULT_SHORTCUTS.italic },
  { action: 'del', label: '删除线（选区 / 整行）', defaultCombo: DEFAULT_SHORTCUTS.del },
  { action: 'strike', label: '划掉并续一行', defaultCombo: DEFAULT_SHORTCUTS.strike },
  { action: 'divider', label: '插入分隔线', defaultCombo: DEFAULT_SHORTCUTS.divider },
  { action: 'settings', label: '打开 / 关闭配置', defaultCombo: DEFAULT_SHORTCUTS.settings },
  { action: 'lock', label: '立即锁定', defaultCombo: DEFAULT_SHORTCUTS.lock },
];

/** Fixed shortcuts (never reassignable; `/` is handled in the editor as well). */
export const FIXED_SHORTCUTS = ['Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z', 'Ctrl+S', 'Ctrl+Enter'] as const;

const FIXED_SET = new Set<string>(FIXED_SHORTCUTS);
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Dead', 'OS']);

export interface ShortcutKeyEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export function shortcutLabel(action: ShortcutAction): string {
  return SHORTCUT_ACTIONS.find((a) => a.action === action)?.label ?? action;
}

function canonicalKey(rawKey: string): string {
  if (rawKey === ' ' || rawKey === 'Spacebar') return 'Space';
  if (/^f([1-9]|1[0-2])$/i.test(rawKey)) return rawKey.toUpperCase();
  if ([...rawKey].length === 1) return rawKey.toUpperCase();
  return rawKey;
}

/** Convert a keyboard event to canonical `Ctrl+Shift+X` form; '' if the key is only a modifier. */
export function comboFromEvent(e: ShortcutKeyEventLike): string {
  const key = e.key || '';
  if (!key || MODIFIER_KEYS.has(key)) return '';
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  return [...mods, canonicalKey(key)].join('+');
}

/**
 * FE-12: shared shortcut parser for recording, validation and keyboard-event matching.
 * Handles a trailing `+` key (`Ctrl++`, `Ctrl+Shift++`) without splitting it away.
 */
export function parseShortcutCombo(raw: string): { key: string; mods: ('Ctrl' | 'Alt' | 'Shift')[] } | null {
  const text = raw.trim();
  if (!text) return null;
  let key: string;
  let modText: string;
  if (text.endsWith('++')) {
    key = '+';
    modText = text.slice(0, -2);
  } else {
    const idx = text.lastIndexOf('+');
    if (idx >= 0) {
      key = text.slice(idx + 1).trim();
      modText = text.slice(0, idx);
    } else {
      key = text;
      modText = '';
    }
  }
  if (!key) return null;
  const mods = new Set<'Ctrl' | 'Alt' | 'Shift'>();
  for (const part of modText.split('+').map((p) => p.trim()).filter(Boolean)) {
    switch (part.toLowerCase()) {
      case 'ctrl':
      case 'control':
      case 'meta':
      case 'cmd':
      case 'command':
        mods.add('Ctrl');
        break;
      case 'alt':
      case 'option':
        mods.add('Alt');
        break;
      case 'shift':
        mods.add('Shift');
        break;
      default:
        return null;
    }
  }
  const ordered = (['Ctrl', 'Alt', 'Shift'] as const).filter((m) => mods.has(m));
  return { key, mods: [...ordered] };
}

/**
 * Parse and canonicalize a shortcut string (`ctrl+shift+d` → `Ctrl+Shift+D`).
 * Returns null for empty/unparseable input.
 */
export function normalizeShortcutCombo(raw: string): string | null {
  const parsed = parseShortcutCombo(raw);
  if (!parsed) return null;
  return [...parsed.mods, canonicalKey(parsed.key)].join('+');
}

export function isValidShortcutCombo(combo: string): boolean {
  const parsed = parseShortcutCombo(normalizeShortcutCombo(combo) ?? '');
  if (!parsed) return false;
  const hasModifier = parsed.mods.some((m) => m === 'Ctrl' || m === 'Alt');
  return hasModifier || /^F([1-9]|1[0-2])$/.test(canonicalKey(parsed.key));
}

export function isFixedShortcut(combo: string): boolean {
  const normalized = normalizeShortcutCombo(combo);
  return !!normalized && FIXED_SET.has(normalized);
}

export type ShortcutFailureReason = 'invalid' | 'fixed' | 'conflict';

export interface ShortcutFailure {
  ok: false;
  reason: ShortcutFailureReason;
  /** Normalized combo (when parseable), for messages. */
  combo?: string;
  conflictAction?: ShortcutAction;
}

export interface ShortcutSuccess {
  ok: true;
  combo: string;
  shortcuts: ShortcutMap;
}

export type ShortcutApplyResult = ShortcutSuccess | ShortcutFailure;

export function validateShortcut(
  shortcuts: ShortcutMap,
  action: ShortcutAction,
  rawCombo: string,
): { ok: true; combo: string } | ShortcutFailure {
  const combo = normalizeShortcutCombo(rawCombo);
  if (!combo || !isValidShortcutCombo(combo)) {
    return { ok: false, reason: 'invalid', combo: combo ?? undefined };
  }
  if (isFixedShortcut(combo)) {
    return { ok: false, reason: 'fixed', combo };
  }
  for (const meta of SHORTCUT_ACTIONS) {
    if (meta.action === action) continue;
    if (normalizeShortcutCombo(shortcuts[meta.action]) === combo) {
      return { ok: false, reason: 'conflict', combo, conflictAction: meta.action };
    }
  }
  return { ok: true, combo };
}

/** Validate and apply a shortcut to a copy of the map; never mutates the input. */
export function applyShortcut(
  shortcuts: ShortcutMap,
  action: ShortcutAction,
  rawCombo: string,
): ShortcutApplyResult {
  if (!SHORTCUT_ACTIONS.some((meta) => meta.action === action)) {
    return { ok: false, reason: 'invalid' };
  }
  const result = validateShortcut(shortcuts, action, rawCombo);
  if (!result.ok) return result;
  return { ok: true, combo: result.combo, shortcuts: { ...shortcuts, [action]: result.combo } };
}

export function defaultShortcuts(): ShortcutMap {
  return { ...DEFAULT_SHORTCUTS };
}

export function shortcutFailureMessage(failure: ShortcutFailure): string {
  if (failure.reason === 'fixed') return `${failure.combo} 是固定快捷键，换一个`;
  if (failure.reason === 'conflict' && failure.conflictAction) {
    return `与「${shortcutLabel(failure.conflictAction)}」冲突，请换一个`;
  }
  return '快捷键需包含 Ctrl 或 Alt，或使用 F1–F12';
}
