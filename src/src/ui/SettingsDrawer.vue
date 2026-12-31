<script setup lang="ts">
/**
 * Settings drawer: appearance, editor, shortcuts and data controls apply
 * immediately to the config store and DOM; also hosts recovery-key flow,
 * backup/data management and reset-to-defaults.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { t, tDynamic } from '../i18n/index.ts';
import { APP_VERSION } from '../version.ts';
import { bridge, type BackupInfo } from '../bridge.ts';
import { appConfigStore } from '../features/settings/store.ts';
import {
  applyConfigPatch,
  resetConfigToDefaults,
  scheduleConfigSave,
} from '../features/settings/persist.ts';
import {
  AUTO_LOCK_OPTIONS,
  FONT_GROUPS,
  FONT_LABELS,
  FONT_LABELS_EN,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  LEADING_OPTIONS,
  RULE_OPTIONS,
  stepFontSize,
  type AutoLockMin,
  type FontId,
  type Lang,
  type Leading,
  type RuleStyle,
} from '../features/settings/index.ts';
import { THEME_LIST } from '../themes/themes.ts';
import { SHORTCUT_ACTIONS, type ShortcutAction } from '../features/shortcuts/model.ts';
import { resetShortcuts, setShortcutFromEvent } from '../editor/session.ts';
import { authState, dataDirErrorKey } from '../features/auth/store.ts';
import { formatBackupSize, formatBackupTime } from '../features/auth/format.ts';
import { showToast } from '../features/ui/toast.ts';
import ConfirmDialog from './ConfirmDialog.vue';
import RecoveryModal from './settings/RecoveryModal.vue';
import BackupRestoreModal from './settings/BackupRestoreModal.vue';
import ChangeDataDirModal from './settings/ChangeDataDirModal.vue';
import ResetDataDirModal from './settings/ResetDataDirModal.vue';
import { isRotationHoldActive, saveNow, saveState } from '../features/save/controller.ts';
import { flushConfigSave } from '../features/settings/persist.ts';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const config = appConfigStore.config;
const drawerEl = ref<HTMLElement | null>(null);
const closeBtn = ref<HTMLButtonElement | null>(null);
let previousFocus: HTMLElement | null = null;

/* ---------- focus + drawer lifecycle ---------- */

function restoreFocus(): void {
  const el = previousFocus;
  previousFocus = null;
  if (el && el.isConnected && typeof el.focus === 'function') {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  }
}

async function enterDrawer(): Promise<void> {
  recording.value = null;
  previousFocus = (document.activeElement as HTMLElement | null) ?? null;
  await nextTick();
  closeBtn.value?.focus();
  void loadStorage();
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      await enterDrawer();
    } else {
      recording.value = null;
      restoreTarget.value = null;
      // Close any sub-modal still mounted when the drawer closes.
      recoveryMode.value = null;
      resetOpen.value = false;
      changeModal.value = { open: false, path: '' };
      resetModalOpen.value = false;
      restoreFocus();
    }
  },
);

/* ---------- immediate-apply helpers ---------- */

function setLangValue(lang: Lang): void {
  applyConfigPatch({ lang });
}
function setTemplate(tone: 'light' | 'dark'): void {
  applyConfigPatch({ theme: tone === 'dark' ? 'ye' : 'xuan', tone });
}
function setLeading(leading: Leading): void {
  applyConfigPatch({ leading });
}
function setRule(rule: RuleStyle): void {
  applyConfigPatch({ rule });
}
function setLineNumbers(show: boolean): void {
  applyConfigPatch({ lineNumbers: show });
}
function setQuickbar(show: boolean): void {
  applyConfigPatch({ showQuickbar: show });
}
function setAutoLock(minutes: AutoLockMin): void {
  applyConfigPatch({ autoLock: minutes });
}
function setInk(index: number): void {
  applyConfigPatch({ ink: index });
}

/* ---------- font ---------- */

function onFontChange(e: Event): void {
  const value = (e.target as HTMLSelectElement).value as FontId;
  applyConfigPatch({ font: value });
}
function fontLabelFor(id: FontId): string {
  return config.lang === 'en' ? FONT_LABELS_EN[id] : FONT_LABELS[id];
}
function groupLabel(group: (typeof FONT_GROUPS)[number]): string {
  return config.lang === 'en' ? group.labelEn : group.labelZh;
}
function optLabel(opt: { labelZh: string; labelEn: string }): string {
  return config.lang === 'en' ? opt.labelEn : opt.labelZh;
}

