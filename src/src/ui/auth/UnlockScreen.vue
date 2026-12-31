<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { t, tDynamic } from '../../i18n/index.ts';
import AuthFrame from './AuthFrame.vue';
import AuthModal from './AuthModal.vue';
import {
  authState,
  lockNoteText,
  openRestoreFromLock,
  refreshLockGuard,
  requestRecovery,
  unlockWithPassword,
} from '../../features/auth/store.ts';
import {
  cooldownMessage,
  LOCK_GUARD_LOCKED_MSG,
  lockGuardRemainingSec,
} from '../../features/auth/lockGuard.ts';

const password = ref('');
const error = ref('');
const shaking = ref(false);
const pwRef = ref<HTMLInputElement | null>(null);
const unsetOpen = ref(false);
const remainingSec = ref(lockGuardRemainingSec(authState.lockDeadlineMs));
let cooldownTimer: number | null = null;

const locked = computed(() => authState.lockGuard.locked === true);
const cooling = computed(() => !locked.value && remainingSec.value > 0);
const formDisabled = computed(() => authState.busy || locked.value || cooling.value);
const note = computed(() => lockNoteText());
const busyLabel = computed(() => (authState.busy ? t(authState.busyKey || '解密中…') : t('开封')));
// 停用文案 / 冷却倒计时文字优先于普通错误；均走 tDynamic（EN 词典 + 第 33 条规则）。
const displayError = computed(() => {
  if (locked.value) return tDynamic(LOCK_GUARD_LOCKED_MSG);
  if (cooling.value) return tDynamic(cooldownMessage(remainingSec.value));
  return error.value ? tDynamic(error.value) : '';
});

function shake(): void {
  shaking.value = false;
  window.setTimeout(() => {
    shaking.value = true;
    window.setTimeout(() => {
      shaking.value = false;
    }, 380);
  }, 0);
}

async function focusPw(): Promise<void> {
  await nextTick();
  pwRef.value?.focus();
  pwRef.value?.select();
}

function stopCooldownTimer(): void {
  if (cooldownTimer !== null) {
    window.clearInterval(cooldownTimer);
    cooldownTimer = null;
  }
}

function startCooldownTimer(): void {
  if (cooldownTimer !== null) return;
  cooldownTimer = window.setInterval(() => {
    void onCooldownTick();
  }, 250);
}

function syncCooldown(): void {
  remainingSec.value = lockGuardRemainingSec(authState.lockDeadlineMs);
  if (remainingSec.value > 0) startCooldownTimer();
  else stopCooldownTimer();
}

/** 倒计时到期：与后端状态再同步；确认解除后清空输入 / 错误并聚焦输入框。 */
async function onCooldownTick(): Promise<void> {
  remainingSec.value = lockGuardRemainingSec(authState.lockDeadlineMs);
  if (remainingSec.value > 0) return;
  stopCooldownTimer();
  await refreshLockGuard();
  if (locked.value) {
    remainingSec.value = 0;
    return;
  }
  remainingSec.value = lockGuardRemainingSec(authState.lockDeadlineMs);
  if (remainingSec.value > 0) {
    startCooldownTimer();
    return;
  }
  error.value = '';
  password.value = '';
  await focusPw();
}

async function onSubmit(): Promise<void> {
 // 停用 / 冷却中禁止表单提交（输入与按钮禁用；防 Enter / 直派 submit）。
  if (authState.busy || locked.value || cooling.value || authState.lockDeadlineMs > Date.now()) return;
  const res = await unlockWithPassword(password.value);
  if (!res.ok) {
    if (!res.error) return;
    error.value = res.error;
    if (res.shake) {
      shake();
      await nextTick();
      if (!formDisabled.value) await focusPw();
    }
  } else {
    error.value = '';
  }
}

function onRecoverClick(): void {
  const r = requestRecovery();
  if (r === 'unset') {
    unsetOpen.value = true;
    return;
  }
  unsetOpen.value = false;
}

function onRestoreClick(): void {
  void openRestoreFromLock();
}

watch(
  () => authState.lockDeadlineMs,
  () => {
    syncCooldown();
  },
);

watch(locked, (v) => {
  if (v) {
    password.value = '';
    error.value = '';
    stopCooldownTimer();
    remainingSec.value = 0;
  }
});

onMounted(async () => {
 // 进入锁屏（启动 / 锁屏 / 恢复屏返回）重新查询后端 / mock guard。
  await refreshLockGuard();
  syncCooldown();
  if (locked.value) password.value = '';
  await nextTick();
  if (!locked.value && !cooling.value) pwRef.value?.focus();
});

onUnmounted(() => {
  stopCooldownTimer();
});
</script>

<template>
  <AuthFrame sub="鑫锁.lite · 本地加密" label="解锁">
    <form id="lock-form" autocomplete="off" novalidate :class="{ shake: shaking }" @submit.prevent="onSubmit">
      <label class="field">
        <span>{{ t('主密码') }}</span>
        <input
          id="lock-pw"
          ref="pwRef"
          v-model="password"
          type="password"
          name="pw"
          :placeholder="t('输入主密码开封')"
          maxlength="64"
          autocomplete="current-password"
          aria-describedby="lock-error"
          :disabled="formDisabled"
          @input="error = ''"
        />
      </label>
      <div id="lock-error" class="auth-error" role="alert">{{ displayError }}</div>
      <button class="btn-seal" type="submit" id="lock-btn" :disabled="formDisabled">
        {{ busyLabel }}
      </button>
    </form>
    <p class="auth-note" id="lock-note" aria-live="polite">{{ note }}</p>
    <div class="auth-links">
      <button class="linkbtn" id="lock-restore" type="button" @click="onRestoreClick">
        {{ t('数据损坏？从备份恢复') }}
      </button>
      <span aria-hidden="true">·</span>
      <button class="linkbtn" id="lock-recover" type="button" @click="onRecoverClick">
        {{ t('忘记主密码？用恢复密钥') }}
      </button>
    </div>

    <AuthModal
      v-if="unsetOpen"
      title="未设置恢复密钥"
      single
      confirm-label="关闭"
      @cancel="unsetOpen = false"
      @confirm="unsetOpen = false"
    >
      <p>{{ t('这本账册创建时没有设置恢复密钥。忘记主密码后将无法找回账册数据。') }}</p>
    </AuthModal>
  </AuthFrame>
</template>
