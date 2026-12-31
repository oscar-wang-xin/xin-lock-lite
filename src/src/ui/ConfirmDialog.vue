<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { t } from '../i18n/index.ts';
import { useFocusTrap } from './useFocusTrap.ts';

const props = defineProps<{
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
}>();

const emit = defineEmits<{
  (e: 'confirm'): void;
  (e: 'cancel'): void;
}>();

const confirmBtn = ref<HTMLButtonElement | null>(null);
const modalRef = ref<HTMLElement | null>(null);
useFocusTrap(modalRef, { initialFocus: () => confirmBtn.value });

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    emit('cancel');
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true);
});
</script>

<template>
  <div class="modal-mask" @mousedown.self="emit('cancel')">
    <div ref="modalRef" class="modal" role="dialog" aria-modal="true" :aria-label="props.title">
      <h2>{{ props.title }}</h2>
      <div class="modal-body"><p>{{ props.message }}</p></div>
      <div class="m-actions">
        <button type="button" class="btn" @click="emit('cancel')">{{ props.cancelLabel || t('取消') }}</button>
        <button ref="confirmBtn" type="button" class="btn btn-primary" @click="emit('confirm')">
          {{ props.confirmLabel || t('确认删除') }}
        </button>
      </div>
    </div>
  </div>
</template>