/* ---------- theme / ink ---------- */

const currentTheme = computed(() => THEME_LIST.find((x) => x.id === config.theme) ?? THEME_LIST[0]);
const currentInks = computed(() => currentTheme.value.inks);
function inkNameOf(ink: { name: string; nameEn: string }): string {
  return config.lang === 'en' ? ink.nameEn : ink.name;
}
const currentInkName = computed(() => {
  const ink = currentInks.value[config.ink] ?? currentInks.value[0];
  return ink ? inkNameOf(ink) : '';
});

/* ---------- font size ---------- */

const sizeText = computed(() => `${Number(config.size).toFixed(1)} px`);
function sizeDown(): void {
  if (config.size <= FONT_SIZE_MIN) return;
  applyConfigPatch({ size: stepFontSize(config.size, -1) });
}
function sizeUp(): void {
  if (config.size >= FONT_SIZE_MAX) return;
  applyConfigPatch({ size: stepFontSize(config.size, 1) });
}

/* ---------- shortcuts ---------- */

const MODIFIER_ONLY = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Dead', 'OS']);
const recording = ref<ShortcutAction | null>(null);

function onShortcutClick(action: ShortcutAction): void {
  recording.value = action;
}
function cancelRecording(): void {
  recording.value = null;
}
function onResetShortcuts(): void {
  recording.value = null;
  resetShortcuts();
  scheduleConfigSave();
}
function onDocMouseDown(e: MouseEvent): void {
  // Shared capture handler for mousedown/click: clicking anywhere except the active
  // recorder button cancels shortcut recording.
  if (!recording.value) return;
  const target = e.target as HTMLElement | null;
  const btn = target && typeof target.closest === 'function'
    ? (target.closest('.sc-btn[data-sc]') as HTMLElement | null)
    : null;
  if (btn && btn.dataset.sc === recording.value) return;
  recording.value = null;
}

/* ---------- recovery / reset modals ---------- */

const recoveryMode = ref<'generate' | 'regenerate' | null>(null);
const resetOpen = ref(false);
const restoreTarget = ref<BackupInfo | null>(null);

const recoveryAction = computed<'generate' | 'regenerate'>(() =>
  authState.hasRecovery === true ? 'regenerate' : 'generate',
);
const recoveryStatusText = computed(() =>
  authState.hasRecovery === true
    ? t('已设置 · 可用于重置主密码')
    : t('未设置 · 忘记主密码将无法找回'),
);
const recoveryHintText = computed(() =>
  authState.hasRecovery === true
    ? t('重新生成时先展示新密钥；确认完成后旧恢复密钥立即失效。')
    : t('生成后请离线保存；恢复密钥与主密码同权。'),
);
const recoveryButtonText = computed(() =>
  authState.hasRecovery === true ? t('重新生成恢复密钥') : t('生成恢复密钥'),
);

function innerModalOpen(): boolean {
  return (
    recoveryMode.value !== null ||
    resetOpen.value ||
    restoreTarget.value !== null ||
    changeModal.value.open ||
    resetModalOpen.value
  );
}

function openRestore(backup: BackupInfo): void {
  if (backup.corrupt) return;
  cancelRecording();
  restoreTarget.value = backup;
}
function onRestoreClose(): void {
  restoreTarget.value = null;
}
function onRestored(): void {
  restoreTarget.value = null;
}
function openRecovery(): void {
  cancelRecording();
  recoveryMode.value = recoveryAction.value;
}
function onRecoveryClose(): void {
  recoveryMode.value = null;
}
function onRecoveryCompleted(mode: 'generate' | 'regenerate'): void {
  recoveryMode.value = null;
  showToast(t(mode === 'regenerate' ? '恢复密钥已重新生成，旧密钥已失效' : '恢复密钥已生成'));
  void loadStorage();
}
function askReset(): void {
  cancelRecording();
  resetOpen.value = true;
}
function confirmReset(): void {
  resetOpen.value = false;
  resetConfigToDefaults();
}

/* ---------- data & backups ---------- */

