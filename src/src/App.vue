<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, watchEffect } from 'vue';
import TitleBar from './ui/TitleBar.vue';
import TabStrip from './ui/TabStrip.vue';
import SearchBar from './ui/SearchBar.vue';
import PaperSheet from './ui/PaperSheet.vue';
import StatusBar from './ui/StatusBar.vue';
import Toast from './ui/Toast.vue';
import ConfirmDialog from './ui/ConfirmDialog.vue';
import FirstRunScreen from './ui/auth/FirstRunScreen.vue';
import UnlockScreen from './ui/auth/UnlockScreen.vue';
import RecoveryScreen from './ui/auth/RecoveryScreen.vue';
import RecoveryShowScreen from './ui/auth/RecoveryShowScreen.vue';
import CorruptRestoreScreen from './ui/auth/CorruptRestoreScreen.vue';
import SettingsDrawer from './ui/SettingsDrawer.vue';
import SaveFailureDialog from './ui/SaveFailureDialog.vue';
import AuthCloseConfirm from './ui/AuthCloseConfirm.vue';
import { t, tDynamic, setLang } from './i18n/index.ts';
import { APP_VERSION } from './version.ts';
import { retrySave, saveNow, saveState } from './features/save/controller.ts';
import { requestProtectedClose, saveGuardState } from './features/save/guard.ts';
import { bridge, isTauriRuntime } from './bridge.ts';
import { isWindowInteractive, startWindowDragOnMouseDown } from './features/window/drag.ts';
import * as session from './editor/session.ts';
import { appConfigStore } from './features/settings/store.ts';
import { applyConfigToDom } from './features/settings/apply.ts';
import {
  discardPendingConfigSave,
  startConfigPersistence,
  stopConfigPersistence,
} from './features/settings/persist.ts';
import {
  docState,
  matchShortcut,
  addTab,
  switchTab,
  renameTab,
  deleteTab,
  moveTab,
  clearOldLines,
  onSettingsShortcut,
  onTabRenameRequest,
} from './editor/session.ts';
import { activeTabOf } from './editor/doc.ts';
import { displayTabName, sortTabs } from './features/tabs/model.ts';
import { searchState } from './features/search/store.ts';
import {
  authState,
  boot,
  lockNoteText,
  lockNow,
  retryBoot,
  toggleLanguage,
  updateAutoLockMinutes,
} from './features/auth/store.ts';
import type { ShellTab } from './ui/TabStrip.vue';

const config = appConfigStore.config;
const drawerOpen = ref(false);

const tabStripRef = ref<InstanceType<typeof TabStrip> | null>(null);
let offTabRename: (() => void) | null = null;
let offSettingsShortcut: (() => void) | null = null;
let offCloseRequested: (() => void) | null = null;
let appUnmounted = false;
/**
 * 原生关闭请求（Alt+F4 / 任务栏关闭 / 系统菜单关闭）统一入口。
 * 应用屏走保存保护流程（`requestProtectedClose` 自带重复请求守卫）；
 * 恢复密钥展示屏（recovery-show / recovery-show-new）弹关闭确认；
 * 其余认证屏（无未保存文档）直接 `window_close()`。
 */
function handleCloseRequested(): void {
  if (screen.value === 'app') {
    void requestProtectedClose();
  } else if (isRecoveryShowScreen.value) {
    openAuthCloseConfirm(document.getElementById('auth-btn-close'));
  } else {
    closeAuthDirectly();
  }
}


// F-按行数组引用缓存 oldCount（WeakMap）；未编辑标签页每键不再全量 filter 扫描。
const oldCountCache = new WeakMap<object, number>();
function oldCountOf(lines: readonly { kind: string; old?: boolean }[]): number {
  const key = lines as unknown as object;
  const hit = oldCountCache.get(key);
  if (hit !== undefined) return hit;
  let count = 0;
  for (const line of lines) {
    if (line.kind === 'text' && line.old) count += 1;
  }
  oldCountCache.set(key, count);
  return count;
}

const tabs = computed<ShellTab[]>(() =>
  sortTabs(docState.doc.tabs).map((tab) => ({
    id: tab.id,
    name: tab.name,
    badge: searchState.perTab[tab.id] || 0,
    oldCount: oldCountOf(tab.lines),
  })),
);

const activeIndex = computed(() => {
  const activeId = activeTabOf(docState.doc)?.id;
  const idx = tabs.value.findIndex((tab) => tab.id === activeId);
  return idx >= 0 ? idx : 0;
});

type ConfirmState =
  | { kind: 'delete'; tabId: string; title: string; message: string; confirmLabel: string }
  | { kind: 'clear-old'; tabId: string; title: string; message: string; confirmLabel: string };
const confirm = ref<ConfirmState | null>(null);

