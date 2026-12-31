/**
 * 文档会话层：把编辑器（XinEditor）与 VaultDoc 串起来，
 * 对外暴露 （多标签）/ （锁定）/ （保存）所需接口
 *   setDoc(doc) / getDoc() / onChange(cb) / docStats / dirty / markSaved()
 *   lockAndClear() / unlock() / clearDocument()
 */
import { reactive } from 'vue';
import { passwordStats, type PasswordStats } from './commands.ts';
import {
  activeTabOf,
  cloneVaultDoc,
  createSampleDoc,
  linesFromVault,
  linesToVault,
  makeId,
  normalizeVaultDoc,
  serializeVaultDoc,
  utcSeconds,
  type VaultDoc,
  type VaultLine,
  type VaultTab,
} from './doc.ts';
import type { EditorSnapshot, XinEditor } from './editor.ts';
import { hideToast, showToast, toastState } from '../features/ui/toast.ts';
import { appConfigStore } from '../features/settings/store.ts';
import { isTauriRuntime } from '../bridge.ts';
import { t, tDynamic } from '../i18n/index.ts';
import {
  createEmptyLine,
  createVaultTab,
  findTabById,
  moveTabInArray,
  nextTabOrder,
  normalizeTabName,
  reindexTabOrders,
  sortTabs,
} from '../features/tabs/model.ts';
import {
  nextMatchingTabId,
  resetSearchState,
  searchState,
  searchVaultTabs,
  type SearchComputation,
} from '../features/search/store.ts';
import {
  applyShortcut,
  comboFromEvent,
  defaultShortcuts,
  parseShortcutCombo,
  shortcutFailureMessage,
  shortcutLabel,
  type ShortcutAction,
  type ShortcutApplyResult,
} from '../features/shortcuts/model.ts';
import type { ShortcutMap } from '../features/settings/types.ts';

export type { VaultDoc, VaultTab, VaultLine } from './doc.ts';

export interface DocStats {
  /** Logical lines in the active tab (text + dividers). */
  lines: number;
  /** Text lines only (excludes dividers). */
  textLines: number;
  /** Plain-text characters (newlines excluded). */
  chars: number;
 /** Raw password format breakdown. */
  passwords: PasswordStats;
  /** View-model for StatusBar: total + non-zero format parts. */
  parts: Array<{ label: string; count: number }>;
  total: number;
}

const PASSWORD_PART_LABELS = ['字母+数字+符号', '字母+数字', '纯数字', '纯字母', '其他'] as const;

function emptyPasswordStats(): PasswordStats {
  return { total: 0, letterDigitSymbol: 0, letterDigit: 0, digits: 0, letters: 0, other: 0 };
}

export function computeDocStats(lines: VaultLine[] | { kind: string; text?: string; old?: boolean }[]): DocStats {
  const modelLines = lines.map((l) => ({
    kind: l.kind,
    text: l.kind === 'text' ? (l.text ?? '') : '',
    old: !!l.old,
  }));
  const pw = passwordStats(modelLines);
  const parts: Array<{ label: string; count: number }> = [];
  const counts: Record<string, number> = {
    '字母+数字+符号': pw.letterDigitSymbol,
    '字母+数字': pw.letterDigit,
    纯数字: pw.digits,
    纯字母: pw.letters,
    其他: pw.other,
  };
  for (const label of PASSWORD_PART_LABELS) {
    if (counts[label]) parts.push({ label, count: counts[label] });
  }
  let textLines = 0;
  let chars = 0;
  for (const l of modelLines) {
    if (l.kind !== 'text') continue;
    textLines += 1;
    chars += l.text.length;
  }
  return { lines: modelLines.length, textLines, chars, passwords: pw, parts, total: pw.total };
}

export type DocChangeSource = 'editor' | 'setDoc' | 'lock' | 'clear' | 'unlock' | 'tabs';

export interface DocState {
  doc: VaultDoc;
  dirty: boolean;
  locked: boolean;
  stats: DocStats;
}

function initialDoc(): VaultDoc {
  return normalizeVaultDoc(createSampleDoc());
}

const startDoc = initialDoc();
export const docState = reactive<DocState>({
  doc: startDoc,
  dirty: false,
  locked: false,
  stats: computeDocStats(activeTabOf(startDoc)?.lines ?? []),
});

let editor: XinEditor | null = null;
let applyingDoc = false;
// every keystroke used to deep-clone + serialize the whole vault here even
// though the only subscriber (save controller) ignores the payload. Notify without a snapshot.
const listeners = new Set<() => void>();

