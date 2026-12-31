<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { t } from '../i18n/index.ts';
import { bridge, isTauriRuntime } from '../bridge.ts';
import { requestProtectedClose } from '../features/save/guard.ts';
import { alwaysOnTop, setAlwaysOnTop } from '../features/window/alwaysOnTop.ts';
import { isWindowInteractive, startWindowDragOnMouseDown } from '../features/window/drag.ts';

const emit = defineEmits<{
  (e: 'placeholder', action: string): void;
  (e: 'lock'): void;
}>();

const maximized = ref(false);
let unlisten: (() => void) | null = null;
let disposed = false;

const pinTitle = computed(() => (alwaysOnTop.value ? t('取消窗口置顶') : t('窗口始终在最上方')));

function onHeaderMouseDown(e: MouseEvent): void {
  // Primary button only; ignore interactive controls. Second click of a double-click
  // is left to dblclick (toggle maximize) rather than re-starting a drag.
 // while maximized, dragging is not started (see features/window/drag.ts).
  startWindowDragOnMouseDown(e, maximized.value);
}

function onHeaderDblClick(e: MouseEvent): void {
  if (isWindowInteractive(e.target)) return;
  void toggleMaximize();
}

async function togglePin(): Promise<void> {
  const next = !alwaysOnTop.value;
  try {
    const eff = await bridge.window_set_always_on_top(next);
    setAlwaysOnTop(Boolean(eff));
  } catch {
    /* WINDOW_ERROR: keep current state */
  }
}

async function minimize(): Promise<void> {
  try {
    await bridge.window_minimize();
  } catch {
    /* WINDOW_ERROR: keep window usable */
  }
}

async function toggleMaximize(): Promise<void> {
  try {
    maximized.value = await bridge.window_toggle_maximize();
  } catch {
    /* WINDOW_ERROR: keep current icon state */
  }
}

async function closeWindow(): Promise<void> {
  await requestProtectedClose();
}

onMounted(async () => {
  try {
    const v = await bridge.window_is_maximized();
    if (!disposed) maximized.value = Boolean(v);
  } catch {
    /* ignore */
  }
  if (isTauriRuntime()) {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      if (disposed) return;
      unlisten = await listen<{ maximized?: boolean }>('xin://window-state', (event) => {
        const m = event.payload?.maximized;
        if (typeof m === 'boolean') maximized.value = m;
      });
    } catch {
      /* event bridge unavailable: window commands still work */
    }
  }
});

onBeforeUnmount(() => {
  disposed = true;
  try {
    unlisten?.();
  } catch {
    /* ignore */
  }
  unlisten = null;
});
</script>

<template>
  <header class="titlebar" @mousedown="onHeaderMouseDown" @dblclick="onHeaderDblClick">
    <div class="seal" aria-hidden="true">鑫</div>
    <div class="brand">xin-lock-lite</div>
    <div class="sepv" aria-hidden="true"></div>
    <div class="subtitle">{{ t('鑫锁.lite · 本地加密') }}</div>
    <div class="tb-right">
      <div class="lock-pill" :title="t('内容整体加密，仅保存在本机')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="5" y="11" width="14" height="9" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </svg>
        <span>{{ t('已加密 · 仅本机') }}</span>
      </div>
      <button class="tb-btn" id="btn-settings" type="button" :title="t('配置与主题')" @click="emit('placeholder', 'settings')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="8" cy="17" r="2" />
        </svg>
        <span>{{ t('配置') }}</span>
      </button>
      <button class="tb-btn tb-lock" id="btn-lock" type="button" :title="t('立即锁定')" @click="emit('lock')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="5" y="11" width="14" height="9" rx="2" />
          <path d="M8 11V8a4 4 0 0 1 8 0v3" />
        </svg>
        <span>{{ t('锁定') }}</span>
      </button>
      <button
        class="tb-btn tb-pin"
        id="btn-pin"
        type="button"
        :title="pinTitle"
        :aria-label="pinTitle"
        :aria-pressed="alwaysOnTop ? 'true' : 'false'"
        @click.stop="togglePin"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" /></svg>
      </button>
      <div class="winbtns" role="group" :aria-label="t('窗口控制')">
        <button type="button" class="winbtn" data-win="min" :title="t('最小化')" :aria-label="t('最小化')" @click.stop="minimize">
          <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" aria-hidden="true"><path d="M1 5h8" /></svg>
        </button>
        <button
          type="button"
          class="winbtn"
          data-win="max"
          :title="maximized ? t('还原') : t('最大化')"
          :aria-label="maximized ? t('还原') : t('最大化')"
          @click.stop="toggleMaximize"
        >
          <svg v-if="maximized" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.1" aria-hidden="true">
            <rect x="1.5" y="3" width="5.5" height="5.5" />
            <path d="M3 3V1.5h5.5V7H7" />
          </svg>
          <svg v-else viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" />
          </svg>
        </button>
        <button type="button" class="winbtn" data-win="close" :title="t('关闭')" :aria-label="t('关闭')" @click.stop="closeWindow">
          <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" /></svg>
        </button>
      </div>
    </div>
  </header>
</template>