function onTabCreate(): void {
  addTab({ startRename: true });
}

function onTabSelect(id: string): void {
  switchTab(id);
}

function onTabRename(id: string, name: string): void {
  renameTab(id, name);
}

function onTabMove(id: string, toIndex: number): void {
  moveTab(id, toIndex);
}

function requestTabDelete(id: string): void {
  const tab = sortTabs(docState.doc.tabs).find((item) => item.id === id);
  if (!tab) return;
  const last = docState.doc.tabs.length <= 1;
  confirm.value = {
    kind: 'delete',
    tabId: id,
    title: tDynamic(`删除「${displayTabName(tab.name)}」？`),
    message: last
      ? t('这是最后一个标签页，删除后会新建一页空白页面。')
      : t('这一页的全部内容会一并删除。仍可从备份恢复。'),
    confirmLabel: t('确认删除'),
  };
}

function requestClearOld(id: string): void {
  const tab = sortTabs(docState.doc.tabs).find((item) => item.id === id);
  if (!tab) return;
  const count = tab.lines.filter((line) => line.kind === 'text' && line.old).length;
  if (!count) return;
  confirm.value = {
    kind: 'clear-old',
    tabId: id,
    title: t('清除划线旧行？'),
    message: tDynamic(`将删除「${displayTabName(tab.name)}」中 ${count} 行划线旧行，保留当前有效内容。此操作可用 Ctrl+Z 撤销。`),
    confirmLabel: t('清除'),
  };
}

function onConfirmDialog(): void {
  const pending = confirm.value;
  confirm.value = null;
  if (!pending) return;
  if (pending.kind === 'delete') deleteTab(pending.tabId);
  else clearOldLines(pending.tabId);
}

function onCancelDialog(): void {
  confirm.value = null;
}

const stats = computed(() => ({ total: docState.stats.total, parts: docState.stats.parts }));
const dirty = computed(() => docState.dirty);

const statusHints = computed(() => {
  const sc = config.shortcuts;
  return tDynamic(`${sc.search} 搜索 ｜ ${sc.strike} 划掉续行 ｜ ${sc.divider} 分隔线 ｜ Ctrl+Enter 新行 ｜ 双击标签改名`);
});
const screen = computed(() => authState.screen);
const isAuthScreen = computed(() => screen.value !== 'app');
// 关闭确认弹窗仅用于恢复密钥展示屏（首次设置后 / 重置或轮换后）。
const isRecoveryShowScreen = computed(
  () => screen.value === 'recovery-show' || screen.value === 'recovery-show-new',
);
const authMaximized = ref(false);
let authUnlisten: (() => void) | null = null;
function onAuthMouseDown(e: MouseEvent): void {
  if (!isAuthScreen.value) return;
  startWindowDragOnMouseDown(e, authMaximized.value);
}
function onAuthDblClick(e: MouseEvent): void {
  if (!isAuthScreen.value) return;
  if (isWindowInteractive(e.target)) return;
  void authToggleMaximize();
}
async function authMinimize(): Promise<void> {
  try {
    await bridge.window_minimize();
  } catch {
    /* WINDOW_ERROR: keep window usable */
  }
}
async function authToggleMaximize(): Promise<void> {
  try {
    authMaximized.value = Boolean(await bridge.window_toggle_maximize());
  } catch {
    /* WINDOW_ERROR: keep current icon state */
  }
}
const authCloseConfirmOpen = ref(false);
let authCloseTrigger: HTMLElement | null = null;
function closeAuthDirectly(): void {
  void bridge.window_close().catch(() => undefined);
}
function openAuthCloseConfirm(trigger: HTMLElement | null = null): void {
  if (!isRecoveryShowScreen.value || authCloseConfirmOpen.value) return;
  const active = document.activeElement;
  authCloseTrigger = trigger ?? (active instanceof HTMLElement && active !== document.body ? active : null);
  authCloseConfirmOpen.value = true;
  void nextTick(() => {
    document.getElementById('auth-close-cancel')?.focus();
  });
}
function onAuthCloseClick(e: MouseEvent): void {
  if (!isRecoveryShowScreen.value) {
    closeAuthDirectly();
    return;
  }
  const trigger = e.currentTarget;
  openAuthCloseConfirm(trigger instanceof HTMLElement ? trigger : null);
}
function cancelAuthClose(): void {
  if (!authCloseConfirmOpen.value) return;
  authCloseConfirmOpen.value = false;
  const trigger = authCloseTrigger;
  authCloseTrigger = null;
  void nextTick(() => {
    if (trigger?.isConnected) {
      trigger.focus();
      return;
    }
    document.getElementById('auth-btn-close')?.focus();
  });
}
async function confirmAuthClose(): Promise<void> {
  if (!authCloseConfirmOpen.value) return;
  authCloseConfirmOpen.value = false;
  authCloseTrigger = null;
  try {
    await bridge.window_close();
  } catch {
    /* WINDOW_ERROR: keep window usable; user can click × again */
  }
}
const langLabel = computed(() => (config.lang === 'en' ? '中文' : 'EN'));
const langAria = computed(() => t(config.lang === 'en' ? '切换为中文' : '切换为英文'));
const loadingText = computed(() => {
  if (authState.bootError) return t(authState.bootError);
  return t(authState.busyKey || '正在检查账册…');
});
const lockNote = computed(() => lockNoteText());