function emit(source: DocChangeSource): void {
  for (const cb of [...listeners]) cb();
  void source;
}

function ensureActiveTab(): VaultTab {
  let tab = activeTabOf(docState.doc);
  if (!tab) {
    tab = { id: makeId('tab'), name: t('密码本') || '密码本', order: 0, lines: [{ id: makeId('l'), kind: 'text', text: '', createdAt: utcSeconds() }] };
    docState.doc.tabs.push(tab);
    docState.doc.activeTabId = tab.id;
  }
  return tab;
}

/** Current document snapshot for `save_vault` (deep clone, customQuick, flattened unknown fields). */
export function getDoc(): VaultDoc {
  return serializeVaultDoc(cloneVaultDoc(docState.doc));
}

/** Reactive stats for the active tab (also exposed as `docState.stats`). */
export function getDocStats(): DocStats {
  return docState.stats;
}

export function isDirty(): boolean {
  return docState.dirty;
}

/** hook: called after a successful save. */
export function markSaved(): void {
  docState.dirty = false;
}

/** Subscribe to document changes (edits, setDoc, lock/clear). Returns unsubscribe. */
export function onChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Replace the whole document from outside (tab switch / unlock / load).
 * Syncs the editor without touching the undo stack history callback (history reset),
 * resets dirty unless `clean: false`, and notifies onChange listeners (unless `emit: false`).
 */
export function setDoc(raw: unknown, opts: { clean?: boolean; emit?: boolean } = {}): VaultDoc {
  const next = normalizeVaultDoc(raw);
  docState.doc = next;
  docState.locked = false;
  const lines = linesFromVault(activeTabOf(next)?.lines ?? []);
  docState.stats = computeDocStats(activeTabOf(next)?.lines ?? lines);
  docState.dirty = opts.clean === false;
  resetSearchUi();
  if (editor) {
    editor.setLocked(false);
    editor.setLines(lines, true, true);
    editor.setSearch('', -1);
  }
  if (opts.emit !== false) emit('setDoc');
  return getDoc();
}

/** Active tab display name (tabs will extend this). */
export function activeTabName(): string {
  return activeTabOf(docState.doc)?.name ?? (t('密码本') || '密码本');
}

/** Active tab model lines (for editor init / ). */
export function getActiveModelLines() {
  return linesFromVault(activeTabOf(docState.doc)?.lines ?? []);
}

/** Called by PaperSheet's editor callbacks.onChange after user edits / structural ops / undo-redo. */
export function handleEditorChange(): void {
  if (!editor || applyingDoc || docState.locked) return;
  const lines = editor.getLines();
  const tab = ensureActiveTab();
  const ts = utcSeconds();
  tab.lines = linesToVault(lines, tab.lines, ts);
  docState.doc.updatedAt = ts;
  docState.stats = computeDocStats(tab.lines);
  docState.dirty = true;
  if (searchState.query) refreshSearchCountsOnly();
  emit('editor');
}

export function attachEditor(ed: XinEditor): void {
  editor = ed;
}

/* ---------- global shortcuts (config.shortcuts + fixed undo/redo) ---------- */

function normalizeKeyName(raw: string): string {
 // e.key for Space is ' ', which trim() used to turn into '' before the
  // space check — a recorded Ctrl+Space shortcut could never fire.
  if (raw === ' ' || raw === 'Spacebar') return ' ';
  const k = raw.trim().toLowerCase();
  if (k === 'space' || k === '空格') return ' ';
  if (k === 'esc') return 'escape';
  return k;
}

/** Match a keyboard event against a shortcut string like `Ctrl+Shift+X` or `Ctrl+,`. */
export function matchShortcut(e: KeyboardEvent, spec: string): boolean {
  if (!spec) return false;
  const parsed = parseShortcutCombo(spec);
  if (!parsed) return false;
  const mods = parsed.mods;
  const needCtrl = mods.includes('Ctrl');
  const needShift = mods.includes('Shift');
  const needAlt = mods.includes('Alt');
  if (needCtrl !== (e.ctrlKey || e.metaKey)) return false;
  if (needShift !== e.shiftKey) return false;
  if (needAlt !== e.altKey) return false;
  return normalizeKeyName(e.key) === normalizeKeyName(parsed.key);
}

function focusSearchInput(): boolean {
  const input = document.querySelector('.searchbar input') as HTMLInputElement | null;
  if (!input) return false;
  input.focus();
  input.select();
  return true;
}

/** 抽屉 / 模态 / 自定义快捷输入弹窗打开时不拦截 Ctrl+Enter。 */
function hasBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return !!document.querySelector('.drawer.open, .modal-mask');
}

function handleGlobalKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (editor?.isComposing()) return;
  if (e.defaultPrevented) return;
  const sc = appConfigStore.config.shortcuts;
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName;
  const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  const inEditor = !!target?.closest?.('.cm-editor');

  if (e.key === 'Escape') {
    const hadMenu = !!editor?.getSlashState();
    editor?.closeSlash();
    editor?.closePlusMenu();
    if (!hadMenu && searchState.query) clearSearch();
    return;
  }
  // blocking overlays own keyboard handling; document-level shortcuts must not fire.
  // Swallow editor-style Ctrl/Meta chords on non-editable overlay controls so the
  // webview's native contenteditable undo/redo cannot reach the document behind the
  // overlay; overlay inputs keep their own native editing keys.
 // the settings shortcut is only allowed while the settings drawer itself is
  // open (to toggle it closed); any modal dialog above it still blocks it. Previously it ran
  // before this check and could open the drawer behind a confirm/recovery modal.
  const modalOverlay = !!document.querySelector('.modal-mask, .confirm-mask');
  if (modalOverlay) {
    const editable = inField || (target?.isContentEditable && !inEditor);
    if (!editable && (e.ctrlKey || e.metaKey)) e.preventDefault();
    return;
  }
  if (notifySettingsShortcut(e)) return;
  if (hasBlockingOverlay()) {
    const editable = inField || (target?.isContentEditable && !inEditor);
    if (!editable && (e.ctrlKey || e.metaKey)) e.preventDefault();
    return;
  }
  if (matchShortcut(e, sc.search)) {
    if (focusSearchInput()) e.preventDefault();
    return;
  }
  if (inField) return;
  if (target?.isContentEditable && !inEditor) return;
 // 非编辑态 Ctrl+Enter → 末尾新行（抽屉 / 模态 / 弹窗打开时不拦截；编辑中由 CM keymap 处理）
  if (
    (e.ctrlKey || e.metaKey) &&
    !e.shiftKey &&
    !e.altKey &&
    (e.key || '').toLowerCase() === 'enter' &&
    editor &&
    !editor.isLocked() &&
    !editor.getSlashState() &&
    !hasBlockingOverlay()
  ) {
    e.preventDefault();
    editor.appendNewLineAtEnd();
    return;
  }

  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === 't' && !e.shiftKey) {
      e.preventDefault();
      addTab({ startRename: true });
      return;
    }
    if (key === 'z') {
      e.preventDefault();
      if (e.shiftKey) editor?.redo();
      else editor?.undo();
      return;
    }
    if (key === 'y' && !e.shiftKey) {
      e.preventDefault();
      editor?.redo();
      return;
    }
    if (key === 'a' && !e.shiftKey && inEditor) {
      e.preventDefault();
      editor?.selectAll();
      return;
    }
  }
  if (!editor) return;
  if (matchShortcut(e, sc.bold)) {
    e.preventDefault();
    editor.applyFormat('b');
    return;
  }
  if (matchShortcut(e, sc.italic)) {
    e.preventDefault();
    editor.applyFormat('i');
    return;
  }
  if (matchShortcut(e, sc.del)) {
    e.preventDefault();
    editor.applyFormat('s');
    return;
  }
  if (matchShortcut(e, sc.strike)) {
    e.preventDefault();
    editor.strikeCurrent();
    return;
  }
  if (matchShortcut(e, sc.divider)) {
    e.preventDefault();
    editor.insertDivider();
  }
}

/* ---------- shortcut config ---------- */

type SettingsShortcutListener = () => void;
const settingsShortcutListeners = new Set<SettingsShortcutListener>();

/** /settings drawer registers here so the configurable `settings` shortcut can toggle it. */
export function onSettingsShortcut(cb: SettingsShortcutListener): () => void {
  settingsShortcutListeners.add(cb);
  return () => settingsShortcutListeners.delete(cb);
}

function notifySettingsShortcut(e: KeyboardEvent): boolean {
  if (!settingsShortcutListeners.size) return false;
  if (!matchShortcut(e, appConfigStore.config.shortcuts.settings)) return false;
  e.preventDefault();
  for (const cb of [...settingsShortcutListeners]) cb();
  return true;
}

export function getShortcuts(): ShortcutMap {
  return { ...appConfigStore.config.shortcuts };
}