const dataDir = ref('');
const isCustom = ref(false);
const defaultPath = ref('');
const customUnavailable = ref(false);
const customPath = ref('');
const backups = ref<BackupInfo[]>([]);
const storageLoading = ref(false);
const dataDirError = ref('');
const backupsError = ref('');
const changeModal = ref<{ open: boolean; path: string }>({ open: false, path: '' });
const resetModalOpen = ref(false);
const switching = ref(false);
let storageSeq = 0;

async function loadStorage(): Promise<void> {
  const seq = ++storageSeq;
  storageLoading.value = true;
  dataDirError.value = '';
  backupsError.value = '';
  const [dirRes, bkRes] = await Promise.allSettled([bridge.get_data_dir(), bridge.list_backups()]);
  if (seq !== storageSeq) return;
  if (dirRes.status === 'fulfilled') {
    dataDir.value = dirRes.value.path || '';
    isCustom.value = Boolean(dirRes.value.isCustom);
    defaultPath.value = dirRes.value.defaultPath || '';
    customUnavailable.value = Boolean(dirRes.value.customUnavailable);
    customPath.value = dirRes.value.customPath || '';
  } else {
    dataDirError.value = t('无法读取数据目录');
  }
  if (bkRes.status === 'fulfilled') {
    backups.value = [...bkRes.value].slice(0, 2);
  } else {
    backupsError.value = t('无法读取备份列表');
  }
  storageLoading.value = false;
}

async function onOpenDataDir(): Promise<void> {
  try {
    await bridge.open_data_dir();
  } catch {
    showToast(t('无法打开数据目录'));
  }
}

function normalizedDirText(value: string): string {
  return value.trim().replace(/[\\/]+$/, '');
}

async function onChangeDataDir(): Promise<void> {
  cancelRecording();
  let picked: string | null;
  try {
    picked = await bridge.pick_folder();
  } catch {
    showToast(t('更改数据目录失败'));
    return;
  }
  if (!picked) return;
  if (normalizedDirText(picked) === normalizedDirText(dataDir.value)) {
    showToast(t('已是当前数据目录'));
    return;
  }
  changeModal.value = { open: true, path: picked };
}

function onCancelChangeDataDir(): void {
  if (switching.value) return;
  changeModal.value = { open: false, path: '' };
}

/**
 * the backend restarts right after changing/restoring the data folder, so any
 * debounced config edit or unsaved vault edit must be flushed first or it would be lost.
 */
async function flushBeforeDirSwitch(): Promise<boolean> {
  if (isRotationHoldActive()) {
    showToast(t('请先完成恢复密钥更换后再切换数据目录'));
    return false;
  }
  try {
    await flushConfigSave();
  } catch {
    showToast(t('保存失败，请重试'));
    return false;
  }
  const res = await saveNow({ force: true });
  if (!res.ok) {
    showToast(tDynamic(res.errorKey || saveState.lastError || '保存失败，请重试'));
    return false;
  }
  return true;
}

async function onConfirmChangeDataDir(): Promise<void> {
  if (switching.value) return;
  const path = changeModal.value.path;
  switching.value = true;
  try {
    if (!(await flushBeforeDirSwitch())) return;
    const res = await bridge.change_data_dir(path);
    changeModal.value = { open: false, path: '' };
    showToast(
      t(res.mode === 'same' ? '已是当前数据目录' : '已切换数据目录（重启后生效）'),
    );
    void loadStorage();
  } catch (e) {
    changeModal.value = { open: false, path: '' };
    showToast(tDynamic(dataDirErrorKey(e, '更改数据目录失败')));
    void loadStorage();
  } finally {
    switching.value = false;
  }
}

function onOpenResetDataDir(): void {
  cancelRecording();
  resetModalOpen.value = true;
}

function onCancelResetDataDir(): void {
  if (switching.value) return;
  resetModalOpen.value = false;
}

async function onConfirmResetDataDir(): Promise<void> {
  if (switching.value) return;
  switching.value = true;
  try {
    if (!(await flushBeforeDirSwitch())) return;
    await bridge.reset_data_dir();
    resetModalOpen.value = false;
    showToast(t('已恢复默认数据目录（重启后生效）'));
    void loadStorage();
  } catch (e) {
    resetModalOpen.value = false;
    showToast(tDynamic(dataDirErrorKey(e, '恢复默认数据目录失败')));
    void loadStorage();
  } finally {
    switching.value = false;
  }
}

