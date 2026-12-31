<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { t } from '../../i18n/index.ts';
import AuthFrame from './AuthFrame.vue';
import AuthModal from './AuthModal.vue';
import FirstRunDataDirModal from './FirstRunDataDirModal.vue';
import {
  authState,
  submitFirstRun,
  submitFirstRunWithoutRecovery,
  validateNewPassword,
} from '../../features/auth/store.ts';

const pw1 = ref('');
const pw2 = ref('');
const ack = ref(false);
const error = ref('');
const shaking = ref(false);
const pw1Ref = ref<HTMLInputElement | null>(null);
const pw2Ref = ref<HTMLInputElement | null>(null);
const ackRef = ref<HTMLInputElement | null>(null);

const skipOpen = ref(false);
const skipBusy = ref(false);
const skipError = ref('');

function shake(): void {
  shaking.value = false;
  window.setTimeout(() => {
    shaking.value = true;
    window.setTimeout(() => {
      shaking.value = false;
    }, 380);
  }, 0);
}

async function focusInvalid(p: string, c: string, a: boolean): Promise<void> {
  await nextTick();
  if (!p) {
    pw1Ref.value?.focus();
    pw1Ref.value?.select();
  } else if (p !== c) {
    pw2Ref.value?.focus();
    pw2Ref.value?.select();
  } else if (!a) {
    ackRef.value?.focus();
  }
}

function clearError(): void {
  if (error.value) error.value = '';
}

async function onSubmit(): Promise<void> {
  if (authState.busy) return;
  const res = await submitFirstRun(pw1.value, pw2.value, ack.value);
  if (!res.ok) {
    error.value = t(res.error);
    if (res.shake) {
      shake();
      await focusInvalid(pw1.value, pw2.value, ack.value);
    }
  } else {
    error.value = '';
  }
}

function onSkipClick(): void {
  if (authState.busy) return;
  const err = validateNewPassword(pw1.value, pw2.value, { requireAck: true, ack: ack.value });
  if (err) {
    error.value = t(err);
    shake();
    void focusInvalid(pw1.value, pw2.value, ack.value);
    return;
  }
  error.value = '';
  skipError.value = '';
  skipOpen.value = true;
}

async function onSkipConfirm(): Promise<void> {
  if (skipBusy.value || authState.busy) return;
  skipBusy.value = true;
  skipError.value = '';
  const res = await submitFirstRunWithoutRecovery(pw1.value, pw2.value, ack.value);
  skipBusy.value = false;
  if (!res.ok) {
    skipError.value = t(res.error);
    return;
  }
  skipOpen.value = false;
}

const showDirModal = computed(() => authState.firstRun && !authState.firstRunDirDone);

onMounted(() => {
 // 首次选择数据存放目录模态先于本屏取焦点；选完（确认）后再聚焦主密码输入框。
  if (!showDirModal.value) void nextTick(() => pw1Ref.value?.focus());
});

function onDirDone(): void {
  void nextTick(() => pw1Ref.value?.focus());
}

// 兜底：模态因 adopted 卸载时组件本身不 emit；模态关闭后统一把焦点交给主密码输入框。
watch(showDirModal, (visible) => {
  if (!visible) void nextTick(() => pw1Ref.value?.focus());
});
</script>

<template>
  <AuthFrame sub="鑫锁.lite · 首次使用" label="设置主密码">
    <h1 class="auth-title">{{ t('设置主密码') }}</h1>
    <p class="auth-desc">
      {{ t('主密码是打开这本账册的唯一钥匙，只存在你的脑子里。忘记时可凭恢复密钥重置。') }}
    </p>
    <form id="setup-form" autocomplete="off" novalidate :class="{ shake: shaking }" @submit.prevent="onSubmit">
      <label class="field">
        <span>{{ t('主密码') }}</span>
        <input
          id="setup-pw1"
          ref="pw1Ref"
          v-model="pw1"
          type="password"
          name="pw1"
          :placeholder="t('输入主密码')"
          maxlength="64"
          autocomplete="new-password"
          aria-describedby="setup-error"
          :disabled="authState.busy"
          @input="clearError"
        />
      </label>
      <label class="field">
        <span>{{ t('再输一遍') }}</span>
        <input
          id="setup-pw2"
          ref="pw2Ref"
          v-model="pw2"
          type="password"
          name="pw2"
          :placeholder="t('确认主密码')"
          maxlength="64"
          autocomplete="new-password"
          :disabled="authState.busy"
          @input="clearError"
        />
      </label>
      <div id="setup-error" class="auth-error" role="alert">{{ error }}</div>
      <label class="check">
        <input
          id="setup-ack"
          ref="ackRef"
          v-model="ack"
          type="checkbox"
          :disabled="authState.busy"
          @change="clearError"
        />
        <span>{{ t('我明白：主密码不保存在任何地方；忘记主密码只能用恢复密钥找回，两者都丢失将无法恢复。') }}</span>
      </label>
      <button class="btn-seal" type="submit" :disabled="authState.busy">
        {{ authState.busy ? t(authState.busyKey) : t('封存并开始') }}
      </button>
    </form>
    <button id="setup-skip" class="linkbtn later-link" type="button" :disabled="authState.busy" @click="onSkipClick">
      {{ t('稍后设置（不推荐）') }}
    </button>

    <AuthModal
      v-if="skipOpen"
      title="稍后设置恢复密钥？"
      cancel-label="取消"
      confirm-label="仍要跳过"
      :busy="skipBusy"
      @cancel="skipOpen = false"
      @confirm="onSkipConfirm"
    >
      <p>{{ t('未设置恢复密钥时，忘记主密码将无法找回账册数据。之后可以在「配置 → 恢复密钥」里生成。') }}</p>
      <div v-if="skipError" class="auth-error" role="alert">{{ skipError }}</div>
    </AuthModal>

    <FirstRunDataDirModal v-if="showDirModal" @done="onDirDone" />
  </AuthFrame>
</template>