/** Validate + persist one configurable action to config store; toasts success or the reason. */
export function setShortcut(action: ShortcutAction, rawCombo: string): ShortcutApplyResult {
  const result = applyShortcut(appConfigStore.config.shortcuts, action, rawCombo);
  if (!result.ok) {
    showToast(tDynamic(shortcutFailureMessage(result)));
    return result;
  }
  appConfigStore.setConfig({ shortcuts: result.shortcuts });
  showToast(tDynamic(`快捷键已更新：${shortcutLabel(action)} → ${result.combo}`));
  return result;
}

const MODIFIER_ONLY_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Dead', 'OS']);

/**
 * Capture helper for the settings drawer: Esc cancels and pure modifier keydowns are
 * silently; other invalid combos toast the requirement.
 */
export function setShortcutFromEvent(action: ShortcutAction, e: KeyboardEvent): ShortcutApplyResult {
  if (e.key === 'Escape' || MODIFIER_ONLY_KEYS.has(e.key)) {
    return { ok: false, reason: 'invalid' };
  }
  const combo = comboFromEvent(e);
  if (!combo) {
    showToast(t('快捷键需包含 Ctrl 或 Alt，或使用 F1–F12'));
    return { ok: false, reason: 'invalid' };
  }
  return setShortcut(action, combo);
}

export function resetShortcuts(): ShortcutMap {
  const next = defaultShortcuts();
  appConfigStore.setConfig({ shortcuts: next });
  showToast(t('快捷键已恢复默认'));
  return getShortcuts();
}

export function shortcutConfigError(action: ShortcutAction, rawCombo: string): string | null {
  const probe = applyShortcut(appConfigStore.config.shortcuts, action, rawCombo);
  return probe.ok ? null : shortcutFailureMessage(probe);
}

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', handleGlobalKeydown);
}

export function detachEditor(ed: XinEditor): void {
  if (editor === ed) editor = null;
}

export function getEditor(): XinEditor | null {
  return editor;
}

/** lock screen — clear editor content + undo stack, wipe plaintext lines from memory. */
export function lockAndClear(): void {
  editor?.lockAndClear();
  resetSearchUi();
  docState.locked = true;
  const ts = utcSeconds();
  for (const tab of docState.doc.tabs) {
    tab.lines = [{ id: makeId('l'), kind: 'text', text: '', createdAt: ts }];
  }
  docState.doc.updatedAt = ts;
  docState.stats = computeDocStats([{ kind: 'text', text: '' }]);
  emit('lock');
}

export function unlock(): void {
  docState.locked = false;
  editor?.setLocked(false);
  emit('unlock');
}

/** make the editor read-only during a blocking save/lock/close flight. */
export function setEditorReadOnly(readOnly: boolean): void {
  if (docState.locked) return;
  editor?.setLocked(readOnly);
}

/**
 * lock/restore/corrupt: wipe all plaintext from the in-memory session (document lines,
 * tabs metadata, custom quick inputs, undo stack, reactive stores). Used before leaving
 * the app screen; the next successful unlock repopulates via `setDoc(result.doc)`.
 */
export function wipeSensitive(): void {
  editor?.lockAndClear();
  resetSearchUi();
  docState.locked = true;
  applyingDoc = true;
  try {
  } finally {
    applyingDoc = false;
  }
  docState.doc = normalizeVaultDoc(null);
  docState.stats = computeDocStats([]);
  docState.dirty = false;
  emit('lock');
}

/** / reset: clear the active document content + undo stack (keeps tabs metadata & customQuick). */
export function clearDocument(): void {
  const ts = utcSeconds();
  const tab = ensureActiveTab();
  tab.lines = [{ id: makeId('l'), kind: 'text', text: '', createdAt: ts }];
  docState.doc.updatedAt = ts;
  docState.stats = computeDocStats(tab.lines);
  if (editor) {
    editor.setLocked(false);
    editor.clearDoc();
  }
  resetSearchUi();
  docState.dirty = false;
  emit('clear');
}

/* ---------- 多标签页 / 全局搜索 ---------- */

type TabRenameRequestListener = (tabId: string) => void;
const tabRenameListeners = new Set<TabRenameRequestListener>();

/** App/TabStrip subscribes to start inline rename (new tab Ctrl+T / + click). */
export function onTabRenameRequest(cb: TabRenameRequestListener): () => void {
  tabRenameListeners.add(cb);
  return () => tabRenameListeners.delete(cb);
}

function requestTabRename(tabId: string): void {
  for (const cb of [...tabRenameListeners]) cb(tabId);
}

function activeTabIdInternal(): string | null {
  return activeTabOf(docState.doc)?.id ?? null;
}

export function getActiveTabId(): string | null {
  return activeTabIdInternal();
}

