<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { t } from '../../i18n/index.ts';
import { useFocusTrap } from '../useFocusTrap.ts';

const props = withDefaults(
  defineProps<{
    title: string;
    cancelLabel?: string;
    confirmLabel?: string;
    /** Use only a single primary/close button. */
    single?: boolean;
    primary?: boolean;
    dialogClass?: string;
    busy?: boolean;
 /** 只禁用确认按钮（如密码恢复冷却），取消/Esc/遮罩仍可用；busy 另表示请求进行中。 */
    confirmDisabled?: boolean;
  }>(),
  { single: false, primary: false, busy: false, confirmDisabled: false },
);

const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'confirm'): void;
}>();

const modalRef = ref<HTMLElement | null>(null);
useFocusTrap(modalRef);

function onKey(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && !props.busy) emit('cancel');
}

onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKey);
});
</script>

<template>
  <div class="modal-mask" @click.self="!busy && emit('cancel')">
    <div ref="modalRef" class="modal" :class="dialogClass" role="dialog" aria-modal="true" :aria-label="t(title)">
      <h2>{{ t(title) }}</h2>
      <div class="modal-body">
        <slot />
      </div>
      <div class="m-actions">
        <template v-if="single">
          <button type="button" class="btn" :disabled="busy || confirmDisabled" @click="emit('confirm')">
            {{ t(confirmLabel ?? '关闭') }}
          </button>
        </template>
        <template v-else>
          <button type="button" class="btn" :disabled="busy" @click="emit('cancel')">
            {{ t(cancelLabel ?? '取消') }}
          </button>
          <button
            type="button"
            class="btn"
            :class="{ 'btn-primary': primary }"
            :disabled="busy || confirmDisabled"
            @click="emit('confirm')"
          >
            {{ t(confirmLabel ?? '确认') }}
          </button>
        </template>
      </div>
    </div>
  </div>
</template>
