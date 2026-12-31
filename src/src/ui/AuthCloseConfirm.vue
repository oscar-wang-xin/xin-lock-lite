<script setup lang="ts">
/**
 * 认证屏关闭确认弹窗。
 * 认证屏 × / 原生关闭请求 → 本弹窗；取消（按钮 / Esc / 遮罩）留在原认证屏，确认 → 调用方关窗。
 * App.vue 负责焦点管理与 Esc 全局处理。
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { t } from '../i18n/index.ts';
import { focusableIn } from './useFocusTrap.ts';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'confirm'): void;
}>();

const dialogRef = ref<HTMLElement | null>(null);

// trap Tab inside the auth close confirm (App.vue handles initial/restore focus).
function onTrapKeydown(e: KeyboardEvent): void {
  if (!props.open || e.key !== 'Tab') return;
  const root = dialogRef.value;
  if (!root) return;
  const list = focusableIn(root);
  if (!list.length) {
    e.preventDefault();
    root.focus();
    return;
  }
  const first = list[0];
  const last = list[list.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey) {
    if (active === first || !active || !root.contains(active)) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last || !active || !root.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) document.addEventListener('keydown', onTrapKeydown, true);
    else document.removeEventListener('keydown', onTrapKeydown, true);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onTrapKeydown, true);
});
</script>

<template>
  <div v-if="open" id="auth-close-mask" class="confirm-mask" @mousedown.self="emit('cancel')">
    <div
      ref="dialogRef"
      id="auth-close-dialog"
      class="confirm-close"
      tabindex="-1"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-close-title"
      aria-describedby="auth-close-desc"
    >
      <div class="cc-emblem" aria-hidden="true">鑫</div>
      <h2 id="auth-close-title">{{ t('关闭鑫锁.lite？') }}</h2>
      <p id="auth-close-desc" class="cc-desc">{{ t('确认已保存好密钥，关闭后将无法再次查看密钥。确认关闭？') }}</p>
      <div class="cc-actions">
        <button id="auth-close-cancel" type="button" class="cc-btn cc-cancel" @click="emit('cancel')">
          {{ t('取消') }}
        </button>
        <button id="auth-close-confirm" type="button" class="cc-btn cc-confirm" @click="emit('confirm')">
          {{ t('确认关闭') }}
        </button>
      </div>
    </div>
  </div>
</template>