export interface TabListItem {
  id: string;
  name: string;
  order: number;
  active: boolean;
}

export function getTabList(): TabListItem[] {
  const active = activeTabIdInternal();
  return sortTabs(docState.doc.tabs).map((tab) => ({
    id: tab.id,
    name: tab.name,
    order: tab.order,
    active: tab.id === active,
  }));
}

/** Flush the live editor lines into the active VaultTab (does not emit / touch dirty). */
function flushActiveTabToDoc(ts: string = utcSeconds()): void {
  if (!editor || applyingDoc || docState.locked) return;
  const tab = activeTabOf(docState.doc);
  if (!tab) return;
  tab.lines = linesToVault(editor.getLines(), tab.lines, ts);
}

function computeCurrentSearch(): SearchComputation {
  return searchVaultTabs(sortTabs(docState.doc.tabs), searchState.query);
}

function applyComputedSearch(res: SearchComputation): void {
  searchState.perTab = res.perTab;
  searchState.total = res.total;
  searchState.tabsWith = res.tabsWith;
}

function activeSearchHitIndex(): number {
  const active = activeTabIdInternal();
  return searchState.hitTabId && searchState.hitTabId === active ? searchState.hitIndex : -1;
}

function syncEditorSearch(scroll = false): void {
  if (!editor) return;
  const idx = activeSearchHitIndex();
  editor.setSearch(searchState.query, idx);
  if (scroll && idx >= 0) editor.setSearchHit(idx, true);
}

/** Recompute global search counters only; safe to call inside an editor update. */
function refreshSearchCountsOnly(): void {
  if (!searchState.query) {
    searchState.perTab = {};
    searchState.total = 0;
    searchState.tabsWith = 0;
    searchState.hitTabId = null;
    searchState.hitIndex = -1;
    return;
  }
  const res = computeCurrentSearch();
  applyComputedSearch(res);
  const active = activeTabIdInternal();
  if (searchState.hitTabId) {
    const count = res.perTab[searchState.hitTabId] ?? 0;
    if (count <= 0) {
      searchState.hitTabId = null;
      searchState.hitIndex = -1;
    } else if (searchState.hitIndex < 0) {
      searchState.hitIndex = 0;
    } else if (searchState.hitIndex >= count) {
      searchState.hitIndex = count - 1;
    }
  } else if (active && (res.perTab[active] ?? 0) > 0) {
    searchState.hitTabId = active;
    searchState.hitIndex = 0;
  }
}

/** Clear search query + highlights + current hit (does not touch doc / dirty). */
function resetSearchUi(): void {
  resetSearchState();
  editor?.setSearch('', -1);
}

/** Clear the search bar query and all highlights; `focusEditor` restores the editor cursor. */
export function clearSearch(opts: { focusEditor?: boolean } = {}): void {
  resetSearchUi();
  if (opts.focusEditor) editor?.focusEditor();
}

/** update global query (from SearchBar input or hooks); recompute counts & highlights. */
export function setSearchQuery(rawQuery: string): void {
  const q = String(rawQuery ?? '');
  searchState.query = q;
  if (!q) {
    searchState.perTab = {};
    searchState.total = 0;
    searchState.tabsWith = 0;
    searchState.hitTabId = null;
    searchState.hitIndex = -1;
    editor?.setSearch('', -1);
    return;
  }
  const res = computeCurrentSearch();
  applyComputedSearch(res);
  const active = activeTabIdInternal();
  if (active && (res.perTab[active] ?? 0) > 0) {
    searchState.hitTabId = active;
    searchState.hitIndex = 0;
  } else {
    searchState.hitTabId = null;
    searchState.hitIndex = -1;
  }
  if (editor) editor.setSearch(q, activeSearchHitIndex());
}

function setHitForTab(tabId: string, index: number, scroll: boolean): void {
  searchState.hitTabId = tabId;
  searchState.hitIndex = index;
  if (tabId === activeTabIdInternal()) editor?.setSearchHit(index, scroll);
}

/**
 * move to previous/next hit. Within active tab first, then across tabs with hits
 * (wrap-around). Switches tabs when crossing a tab boundary and scrolls the hit into view.
 */
