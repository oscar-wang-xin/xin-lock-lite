<script setup lang="ts">
/**
 * confirm changing the data folder to the folder picked via the system folder dialog.
 * The system picker has already closed.
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { t } from '../../i18n/index.ts';
import { useFocusTrap } from '../useFocusTrap.ts';

const props = defineProps<{ path: string; busy?: boolean }>();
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
      id="change-data-dir-dialog"
      ref="modalRef"
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="change-data-dir-title"
      :aria-busy="busy ? 'true' : 'false'"
    >
      <h2 id="change-data-dir-title">{{ t('更改数据目录') }}</h2>
      <div class="modal-body">
        <p>
          · {{ t('· 所选目录没有账册 → 把当前账册、设置与备份复制过去并切换') }}<br />
          · {{ t('· 所选目录已有账册 → 直接使用该目录的账册，不复制当前数据') }}
        </p>
        <p>{{ t('原目录都会保留不动；切换后重启应用生效。') }}</p>
        <div class="mdir">
          <span>{{ t('选中目录') }}</span>
          <code>{{ path }}</code>
        </div>
      </div>
      <div class="m-actions">
        <button
          id="change-data-dir-cancel"
          class="btn"
          type="button"
          :disabled="busy"
          @click="cancel"
        >
          {{ t('取消') }}
        </button>
        <button
          id="change-data-dir-confirm"
          ref="primaryBtn"
          class="btn btn-primary"
          type="button"
          :disabled="busy"
          @click="confirm"
        >
          {{ t('确认更改') }}
        </button>
      </div>
    </div>
  </div>
</template>