function screenMode(s: string): string {
  switch (s) {
    case 'first-run':
      return 'setup';
    case 'unlock':
      return 'lock';
    case 'recovery-step1':
    case 'recovery-step2':
      return 'recover';
    case 'recovery-show':
    case 'recovery-show-new':
      return 'recovery';
    case 'corrupt':
      return 'corrupt';
    case 'app':
      return 'app';
    default:
      return 'loading';
  }
}

function toggleDrawer(): void {
  if (screen.value !== 'app') return;
  drawerOpen.value = !drawerOpen.value;
}

function onPlaceholder(action: string): void {
  if (action === 'settings') {
    toggleDrawer();
    return;
  }
  if (action === 'lock') {
    onLock();
    return;
  }
  if (typeof console !== 'undefined') console.debug('[placeholder]', action);
}

function onLock(): void {
  drawerOpen.value = false;
  void lockNow('manual');
}

function onToggleLang(): void {
  void toggleLanguage();
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (authCloseConfirmOpen.value && e.key === 'Escape') {
    e.preventDefault();
    cancelAuthClose();
    return;
  }
  if (screen.value !== 'app') return;
  // blocking overlays own keyboard handling (including save / lock shortcuts).
  if (document.querySelector('.drawer.open, .modal-mask')) return;
  if (matchShortcut(e, 'Ctrl+S')) {
    e.preventDefault();
    void saveNow();
    return;
  }
  if (matchShortcut(e, config.shortcuts.lock)) {
    e.preventDefault();
    void lockNow('manual');
  }
}

function onRetrySave(): void {
  void retrySave();
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  // Best-effort browser guard: only when unsaved edits exist AND the last save failed.
  if (screen.value !== 'app') return;
  if (saveState.status !== 'failed' || !session.isDirty()) return;
  e.preventDefault();
  e.returnValue = '';
}

onMounted(() => {
  void boot();
  void (async () => {
    try {
      const off = await bridge.onCloseRequested(handleCloseRequested);
      if (appUnmounted) {
        off();
        return;
      }
      offCloseRequested = off;
      await bridge.window_close_guard_ready();
    } catch {
      /* 事件监听 / 就绪通知失败不影响其它启动流程 */
    }
  })();
  void (async () => {
    try {
      const v = await bridge.window_is_maximized();
      if (!appUnmounted) authMaximized.value = Boolean(v);
    } catch {
      /* ignore */
    }
    if (isTauriRuntime()) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        if (appUnmounted) return;
        const off = await listen<{ maximized?: boolean }>('xin://window-state', (event) => {
          const m = event.payload?.maximized;
          if (typeof m === 'boolean') authMaximized.value = m;
        });
        if (appUnmounted) {
          try {
            off();
          } catch {
            /* ignore */
          }
          return;
        }
        authUnlisten = off;
      } catch {
        /* event bridge unavailable: window commands still work */
      }
    }
  })();
  window.addEventListener('keydown', onKeydown);
  window.addEventListener('beforeunload', onBeforeUnload);
  offTabRename = onTabRenameRequest((tabId) => {
    void nextTick(() => tabStripRef.value?.startRename(tabId));
  });
  offSettingsShortcut = onSettingsShortcut(toggleDrawer);
});

onBeforeUnmount(() => {
  appUnmounted = true;
  offCloseRequested?.();
  offCloseRequested = null;
  try {
    authUnlisten?.();
  } catch {
    /* ignore */
  }
  authUnlisten = null;
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('beforeunload', onBeforeUnload);
  offTabRename?.();
  offTabRename = null;
  offSettingsShortcut?.();
  offSettingsShortcut = null;
  stopConfigPersistence();
  discardPendingConfigSave();
});

watch(
  screen,
  (s) => {
    if (s === 'app') {
      startConfigPersistence();
    } else {
      stopConfigPersistence();
      drawerOpen.value = false;
      // Do not reopen stale dialogs after locking or unlocking.
      confirm.value = null;
    }
  },
  { immediate: true },
);
// 屏幕切换时自动关闭认证屏关闭确认弹窗（不还焦点、不调 window_close）。
watch(screen, () => {
  authCloseConfirmOpen.value = false;
  authCloseTrigger = null;
});