export function searchStep(dir: 1 | -1): boolean {
  if (!searchState.query) return false;
  const tabs = sortTabs(docState.doc.tabs);
  const res = searchVaultTabs(tabs, searchState.query);
  applyComputedSearch(res);
  if (!res.total) return false;
  const active = activeTabIdInternal();
  const activeMatches = active ? res.matchesByTab[active] ?? [] : [];
  if (active && activeMatches.length > 0) {
    const current = searchState.hitTabId === active ? searchState.hitIndex : dir > 0 ? -1 : activeMatches.length;
    const nextIdx = current + dir;
    if (nextIdx >= 0 && nextIdx < activeMatches.length) {
      setHitForTab(active, nextIdx, true);
      return true;
    }
    const targetId = nextMatchingTabId(tabs, res.matchesByTab, active, dir);
    if (!targetId) return false;
    if (targetId === active) {
      setHitForTab(active, dir > 0 ? 0 : activeMatches.length - 1, true);
      return true;
    }
    const targetMatches = res.matchesByTab[targetId] ?? [];
    switchToTabInternal(targetId, { hitIndex: dir > 0 ? 0 : targetMatches.length - 1, scroll: true });
    return true;
  }
  const targetId = nextMatchingTabId(tabs, res.matchesByTab, active, dir);
  if (!targetId) return false;
  const targetMatches = res.matchesByTab[targetId] ?? [];
  const idx = dir > 0 ? 0 : targetMatches.length - 1;
  if (targetId !== active) {
    switchToTabInternal(targetId, { hitIndex: idx, scroll: true });
  } else {
    setHitForTab(targetId, idx, true);
  }
  return true;
}

export function searchNext(): boolean {
  return searchStep(1);
}

export function searchPrev(): boolean {
  return searchStep(-1);
}

function switchToTabInternal(
  id: string,
  opts: { hitIndex?: number; scroll?: boolean; flush?: boolean } = {},
): boolean {
  if (docState.locked) return false;
  const tabs = sortTabs(docState.doc.tabs);
  const target = findTabById(tabs, id);
  if (!target) return false;
  const activeId = activeTabIdInternal();
  if (target.id === activeId) {
    if (opts.hitIndex !== undefined) setHitForTab(target.id, opts.hitIndex, !!opts.scroll);
    return false;
  }
  if (opts.flush !== false) flushActiveTabToDoc();
  const ts = utcSeconds();
  docState.doc.activeTabId = target.id;
  docState.doc.updatedAt = ts;
  if (editor) editor.setLines(linesFromVault(target.lines), true, true);
  docState.stats = computeDocStats(target.lines);
  docState.dirty = true;
  if (searchState.query) {
    const res = computeCurrentSearch();
    applyComputedSearch(res);
    const count = res.perTab[target.id] ?? 0;
    if (count > 0) {
      const idx = opts.hitIndex !== undefined ? Math.max(0, Math.min(count - 1, opts.hitIndex)) : 0;
      searchState.hitTabId = target.id;
      searchState.hitIndex = idx;
    } else {
      searchState.hitTabId = null;
      searchState.hitIndex = -1;
    }
    syncEditorSearch(!!opts.scroll);
  } else if (editor) {
    editor.setSearch('', -1);
  }
  emit('tabs');
  return true;
}

/** switch to another tab (flushes current editor lines first; keeps search query). */
export function switchTab(id: string): boolean {
  return switchToTabInternal(id);
}

/** create a blank tab, switch to it, and clear search (name default localized). */
export function addTab(opts: { startRename?: boolean } = {}): string {
  if (docState.locked) return '';
  flushActiveTabToDoc();
  const ts = utcSeconds();
  const tab = createVaultTab(t('我的密码') || '我的密码', { order: nextTabOrder(docState.doc.tabs), now: ts });
  docState.doc.tabs.push(tab);
  docState.doc.activeTabId = tab.id;
  docState.doc.updatedAt = ts;
  resetSearchUi();
  if (editor) editor.setLines(linesFromVault(tab.lines), true, true);
  docState.stats = computeDocStats(tab.lines);
  docState.dirty = true;
  emit('tabs');
  if (opts.startRename) requestTabRename(tab.id);
  return tab.id;
}

/** rename a tab (trim + max 16 chars; empty/whitespace reverts; duplicates allowed). */
export function renameTab(id: string, rawName: string): boolean {
  if (docState.locked) return false;
  const tab = findTabById(sortTabs(docState.doc.tabs), id);
  if (!tab) return false;
  const name = normalizeTabName(rawName);
  if (!name || name === tab.name) return false;
  tab.name = name;
  docState.doc.updatedAt = utcSeconds();
  docState.dirty = true;
  emit('tabs');
  return true;
}

/** move tab to an absolute index (0-based final position). */
export function moveTab(id: string, toIndex: number): boolean {
  if (docState.locked) return false;
  const next = moveTabInArray(docState.doc.tabs, id, toIndex);
  if (!next) return false;
  docState.doc.tabs = next;
  docState.doc.updatedAt = utcSeconds();
  docState.dirty = true;
  emit('tabs');
  return true;
}

