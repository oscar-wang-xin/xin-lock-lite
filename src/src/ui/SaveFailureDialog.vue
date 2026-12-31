<script setup lang="ts">
/**
 * blocking save-failure dialog for lock / window close ().
 * Retry save (primary, default focus) / Cancel / Discard → second confirmation.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { lang, t } from '../i18n/index.ts';
import { useFocusTrap } from './useFocusTrap.ts';
import {
  cancelSaveGuard,
  guardAskDiscard,
  guardBackFromDiscard,
  guardConfirmDiscard,
  guardRetrySave,
  saveGuardState,
} from '../features/save/guard.ts';

const retryBtn = ref<HTMLButtonElement | null>(null);
const confirmDiscardBtn = ref<HTMLButtonElement | null>(null);
const modalRef = ref<HTMLElement | null>(null);
useFocusTrap(modalRef, {
  initialFocus: () => (saveGuardState.phase === 'discard' ? confirmDiscardBtn.value : retryBtn.value),
});
// EN uses an ASCII colon + space instead of the full-width '：'.
const reasonColon = computed(() => (lang.value === 'en' ? ': ' : '：'));

const isLock = computed(() => saveGuardState.intent === 'lock');

const title = computed(() =>
  isLock.value ? t('保存失败，尚未锁定') : t('保存失败，尚未关闭'),
);
const message = computed(() =>
  t('未保存的改动尚未写入。请重试保存；也可以取消后继续编辑，或明确放弃这些改动。'),
);
const errorText = computed(() => t(saveGuardState.errorKey || '保存失败，请重试'));
const retryLabel = computed(() => (saveGuardState.busy ? t('保存中…') : t('重试保存')));
const discardLabel = computed(() =>
  isLock.value ? t('放弃未保存改动并锁定') : t('放弃未保存改动并关闭'),
);
const confirmDiscardLabel = computed(() =>
  isLock.value ? t('确认放弃并锁定') : t('确认放弃并关闭'),
);
const stillProceed = computed(() =>
  isLock.value ? t('仍要放弃并锁定吗？') : t('仍要放弃并关闭吗？'),
);
const discardWarning = computed(() =>
  t('将丢弃 {n} 项未保存改动，且无法找回。', { n: saveGuardState.dirtyCount }),
);

function focusPrimary(): void {
  void nextTick(() => {
    if (saveGuardState.phase === 'discard') confirmDiscardBtn.value?.focus();
    else retryBtn.value?.focus();
  });
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  if (saveGuardState.busy) return;
  if (saveGuardState.phase === 'discard') guardBackFromDiscard();
  else cancelSaveGuard();
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true);
  focusPrimary();
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true);
});

watch(
  () => saveGuardState.phase,
  () => focusPrimary(),
);
watch(
  () => saveGuardState.busy,
  (busy) => {
    if (!busy) focusPrimary();
  },
);
</script>

<template>
  <div
    class="modal-mask save-guard-mask"
    @mousedown.self="!saveGuardState.busy && cancelSaveGuard()"
  >
    <div
      ref="modalRef"
      id="save-fail-dialog"
      class="modal save-guard"
      role="dialog"
      aria-modal="true"
      aria-labelledby="save-fail-title"
      :data-intent="saveGuardState.intent"
      :data-phase="saveGuardState.phase"
      :aria-busy="saveGuardState.busy ? 'true' : 'false'"
    >
      <template v-if="saveGuardState.phase === 'prompt'">
        <h2 id="save-fail-title">{{ title }}</h2>
        <div class="modal-body">
          <p>{{ message }}</p>
          <p id="save-fail-reason" class="save-guard-reason" role="alert">
            {{ t('原因') }}{{ reasonColon }}{{ errorText }}
          </p>
        </div>
        <div class="m-actions save-guard-actions">
          <button
            id="save-fail-cancel"
            class="btn"
            type="button"
            :disabled="saveGuardState.busy"
            @click="cancelSaveGuard"
          >
            {{ t('取消') }}
          </button>
          <button
            id="save-fail-discard"
            class="btn btn-danger"
            type="button"
            :disabled="saveGuardState.busy"
            @click="guardAskDiscard"
          >
            {{ discardLabel }}
          </button>
          <button
            id="save-fail-retry"
            ref="retryBtn"
            class="btn btn-primary"
            type="button"
            :disabled="saveGuardState.busy"
            :aria-busy="saveGuardState.busy ? 'true' : 'false'"
            @click="guardRetrySave"
          >
            {{ retryLabel }}
          </button>
        </div>
      </template>

      <template v-else>
        <h2 id="save-fail-title">{{ t('确认放弃未保存改动？') }}</h2>
        <div class="modal-body">
          <p id="save-fail-discard-count" class="save-guard-warning">{{ discardWarning }}</p>
          <p>{{ stillProceed }}</p>
        </div>
        <div class="m-actions save-guard-actions">
          <button
            id="save-fail-back"
            class="btn"
            type="button"
            :disabled="saveGuardState.busy"
            @click="guardBackFromDiscard"
          >
            {{ t('返回') }}
          </button>
          <button
            id="save-fail-confirm-discard"
            ref="confirmDiscardBtn"
            class="btn btn-danger"
            type="button"
            :disabled="saveGuardState.busy"
            @click="guardConfirmDiscard"
          >
            {{ confirmDiscardLabel }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