watch(
  () => config.autoLock,
  (m) => {
    updateAutoLockMinutes(m);
  },
);

watchEffect(() => {
  setLang(config.lang);
  applyConfigToDom(config);
});

watchEffect(() => {
  if (typeof document !== 'undefined') document.body.dataset.mode = screenMode(authState.screen);
});

void dirty;
void lockNote;
</script>

<template>
  <div class="app" :data-screen="authState.screen">
    <div class="window" @mousedown="onAuthMouseDown" @dblclick="onAuthDblClick">
      <div v-if="isAuthScreen" class="winbtns auth-winbtns" role="group" :aria-label="t('窗口控制')">
        <button type="button" class="winbtn" data-win="min" :title="t('最小化')" :aria-label="t('最小化')" @click.stop="authMinimize">
          <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" aria-hidden="true"><path d="M1 5h8" /></svg>
        </button>
        <button
          type="button"
          class="winbtn"
          data-win="max"
          :title="authMaximized ? t('还原') : t('最大化')"
          :aria-label="authMaximized ? t('还原') : t('最大化')"
          @click.stop="authToggleMaximize"
        >
          <svg v-if="authMaximized" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" aria-hidden="true">
            <rect x="1.5" y="3" width="5.5" height="5.5" />
            <path d="M3 3V1.5h5.5V7H7" />
          </svg>
          <svg v-else viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" />
          </svg>
        </button>
        <button
          id="auth-btn-close"
          type="button"
          class="winbtn"
          data-win="close"
          :title="t('关闭')"
          :aria-label="t('关闭')"
          @click.stop="onAuthCloseClick"
        >
          <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" /></svg>
        </button>
      </div>
      <button
        v-if="isAuthScreen"
        id="lang-switch"
        class="lang-switch"
        type="button"
        :aria-label="langAria"
        @click="onToggleLang"
      >
        {{ langLabel }}
      </button>
      <!-- loading / boot error -->
      <section v-if="screen === 'loading'" class="auth" :aria-label="t('正在检查账册…')">
        <div class="auth-inner">
          <div class="auth-seal" aria-hidden="true">鑫</div>
          <div class="auth-brand">xin-lock-lite</div>
          <p class="auth-note" aria-live="polite">{{ loadingText }}</p>
          <button v-if="authState.bootError" class="btn-ghost" type="button" @click="retryBoot">
            {{ t('重试') }}
          </button>
          <p class="auth-proto">{{ t('xin-lock-lite · 鑫锁.lite · v{version}', { version: APP_VERSION }) }}</p>
        </div>
      </section>

      <FirstRunScreen v-else-if="screen === 'first-run'" />

      <RecoveryShowScreen
        v-else-if="screen === 'recovery-show' || screen === 'recovery-show-new'"
      />

      <UnlockScreen v-else-if="screen === 'unlock'" />

      <RecoveryScreen
        v-else-if="screen === 'recovery-step1' || screen === 'recovery-step2'"
      />

      <CorruptRestoreScreen v-else-if="screen === 'corrupt'" />

      <div v-else-if="screen === 'app'" class="main" id="screen-app">
        <TitleBar @placeholder="onPlaceholder" @lock="onLock" />
        <TabStrip
          ref="tabStripRef"
          :tabs="tabs"
          :active-index="activeIndex"
          @create="onTabCreate"
          @select="onTabSelect"
          @rename="onTabRename"
          @move="onTabMove"
          @request-delete="requestTabDelete"
          @request-clear-old="requestClearOld"
        />
        <SearchBar />
        <PaperSheet
          :rule="config.rule"
          :line-numbers="config.lineNumbers"
          :show-quickbar="config.showQuickbar"
          :quick-order="config.quickOrder"
        />
        <StatusBar
          :hints="statusHints"
          :stats="stats"
          :save-status="saveState.status"
          :last-saved-at="saveState.lastSavedAt"
          :save-error="saveState.lastError"
          :auto-lock="config.autoLock"
          @placeholder="onPlaceholder"
          @retry-save="onRetrySave"
        />
      </div>
      <SettingsDrawer
        v-if="screen === 'app'"
        :open="drawerOpen"
        @close="drawerOpen = false"
      />
    </div>

    <Toast />
    <ConfirmDialog
      v-if="confirm && screen === 'app'"
      :title="confirm.title"
      :message="confirm.message"
      :confirm-label="confirm.confirmLabel"
      @confirm="onConfirmDialog"
      @cancel="onCancelDialog"
    />
    <SaveFailureDialog v-if="saveGuardState.open && screen === 'app'" />
    <AuthCloseConfirm
      :open="authCloseConfirmOpen"
      @cancel="cancelAuthClose"
      @confirm="confirmAuthClose"
    />
  </div>
</template>
