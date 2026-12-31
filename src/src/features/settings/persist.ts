/**
 * config load/save chain
 * - apply edits to the reactive store + DOM immediately (setConfig/setLang/applyConfigToDom)
 * - debounce set_config (150ms), coalesce rapid edits, serialize in-flight saves and keep only
 *   the latest snapshot while one is in flight
 * - never send the Rust-owned `window` field back to the backend
 * - failure is a non-blocking toast; the local setting stays applied
 *
 * Load uses `markConfigLoaded()` after `replaceConfig()` so boot/unlock does not echo a save.
 */
import { watch, type WatchStopHandle } from 'vue';
import { bridge } from '../../bridge.ts';
import { setLang, t } from '../../i18n/index.ts';
import { showToast } from '../ui/toast.ts';
import { applyConfigToDom } from './apply.ts';
import { appConfigStore } from './store.ts';
import type { AppConfig } from './types.ts';

export const CONFIG_SAVE_DELAY_MS = 150;

type SavePayload = Omit<AppConfig, 'window'>;

let timer: ReturnType<typeof setTimeout> | null = null;
let pending: SavePayload | null = null;
let active: Promise<void> | null = null;
let lastSavedKey = '';
let stopWatch: WatchStopHandle | null = null;

function payloadOf(cfg: AppConfig): SavePayload {
  const { window: _window, ...rest } = cfg;
  return rest;
}

function currentPayload(): SavePayload {
  return payloadOf(appConfigStore.snapshot());
}

function payloadKey(p: SavePayload): string {
  return JSON.stringify(p);
}

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

async function drainSaves(): Promise<void> {
  while (pending) {
    const snap = pending;
    pending = null;
    const key = payloadKey(snap);
    if (key === lastSavedKey) continue;
    try {
      await bridge.set_config(snap as AppConfig);
      lastSavedKey = key;
    } catch {
      // Non-blocking: keep local edits applied and let a later edit retry.
      showToast(t('设置保存失败'));
    }
  }
}

function kick(): Promise<void> {
  if (active) return active;
  active = drainSaves().finally(() => {
    active = null;
  });
  return active;
}

/** Queue the current snapshot after the debounce window (newer edits replace older pending ones). */
export function scheduleConfigSave(): void {
  pending = currentPayload();
  clearTimer();
  timer = setTimeout(() => {
    timer = null;
    void kick();
  }, CONFIG_SAVE_DELAY_MS);
}

/** Send any pending/current config now, serialized with an in-flight save. Safe to await before lock/close. */
export async function flushConfigSave(): Promise<void> {
  clearTimer();
  pending = currentPayload();
  while (pending || active) {
    await kick();
  }
}

/**
 * Apply one setting immediately (runtime + DOM + language) and queue persistence.
 * Used by all drawer controls; the store watcher also covers PaperSheet/shortcut edits.
 */
export function applyConfigPatch(patch: Partial<AppConfig>): AppConfig {
  const next = appConfigStore.setConfig(patch);
  setLang(next.lang);
  applyConfigToDom(next);
  scheduleConfigSave();
  return next;
}

/**
 * restore defaults while keeping the current UI language. VaultDoc, custom quick items,
 * and Rust-owned window geometry are deliberately untouched (window is stripped from saves).
 */
export function resetConfigToDefaults(): AppConfig {
  const keepLang = appConfigStore.config.lang;
  const keepWindow = appConfigStore.config.window ? { ...appConfigStore.config.window } : undefined;
  appConfigStore.resetConfig();
  const keep: Partial<AppConfig> = {};
  if (appConfigStore.config.lang !== keepLang) keep.lang = keepLang;
  if (keepWindow) keep.window = keepWindow;
  if (Object.keys(keep).length) appConfigStore.setConfig(keep);
  setLang(appConfigStore.config.lang);
  applyConfigToDom(appConfigStore.config);
  scheduleConfigSave();
  showToast(t('已恢复默认配置与主题'));
  return appConfigStore.config;
}

/** Called after boot/unlock loads config from the bridge: establish the persisted baseline. */
export function markConfigLoaded(): void {
  clearTimer();
  pending = null;
  lastSavedKey = payloadKey(currentPayload());
}

/** Watch runtime config mutations (shortcut edits, quickbar collapse, debug hooks) while unlocked. */
export function startConfigPersistence(): void {
  if (stopWatch) return;
  stopWatch = watch(
    () => appConfigStore.config,
    () => {
      scheduleConfigSave();
    },
    { deep: true, flush: 'sync' },
  );
}

export function stopConfigPersistence(): void {
  stopWatch?.();
  stopWatch = null;
}

/** Drop a queued debounce (used on app unmount/tests; lock/close call flushConfigSave instead). */
export function discardPendingConfigSave(): void {
  clearTimer();
  pending = null;
}

/** Test helper: clear watcher, timers, in-flight cache and baseline. */
export function resetConfigPersistenceForTests(): void {
  stopConfigPersistence();
  clearTimer();
  pending = null;
  lastSavedKey = '';
  active = null;
}