export function moveTabBy(id: string, dir: number): boolean {
  if (docState.locked) return false;
  const tabs = sortTabs(docState.doc.tabs);
  const idx = tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return false;
  const step = dir < 0 ? -1 : 1;
  return moveTab(id, idx + step);
}

/**
 * delete a tab. If it was active, activate the adjacent remaining tab (or create a
 * blank tab when it was the last one). Not part of the editor undo stack.
 */
export function deleteTab(id: string): boolean {
  if (docState.locked) return false;
  const tabs = sortTabs(docState.doc.tabs);
  const idx = tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return false;
  flushActiveTabToDoc();
  const activeId = activeTabIdInternal();
  const wasActive = activeId === id;
  const ts = utcSeconds();
  const remaining = tabs.filter((tab) => tab.id !== id);
  if (!remaining.length) {
    const fresh = createVaultTab(t('我的密码') || '我的密码', { order: 0, now: ts });
    docState.doc.tabs = [fresh];
    docState.doc.activeTabId = fresh.id;
    if (editor) editor.setLines(linesFromVault(fresh.lines), true, true);
    docState.stats = computeDocStats(fresh.lines);
  } else {
    reindexTabOrders(remaining);
    docState.doc.tabs = remaining;
    if (wasActive) {
      const nextActive = remaining[Math.min(idx, remaining.length - 1)];
      docState.doc.activeTabId = nextActive.id;
      if (editor) editor.setLines(linesFromVault(nextActive.lines), true, true);
      docState.stats = computeDocStats(nextActive.lines);
    } else {
      const active = activeTabOf(docState.doc);
      if (active) docState.doc.activeTabId = active.id;
    }
  }
  docState.doc.updatedAt = ts;
  docState.dirty = true;
  if (searchState.query) {
    const res = computeCurrentSearch();
    applyComputedSearch(res);
    const active = activeTabIdInternal();
    const activeCount = active ? res.perTab[active] ?? 0 : 0;
    const hitInvalid = !searchState.hitTabId || searchState.hitTabId === id || searchState.hitTabId === active && searchState.hitIndex < 0;
    if (wasActive || hitInvalid) {
      if (active && activeCount > 0) {
        searchState.hitTabId = active;
        searchState.hitIndex = 0;
      } else {
        searchState.hitTabId = null;
        searchState.hitIndex = -1;
      }
    }
    syncEditorSearch(false);
  } else if (editor) {
    editor.setSearch('', -1);
  }
  emit('tabs');
  return true;
}

/** remove struck-through old lines from a tab; active-tab change is undoable in editor. */
export function clearOldLines(tabId: string): number {
  if (docState.locked) return 0;
  const tab = findTabById(sortTabs(docState.doc.tabs), tabId);
  if (!tab) return 0;
  const activeId = activeTabIdInternal();
  const ts = utcSeconds();
  if (tabId === activeId) flushActiveTabToDoc(ts);
  const removed = tab.lines.filter((line) => line.kind === 'text' && line.old).length;
  if (!removed) return 0;
  const kept = tab.lines.filter((line) => !(line.kind === 'text' && line.old));
  if (!kept.length) kept.push(createEmptyLine(ts));
  tab.lines = kept;
  if (tabId === activeId) {
    editor?.setLines(linesFromVault(kept), false, true);
    docState.stats = computeDocStats(kept);
  }
  docState.doc.updatedAt = ts;
  docState.dirty = true;
  if (searchState.query) {
    refreshSearchCountsOnly();
    syncEditorSearch(false);
  }
  showToast(tDynamic(`已清除 ${removed} 行旧行`));
  emit('tabs');
  return removed;
}

/* ---------- e2e / dev hooks on window.__xinlock_lite ---------- */

