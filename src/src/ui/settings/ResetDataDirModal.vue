<script setup lang="ts">
/**
 * / confirm restoring the data folder to the default `<文档>\xin-lock-lite\data\`.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { t } from '../../i18n/index.ts';
import { useFocusTrap } from '../useFocusTrap.ts';

const props = defineProps<{ defaultPath: string; busy?: boolean }>();
const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'confirm'): void;
}>();

const primaryBtn = ref<HTMLButtonElement | null>(null);
const modalRef = ref<HTMLElement | null>(null);
useFocusTrap(modalRef, { initialFocus: () => primaryBtn.value });

function cancel(): void {
  if (props.busy) return;
  emit('cancel');
}
function confirm(): void {
  if (props.busy) return;
  emit('confirm');
}
function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  cancel();
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
  <div class="modal-mask" @mousedown.self="cancel">
    <div
      id="reset-data-dir-dialog"
      ref="modalRef"
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-data-dir-title"
      :aria-busy="busy ? 'true' : 'false'"
    >
      <h2 id="reset-data-dir-title">{{ t('恢复默认数据目录') }}</h2>
      <div class="modal-body">
        <p>
          {{
            t(
              '将把数据目录恢复为默认的「{path}」。若默认目录没有账册，会把当前账册、设置与备份复制过去；原目录保留不动。切换后重启应用生效。',
              { path: defaultPath },
            )
          }}
        </p>
      </div>
      <div class="m-actions">
        <button
          id="reset-data-dir-cancel"
          class="btn"
          type="button"
          :disabled="busy"
          @click="cancel"
        >
          {{ t('取消') }}
        </button>
        <button
          id="reset-data-dir-confirm"
          ref="primaryBtn"
          class="btn btn-primary"
          type="button"
          :disabled="busy"
          @click="confirm"
        >
          {{ t('恢复默认目录') }}
        </button>
      </div>
    </div>
  </div>
</template>
