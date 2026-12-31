<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { t } from '../../i18n/index.ts';
import AuthFrame from './AuthFrame.vue';
import {
  authState,
  backToUnlock,
  submitNewPassword,
  submitRecoveryKey,
  validateNewPassword,
} from '../../features/auth/store.ts';

const key = ref('');
const keyError = ref('');
const keyShaking = ref(false);
const keyRef = ref<HTMLInputElement | null>(null);

const pw1 = ref('');
const pw2 = ref('');
const pwError = ref('');
const pwShaking = ref(false);
const pw1Ref = ref<HTMLInputElement | null>(null);
const pw2Ref = ref<HTMLInputElement | null>(null);

function shake(which: 'key' | 'pw'): void {
  if (which === 'key') {
    keyShaking.value = false;
    window.setTimeout(() => {
      keyShaking.value = true;
      window.setTimeout(() => {
        keyShaking.value = false;
      }, 380);
    }, 0);
  } else {
    pwShaking.value = false;
    window.setTimeout(() => {
      pwShaking.value = true;
      window.setTimeout(() => {
        pwShaking.value = false;
      }, 380);
    }, 0);
  }
}

async function focusKey(): Promise<void> {
  await nextTick();
  keyRef.value?.focus();
  keyRef.value?.select();
}

async function focusPw(fields: { pw1?: boolean; pw2?: boolean } = { pw1: true }): Promise<void> {
  await nextTick();
  if (fields.pw2) {
    pw2Ref.value?.focus();
    pw2Ref.value?.select();
  } else {
    pw1Ref.value?.focus();
    pw1Ref.value?.select();
  }
}

function resetStep(): void {
  key.value = '';
  keyError.value = '';
  keyShaking.value = false;
  pw1.value = '';
  pw2.value = '';
  pwError.value = '';
  pwShaking.value = false;
}

watch(
  () => authState.screen,
  async (screen) => {
    resetStep();
    if (screen === 'recovery-step1') await focusKey();
    if (screen === 'recovery-step2') await focusPw({ pw1: true });
  },
);

async function onSubmitKey(): Promise<void> {
  if (authState.busy) return;
  const res = await submitRecoveryKey(key.value);
  if (!res.ok) {
    if (!res.error) return;
    keyError.value = t(res.error);
    if (res.shake) {
      shake('key');
      await focusKey();
    }
  } else {
    keyError.value = '';
  }
}

async function onSubmitPassword(): Promise<void> {
  if (authState.busy) return;
  const err = validateNewPassword(pw1.value, pw2.value, { emptyKey: '请输入新主密码' });
  if (err) {
    pwError.value = t(err);
    shake('pw');
    await focusPw({ pw1: !pw1.value, pw2: !!pw1.value });
    return;
  }
  const res = await submitNewPassword(pw1.value, pw2.value);
  if (!res.ok) {
    if (!res.error) return;
    pwError.value = t(res.error);
    if (res.shake) {
      shake('pw');
      await focusPw({ pw1: true });
    }
  } else {
    pwError.value = '';
  }
}

onMounted(() => {
  if (authState.screen === 'recovery-step2') void focusPw({ pw1: true });
  else void focusKey();
});
</script>

<template>
  <AuthFrame sub="鑫锁.lite · 恢复密钥" label="用恢复密钥解锁">
    <template v-if="authState.screen === 'recovery-step1'">
      <div id="recover-step1">
        <h1 class="auth-title">{{ t('用恢复密钥解锁') }}</h1>
        <p class="auth-desc">
          {{ t('输入设置时保存的恢复密钥，验证通过后可设置新的主密码。恢复密钥与主密码同权，请不要泄露给他人。') }}
        </p>
        <form
          id="recover-form"
          autocomplete="off"
          novalidate
          :class="{ shake: keyShaking }"
          @submit.prevent="onSubmitKey"
        >
          <label class="field">
            <span>{{ t('恢复密钥') }}</span>
            <input
              id="recover-key"
              ref="keyRef"
              v-model="key"
              class="reckey-input"
              type="text"
              name="rk"
              :placeholder="t('XXXX-XXXX-XXXX-XXXX-XXXX-XXXX')"
              maxlength="40"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              aria-describedby="recover-error"
              :disabled="authState.busy"
              @input="keyError = ''"
            />
          </label>
          <div id="recover-error" class="auth-error" role="alert">{{ keyError }}</div>
          <button class="btn-seal" type="submit" :disabled="authState.busy">
            {{ authState.busy ? t(authState.busyKey || '正在验证…') : t('验证恢复密钥') }}
          </button>
        </form>
        <button id="recover-cancel" class="linkbtn later-link" type="button" :disabled="authState.busy" @click="backToUnlock">
          {{ t('返回主密码') }}
        </button>
      </div>
    </template>

    <template v-else>
      <div id="recover-step2">
        <h1 class="auth-title">{{ t('设置新的主密码') }}</h1>
        <p class="auth-desc">
          {{ t('恢复密钥验证通过。请设置新的主密码；旧的恢复密钥将作废，下一步会展示新的恢复密钥。') }}
        </p>
        <form
          id="recover-pw-form"
          autocomplete="off"
          novalidate
          :class="{ shake: pwShaking }"
          @submit.prevent="onSubmitPassword"
        >
          <label class="field">
            <span>{{ t('新主密码') }}</span>
            <input
              id="recover-pw1"
              ref="pw1Ref"
              v-model="pw1"
              type="password"
              name="npw1"
              :placeholder="t('输入新主密码')"
              maxlength="64"
              autocomplete="new-password"
              aria-describedby="recover-pw-error"
              :disabled="authState.busy"
              @input="pwError = ''"
            />
          </label>
          <label class="field">
            <span>{{ t('再输一遍') }}</span>
            <input
              id="recover-pw2"
              ref="pw2Ref"
              v-model="pw2"
              type="password"
              name="npw2"
              :placeholder="t('确认新主密码')"
              maxlength="64"
              autocomplete="new-password"
              :disabled="authState.busy"
              @input="pwError = ''"
            />
          </label>
          <div id="recover-pw-error" class="auth-error" role="alert">{{ pwError }}</div>
          <button class="btn-seal" type="submit" :disabled="authState.busy">
            {{ authState.busy ? t(authState.busyKey || '重设中…') : t('重设并继续') }}
          </button>
        </form>
        <button id="recover-cancel2" class="linkbtn later-link" type="button" :disabled="authState.busy" @click="backToUnlock">
          {{ t('返回主密码') }}
        </button>
      </div>
    </template>
  </AuthFrame>
</template>