export interface XinlockLiteEditorHooks {
  getDoc: () => VaultDoc;
  setDoc: (doc: unknown) => VaultDoc;
  getStats: () => DocStats;
  isDirty: () => boolean;
  markSaved: () => void;
  editorState: () => EditorSnapshot;
  setLines: (lines: unknown[], resetHistory?: boolean) => void;
  focus: () => void;
  typeAt: (line: number, col: number) => void;
  applyFormat: (k: 'b' | 'i' | 's') => void;
  strike: () => void;
  insertDivider: () => void;
  undo: () => void;
  redo: () => void;
  clearHistory: () => void;
  quickInsert: (token: string) => void;
  quickTemplate: (id?: string) => void;
  setBaseline: (b: boolean) => void;
  setSearch: (q: string) => void;
  getToast: () => { text: string; at: number };
  getSlash: () => unknown;
  selectByLineCol: (a: [number, number], b?: [number, number]) => void;
  focusSearch: () => void;
  isComposing: () => boolean;
  lock: () => void;
  unlock: () => void;
  clearDoc: () => void;
  getTabs: () => TabListItem[];
  activeTabId: () => string | null;
  addTab: (opts?: { startRename?: boolean }) => string;
  switchTab: (id: string) => boolean;
  renameTab: (id: string, name: string) => boolean;
  deleteTab: (id: string) => boolean;
  moveTab: (id: string, toIndex: number) => boolean;
  moveTabBy: (id: string, dir: number) => boolean;
  clearOld: (id: string) => number;
  getSearch: () => { query: string; perTab: Record<string, number>; total: number; tabsWith: number; hitTabId: string | null; hitIndex: number };
  searchNext: () => boolean;
  searchPrev: () => boolean;
  clearSearch: () => void;
  getShortcuts: () => ShortcutMap;
  setShortcut: (action: ShortcutAction, combo: string) => ShortcutApplyResult;
  resetShortcuts: () => ShortcutMap;
}

declare global {
  interface Window {
    __xinlock_lite?: Record<string, unknown>;
  }
}

function installHooks(): void {
  if (typeof window === 'undefined') return;
 // test hooks must not exist in the shipped Tauri app.
  if (isTauriRuntime()) return;
  const base = window.__xinlock_lite ?? {};
  const hooks: XinlockLiteEditorHooks = {
    getDoc: () => getDoc(),
    setDoc: (doc) => setDoc(doc, { clean: true, emit: true }),
    getStats: () => ({ ...docState.stats, passwords: { ...docState.stats.passwords }, parts: docState.stats.parts.map((p) => ({ ...p })) }),
    isDirty: () => docState.dirty,
    markSaved: () => markSaved(),
    editorState: () => {
      if (!editor) throw new Error('editor not mounted');
      return editor.snapshot();
    },
    setLines: (lines, resetHistory = true) => {
      if (!editor) throw new Error('editor not mounted');
      editor.setLines(lines as never, resetHistory);
    },
    focus: () => editor?.focusEditor(),
    typeAt: (line, col) => editor?.focusCursor(line, col),
    applyFormat: (k) => editor?.applyFormat(k),
    strike: () => editor?.strikeCurrent(),
    insertDivider: () => editor?.insertDivider(),
    undo: () => editor?.undo(),
    redo: () => editor?.redo(),
    clearHistory: () => editor?.clearHistory(),
    quickInsert: (token) => editor?.quickInsertToken(token),
    quickTemplate: (id = 'ai') => editor?.quickInsertTemplate(id),
    setBaseline: (b) => editor?.setBaseline(b),
    setSearch: (q) => setSearchQuery(q),
    getToast: () => ({ text: toastState.text, at: toastState.at }),
    getSlash: () => editor?.getSlashState() ?? null,
    selectByLineCol: (a, b) => {
      if (!editor) return;
      const anchor = { line: a[0], col: a[1] };
      const head = b ? { line: b[0], col: b[1] } : anchor;
      editor.setSelectionByLineCol(anchor, head);
      editor.focusEditor();
    },
    focusSearch: () => {
      const input = document.querySelector('.searchbar input') as HTMLInputElement | null;
      if (input) {
        input.focus();
        input.select();
      }
    },
    isComposing: () => editor?.isComposing() ?? false,
          lock: () => lockAndClear(),
    unlock: () => unlock(),
    clearDoc: () => clearDocument(),
    getTabs: () => getTabList(),
    activeTabId: () => getActiveTabId(),
    addTab: (opts) => addTab(opts),
    switchTab: (id) => switchTab(id),
    renameTab: (id, name) => renameTab(id, name),
    deleteTab: (id) => deleteTab(id),
    moveTab: (id, toIndex) => moveTab(id, toIndex),
    moveTabBy: (id, dir) => moveTabBy(id, dir),
    clearOld: (id) => clearOldLines(id),
    getSearch: () => ({ ...searchState, perTab: { ...searchState.perTab } }),
    searchNext: () => searchNext(),
    searchPrev: () => searchPrev(),
    clearSearch: () => clearSearch(),
    getShortcuts: () => getShortcuts(),
    setShortcut: (action, combo) => setShortcut(action, combo),
    resetShortcuts: () => resetShortcuts(),
  };
  window.__xinlock_lite = { ...base, ...hooks };
  void hideToast;
}

installHooks();
