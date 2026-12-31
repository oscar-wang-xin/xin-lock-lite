<script setup lang="ts">
/**
 * / first-run data folder chooser — shown above the
 * first-run setup screen when `get_data_dir().firstRun` is true.
 * Esc / mask do not close it (window X still works).
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { bridge } from '../../bridge.ts';
import { useFocusTrap } from '../useFocusTrap.ts';
import { t, tDynamic } from '../../i18n/index.ts';
import { showToast } from '../../features/ui/toast.ts';
import { authState, confirmFirstRunDir, dataDirErrorKnownKey } from '../../features/auth/store.ts';

const emit = defineEmits<{ (e: 'done'): void }>();

const dirValue = ref(authState.firstRunDefaultPath);
const error = ref('');
const busy = ref(false);
const inputRef = ref<HTMLInputElement | null>(null);
const modalRef = ref<HTMLElement | null>(null);
useFocusTrap(modalRef, { initialFocus: () => inputRef.value });

function clearError(): void {
  if (error.value) error.value = '';
}

function firstRunErrorText(e: unknown): string {
  const msg =
    e && typeof e === 'object' && 'message' in e
      ? String((e as { message?: unknown }).message ?? '')
      : e instanceof Error
        ? e.message
        : String(e ?? '');
  const known = dataDirErrorKnownKey(e);
 // the first-run chooser keeps its own, more specific copy for the generic
  // Rust data-dir messages instead of the short Settings-drawer strings.
  const genericKeys = [
    '数据目录路径无效',
    '请输入完整的目录路径',
    '目标不是目录',
    '不能选择默认目录内部的目录',
    '不能选择当前数据目录内部的目录',
    '所选目录路径无效',
  ];
  if (known && !genericKeys.includes(known)) return tDynamic(known);
  if (msg.includes('数据目录路径无效') || msg.includes('完整')) {
    return t('请输入完整的目录路径（例如 D:\\xin-lock-lite-data）');
  }
  if (msg.includes('目标不是目录')) return t('所选路径不是文件夹，请重新选择');
  if (msg.includes('内部的目录')) return t('不能选择默认目录内部的目录');
  return t('无法使用该目录，请检查路径和写入权限后重试');
}

async function submit(path: string | null): Promise<void> {
  if (busy.value || authState.firstRunBusy) return;
  busy.value = true;
  error.value = '';
  try {
    await confirmFirstRunDir(path);
    emit('done');
  } catch (e) {
    error.value = firstRunErrorText(e);
  } finally {
    busy.value = false;
  }
}

function onConfirm(): void {
  const v = dirValue.value.trim();
  void submit(v ? v : null);
}

function onDefault(): void {
  if (busy.value || authState.firstRunBusy) return;
  dirValue.value = authState.firstRunDefaultPath;
  clearError();
  void nextTick(() => inputRef.value?.focus());
}

async function onBrowse(): Promise<void> {
  if (busy.value || authState.firstRunBusy) return;
  busy.value = true;
  error.value = '';
  try {
    const picked = await bridge.pick_folder();
    if (picked) {
      dirValue.value = picked;
      clearError();
      void nextTick(() => inputRef.value?.focus());
    }
  } catch {
 // picker failure → toast; the modal stays open.
    showToast(t('无法打开文件夹选择框'));
  } finally {
    busy.value = false;
  }
}

function onModalKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key !== 'Enter') return;
  const target = e.target as HTMLElement | null;
  if (target && target.tagName === 'BUTTON') return; // 按钮上的 Enter 走原生 click
  e.preventDefault();
  e.stopPropagation();
  onConfirm();
}

function onMaskMouseDown(e: MouseEvent): void {
  // 点遮罩不关闭（modalLocked）；仅阻止事件穿透到下层。
  if (e.target === e.currentTarget) {
    e.preventDefault();
    e.stopPropagation();
  }
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  // Esc 不关闭（modalLocked），也不让底层处理。
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
}

onMounted(() => {
  document.addEventListener('keydown', onDocKeydown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDocKeydown, true);
});
</script>

<template>
  <div class="modal-mask" @mousedown="onMaskMouseDown">
    <div
      id="firstrun-data-dir-dialog"
      ref="modalRef"
      class="modal fdir-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="firstrun-data-dir-title"
      :aria-busy="busy ? 'true' : 'false'"
      @keydown="onModalKeydown"
    >
      <h2 id="firstrun-data-dir-title">{{ t('选择数据存放目录') }}</h2>
      <div class="modal-body">
        <p>{{ t('可在「配置」中修改') }}</p>
        <div class="fdir-row">
          <input
            id="firstrun-datadir"
            ref="inputRef"
            v-model="dirValue"
            type="text"
            name="firstrun-datadir"
            spellcheck="false"
            autocomplete="off"
            :disabled="busy"
            @input="clearError"
          />
          <button
            id="firstrun-browse"
            type="button"
            class="btn fdir-browse"
            :disabled="busy"
            @click="onBrowse"
          >
            {{ t('浏览…') }}
          </button>
        </div>
        <p v-if="error" id="firstrun-error" class="auth-error" role="alert">{{ error }}</p>
      </div>
      <div class="m-actions">
        <button id="firstrun-default" type="button" class="btn" :disabled="busy" @click="onDefault">
          {{ t('默认') }}
        </button>
        <button
          id="firstrun-confirm"
          type="button"
          class="btn btn-primary"
          :disabled="busy"
          @click="onConfirm"
        >
          {{ t('确认') }}
        </button>
      </div>
    </div>
  </div>
</template>