// refresh the backup list when a save_vault succeeds while the drawer is open.
watch(
  () => saveState.saveCount,
  (next, prev) => {
    if (props.open && next !== prev) void loadStorage();
  },
);

/* ---------- global keyboard: recording capture + drawer Esc + focus trap ---------- */

function focusableInDrawer(): HTMLElement[] {
  const root = drawerEl.value;
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.hasAttribute('hidden'));
}

function onDrawerKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Tab') return;
  const list = focusableInDrawer();
  if (!list.length) return;
  const first = list[0];
  const last = list[list.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey) {
    if (active === first || !drawerEl.value?.contains(active)) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last || !drawerEl.value?.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

function onDocKeydown(e: KeyboardEvent): void {
  if (recording.value) {
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (e.key === 'Escape') {
      recording.value = null;
      return;
    }
    if (MODIFIER_ONLY.has(e.key)) return;
    const res = setShortcutFromEvent(recording.value, e);
    if (res.ok) {
      recording.value = null;
      // The store watcher also catches this; call explicitly so component-only tests persist too.
      scheduleConfigSave();
    }
    return;
  }
  if (!props.open) return;
  if (innerModalOpen()) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

onMounted(() => {
  document.addEventListener('keydown', onDocKeydown, true);
  document.addEventListener('mousedown', onDocMouseDown, true);
  document.addEventListener('click', onDocMouseDown, true);
  window.addEventListener('blur', cancelRecording);
  if (props.open) void enterDrawer();
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDocKeydown, true);
  document.removeEventListener('mousedown', onDocMouseDown, true);
  document.removeEventListener('click', onDocMouseDown, true);
  window.removeEventListener('blur', cancelRecording);
  recording.value = null;
});

function onMaskClick(): void {
  if (props.open) emit('close');
}
</script>

<template>
  <div id="drawer-mask" class="drawer-mask" :class="{ open }" aria-hidden="true" @click="onMaskClick"></div>
  <aside
    id="drawer"
    ref="drawerEl"
    class="drawer"
    :class="{ open }"
    role="dialog"
    aria-modal="true"
    :aria-label="t('配置与主题')"
    :aria-hidden="open ? 'false' : 'true'"
    @keydown="onDrawerKeydown"
  >
    <header class="drawer-head">
      <div>
        <div class="drawer-title">{{ t('配置与主题') }}</div>
        <div class="drawer-sub">{{ t('即时生效 · 仅保存在本机 · 全局一份') }}</div>
      </div>
      <button
        id="drawer-close"
        ref="closeBtn"
        class="iconbtn"
        type="button"
        :aria-label="t('关闭设置')"
        :title="t('关闭设置')"
        @click="emit('close')"
      >
        ×
      </button>
    </header>

    <div class="drawer-body">
      <!-- 1. 界面语言 -->
      <section class="sec">
        <h3>{{ t('界面语言') }} <span class="hint">{{ t('中文 / English') }}</span></h3>
        <div class="seg wide lang-seg" data-key="lang" role="group" :aria-label="t('界面语言')">
          <button
            type="button"
            data-val="zh"
            :class="{ on: config.lang === 'zh' }"
            :aria-pressed="config.lang === 'zh'"
            @click="setLangValue('zh')"
          >
            中文
          </button>
          <button
            type="button"
            data-val="en"
            :class="{ on: config.lang === 'en' }"
            :aria-pressed="config.lang === 'en'"
            @click="setLangValue('en')"
          >
            English
          </button>
        </div>
      </section>

      <!-- 2. 主题（仅浅色 / 深色两套默认模版） -->
      <section class="sec">
        <h3>
          {{ t('主题') }}
          <span class="hint">{{ t('浅色') }} / {{ t('深色') }}</span>
        </h3>
        <div
          class="seg wide tone-seg"
          data-key="tone"
          role="group"
          :aria-label="t('主题')"
        >
          <button
            type="button"
            data-val="light"
            :class="{ on: config.tone === 'light' }"
            :aria-pressed="config.tone === 'light'"
            @click="setTemplate('light')"
          >
            {{ t('浅色') }}
          </button>
          <button
            type="button"
            data-val="dark"
            :class="{ on: config.tone === 'dark' }"
            :aria-pressed="config.tone === 'dark'"
            @click="setTemplate('dark')"
          >
            {{ t('深色') }}
          </button>
        </div>
      </section>
      <!-- 3. 行距 -->
      <section class="sec">
        <h3>{{ t('行距') }}</h3>
        <div class="seg" data-key="leading" role="group" :aria-label="t('行距')">
          <button
            v-for="opt in LEADING_OPTIONS"
            :key="opt.value"
            type="button"
            :data-val="String(opt.value)"
            :class="{ on: String(config.leading) === String(opt.value) }"
            :aria-pressed="String(config.leading) === String(opt.value)"
            @click="setLeading(opt.value)"
          >
            {{ optLabel(opt) }}
          </button>
        </div>
      </section>

      <!-- 4. 字体 -->
      <section class="sec">
        <h3>{{ t('字体') }} <span class="hint">{{ t('预设 10 款 · 7 款中文 + 3 款英文') }}</span></h3>
        <div class="font-row">
          <select
            id="font-select"
            class="font-select"
            :aria-label="t('字体')"
            :value="config.font"
            @change="onFontChange"
          >
            <optgroup
              v-for="group in FONT_GROUPS"
              :key="group.group"
              :label="groupLabel(group)"
            >
              <option v-for="id in group.ids" :key="id" :value="id">
                {{ fontLabelFor(id) }}
              </option>
            </optgroup>
          </select>
        </div>
        <p id="font-hint" class="font-hint">
          {{ t('预设 10 款：7 款中文 + 3 款英文；选中即生效并随设置保存。') }}
        </p>
      </section>

      <!-- 5. 字号 -->
      <section class="sec">
        <h3>{{ t('字号') }} <span class="hint">{{ t('12.5 – 18.5 px') }}</span></h3>
        <div class="size-row">
          <button
            id="btn-size-down"
            class="size-btn"
            type="button"
            :aria-label="t('减小字号')"
            :disabled="config.size <= FONT_SIZE_MIN"
            @click="sizeDown"
          >
            A−
          </button>
          <span id="size-val" class="size-val" aria-live="polite">{{ sizeText }}</span>
          <button
            id="btn-size-up"
            class="size-btn"
            type="button"
            :aria-label="t('增大字号')"
            :disabled="config.size >= FONT_SIZE_MAX"
            @click="sizeUp"
          >
            A+
          </button>
        </div>
      </section>

      <!-- 6. 字色 -->
      <section class="sec">
        <h3>{{ t('字色') }} <span class="hint">{{ t('随主题适配') }}</span></h3>
        <div class="ink-row">
          <div id="ink-list" class="ink-list" role="group" :aria-label="t('字色')">
            <button
              v-for="(ink, i) in currentInks"
              :key="ink.color"
              type="button"
              class="ink-btn"
              :class="{ on: config.ink === i }"
              :data-idx="i"
              :style="{ '--c': ink.color }"
              :title="inkNameOf(ink)"
              :aria-label="tDynamic('字色：' + ink.name)"
              :aria-pressed="config.ink === i"
              @click="setInk(i)"
            ></button>
          </div>
          <span id="ink-current" class="ink-name">{{ currentInkName }}</span>
        </div>
      </section>

      <!-- 7. 横线 -->
      <section class="sec">
        <h3>{{ t('格子横线') }}</h3>
        <div class="seg" data-key="rule" role="group" :aria-label="t('格子横线')">
          <button
            v-for="opt in RULE_OPTIONS"
            :key="opt.value"
            type="button"
            :data-val="opt.value"
            :class="{ on: config.rule === opt.value }"
            :aria-pressed="config.rule === opt.value"
            @click="setRule(opt.value)"
          >
            {{ optLabel(opt) }}
          </button>
        </div>
      </section>

      <!-- 8. 行号 -->
      <section class="sec">
        <h3>{{ t('行号') }} <span class="hint">{{ t('写在红竖线左边 · 续行不重复编号') }}</span></h3>
        <div class="seg" data-key="lineNumbers" role="group" :aria-label="t('行号')">
          <button
            type="button"
            data-val="true"
            :class="{ on: config.lineNumbers === true }"
            :aria-pressed="config.lineNumbers === true"
            @click="setLineNumbers(true)"
          >
            {{ t('显示行号') }}
          </button>
          <button
            type="button"
            data-val="false"
            :class="{ on: config.lineNumbers === false }"
            :aria-pressed="config.lineNumbers === false"
            @click="setLineNumbers(false)"
          >
            {{ t('隐藏行号') }}
          </button>
        </div>
      </section>

      <!-- 9. 快捷输入 -->
      <section class="sec">
        <h3>
          {{ t('快捷输入') }}
          <span class="hint">{{ t('浮动栏 / 行首 + / 输入 / 用同一套') }}</span>
        </h3>
        <div class="seg wide" data-key="showQuickbar" role="group" :aria-label="t('快捷输入栏')">
          <button
            type="button"
            data-val="true"
            :class="{ on: config.showQuickbar === true }"
            :aria-pressed="config.showQuickbar === true"
            @click="setQuickbar(true)"
          >
            {{ t('显示快捷栏') }}
          </button>
          <button
            type="button"
            data-val="false"
            :class="{ on: config.showQuickbar === false }"
            :aria-pressed="config.showQuickbar === false"
            @click="setQuickbar(false)"
          >
            {{ t('收起快捷栏') }}
          </button>
        </div>
      </section>

      <!-- 10. 快捷键 -->
      <section class="sec">
        <h3>
          {{ t('快捷键') }}
          <span class="hint">{{ t('点右侧按钮后按下新组合键') }}</span>
        </h3>
        <div id="sclist">
 <!-- 固定快捷键行（不可录制；与SC_FIXED 同步） -->
          <div class="sc-row sc-row-fixed" id="sc-fixed-newline" data-fixed="Ctrl+Enter">
            <span>{{ t('新行') }}</span>
            <span class="sc-fixed" role="textbox" aria-readonly="true" :title="t('新行') + ' · Ctrl+Enter'">Ctrl+Enter</span>
          </div>
          <div v-for="meta in SHORTCUT_ACTIONS" :key="meta.action" class="sc-row">
            <span>{{ t(meta.label) }}</span>
            <button
              type="button"
              class="sc-btn"
              :class="{ listening: recording === meta.action }"
              :data-sc="meta.action"
              :title="t('点击后按下新组合键（需含 Ctrl 或 Alt，或 F1–F12；Esc 取消）')"
              :aria-pressed="recording === meta.action"
              @click="onShortcutClick(meta.action)"
            >
              {{ recording === meta.action ? t('请按组合键…') : config.shortcuts[meta.action] }}
            </button>
          </div>
        </div>
        <div class="drow" style="padding-top: 6px">
          <span>{{ t('撤销 Ctrl+Z · 重做 Ctrl+Y · 快捷命令 / 固定') }}</span>
          <button id="btn-reset-shortcuts" class="dbtn" type="button" @click="onResetShortcuts">
            {{ t('恢复默认') }}
          </button>
        </div>
      </section>

      <!-- 11. 自动锁定 -->
      <section class="sec">
        <h3>{{ t('自动锁定') }} <span class="hint">{{ t('闲置后清屏并锁定') }}</span></h3>
        <div class="seg" data-key="autoLock" role="group" :aria-label="t('自动锁定')">
          <button
            v-for="min in AUTO_LOCK_OPTIONS"
            :key="min"
            type="button"
            :data-val="String(min)"
            :class="{ on: config.autoLock === min }"
            :aria-pressed="config.autoLock === min"
            @click="setAutoLock(min)"
          >
            {{ min === 0 ? t('关闭') : t(`${min} 分`) }}
          </button>
        </div>
      </section>

      <!-- 13. 恢复密钥 -->
      <section id="sec-recovery" class="sec">
        <h3>
          {{ t('恢复密钥') }}
          <span class="hint">{{ t('忘记主密码时重置并取回账册') }}</span>
        </h3>
        <div class="drow">
          <span id="rec-status">{{ recoveryStatusText }}</span>
          <button
            id="btn-recovery"
            class="dbtn"
            type="button"
            :data-action="recoveryAction"
            @click="openRecovery"
          >
            {{ recoveryButtonText }}
          </button>
        </div>
        <div id="rec-hint" class="qhint">{{ recoveryHintText }}</div>
      </section>

 <!-- 14. 数据与备份（只读；保存/恢复由 负责） -->
      <section class="sec">
        <h3>{{ t('数据与备份') }}</h3>
        <div class="drow">
          <span>{{ t('数据目录') }}</span>
          <code class="data-dir">{{ dataDir || t('正在读取…') }}</code>
        </div>
        <div v-if="dataDirError" class="qhint storage-err" role="alert">{{ dataDirError }}</div>
        <div
          v-if="customUnavailable"
          class="qhint storage-err"
          role="alert"
          :title="customPath"
        >
          {{ t('自定义目录不可用，已回退默认目录') }}
        </div>
        <div class="drow drow-dir">
          <span>{{ isCustom ? t('自定义目录') : t('默认目录') }}</span>
          <span class="dbtns">
            <button id="btn-change-data" class="dbtn" type="button" @click="onChangeDataDir">
              {{ t('更改目录…') }}
            </button>
            <button
              v-if="isCustom"
              id="btn-reset-data"
              class="dbtn"
              type="button"
              @click="onOpenResetDataDir"
            >
              {{ t('恢复默认目录') }}
            </button>
            <button id="btn-open-data" class="dbtn" type="button" @click="onOpenDataDir">
              {{ t('打开目录') }}
            </button>
          </span>
        </div>
        <div class="drow">
          <span>{{ t('滚动备份 · 保留最近 2 份') }}</span>
        </div>
        <div class="qhint">{{ t('整库加密 · 复制目录即备份') }}</div>
        <div v-if="backupsError" class="qhint storage-err" role="alert">{{ backupsError }}</div>
        <div v-else-if="storageLoading && !backups.length" class="qhint">{{ t('正在读取…') }}</div>
        <div v-else-if="!backups.length" class="qhint">{{ t('暂无备份') }}</div>
        <div
          v-else
          class="bk-list"
          role="list"
          :aria-label="t('滚动备份 · 保留最近 2 份')"
        >
          <div
            v-for="b in backups"
            :key="b.name"
            class="bk-row"
            :class="{ corrupt: b.corrupt }"
            role="listitem"
            :data-backup="b.name"
          >
            <span class="bk-time">{{ formatBackupTime(b.timestamp) }}</span>
            <span v-if="b.corrupt" class="bk-tag bad">{{ t('不可用') }}</span>
            <span class="bk-size">{{ formatBackupSize(b.size) }}</span>
            <button
              v-if="!b.corrupt"
              class="dbtn bk-restore"
              type="button"
              :data-backup="b.name"
              :aria-label="t('恢复') + ' ' + formatBackupTime(b.timestamp)"
              @click="openRestore(b)"
            >
              {{ t('恢复') }}
            </button>
          </div>
        </div>
      </section>

      <!-- 15. 关于 -->
      <section class="sec about">
        <div class="about-name">
          <b>{{ t('xin-lock-lite · 鑫锁.lite') }}</b>
          <span class="about-dot">·</span>
          <span class="about-ver">v{{ APP_VERSION }}</span>
        </div>
      </section>
    </div>

    <footer class="drawer-foot">
      <button id="btn-reset-layout" class="btn-ghost" type="button" @click="askReset">
        {{ t('恢复默认配置') }}
      </button>
    </footer>
  </aside>

  <RecoveryModal
    v-if="recoveryMode"
    :mode="recoveryMode"
    @close="onRecoveryClose"
    @completed="onRecoveryCompleted"
  />
  <ConfirmDialog
    v-if="resetOpen"
    :title="t('恢复默认配置？')"
    :message="t('将恢复默认主题、字体、排版与快捷键；语言、账册内容和窗口位置不受影响。')"
    :confirm-label="t('确认恢复')"
    @confirm="confirmReset"
    @cancel="resetOpen = false"
  />
  <BackupRestoreModal
    v-if="restoreTarget"
    :backup="restoreTarget"
    @close="onRestoreClose"
    @restored="onRestored"
  />
  <ChangeDataDirModal
    v-if="changeModal.open"
    :path="changeModal.path"
    :busy="switching"
    @cancel="onCancelChangeDataDir"
    @confirm="onConfirmChangeDataDir"
  />
  <ResetDataDirModal
    v-if="resetModalOpen"
    :default-path="defaultPath"
    :busy="switching"
    @cancel="onCancelResetDataDir"
    @confirm="onConfirmResetDataDir"
  />
</template>
