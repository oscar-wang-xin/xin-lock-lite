<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { t } from '../../i18n/index.ts';
import AuthFrame from './AuthFrame.vue';
import AuthModal from './AuthModal.vue';
import {
  authState,
  confirmNewRecoveryShown,
  confirmRecoveryShown,
  copyRecoveryKey,
  skipNewRecoveryShown,
} from '../../features/auth/store.ts';
import { formatRecoveryKey, normalizeRecoveryKey } from '../../features/recovery/recovery.ts';

const ack = ref(false);
const error = ref('');
const skipOpen = ref(false);
const skipBusy = ref(false);
const continueBusy = ref(false);

const isRecover = computed(() => authState.recoveryContext === 'recover');
const title = computed(() => (isRecover.value ? '保存新的恢复密钥' : '保存你的恢复密钥'));
const desc = computed(() =>
  isRecover.value
    ? '主密码已重设，旧的恢复密钥和旧主密码均已失效。新的恢复密钥只显示这一次，请抄写或打印后离线保存；不要和备份放在一起。'
    : '忘记主密码时，用它重置主密码并取回账册。它只显示这一次，请抄写或打印后离线保存；不要和备份放在一起。',
);
const displayKey = computed(() => {
  const raw = authState.recoveryKey ?? '';
  return raw ? formatRecoveryKey(normalizeRecoveryKey(raw)) : '';
});

watch(
  () => authState.screen,
  async () => {
    ack.value = false;
    error.value = '';
    skipOpen.value = false;
    skipBusy.value = false;
    continueBusy.value = false;
    await nextTick();
  },
);

function onCopy(): void {
  void copyRecoveryKey();
}

async function onContinue(): Promise<void> {
  if (!ack.value || continueBusy.value) return;
  continueBusy.value = true;
  error.value = '';
  const res = isRecover.value ? await confirmNewRecoveryShown(true) : await confirmRecoveryShown(true);
  continueBusy.value = false;
  if (!res.ok) error.value = t(res.error);
}

function onSkipClick(): void {
  if (continueBusy.value) return;
  skipOpen.value = true;
}

async function onSkipConfirm(): Promise<void> {
  if (skipBusy.value) return;
  skipBusy.value = true;
  skipOpen.value = false;
  await skipNewRecoveryShown();
  skipBusy.value = false;
}
</script>

<template>
  <AuthFrame sub="鑫锁.lite · 恢复密钥" wide label="保存恢复密钥">
    <h1 id="recshow-title" class="auth-title">{{ t(title) }}</h1>
    <p id="recshow-desc" class="auth-desc">{{ t(desc) }}</p>
    <div id="recshow-key" class="reckey" role="textbox" aria-readonly="true" :aria-label="t('恢复密钥')">
      {{ displayKey }}
    </div>
    <div class="reckey-row">
      <button id="recshow-copy" class="dbtn reckey-copy" type="button" @click="onCopy">
        {{ t('复制恢复密钥') }}
      </button>
    </div>
    <p class="reckey-warn">
      {{ t('与主密码同权：拿到这本账册文件和恢复密钥即可解密，请像保管主密码一样保管它。') }}
    </p>
    <label class="check reckey-check">
      <input id="recshow-ack" v-model="ack" type="checkbox" @change="error = ''" />
      <span>{{ t('我已离线保存恢复密钥') }}</span>
    </label>
    <div v-if="error" class="auth-error" role="alert">{{ error }}</div>
    <button
      id="recshow-continue"
      class="btn-seal reckey-go"
      type="button"
      :disabled="!ack || continueBusy"
      @click="onContinue"
    >
      {{ t('我已保存，进入账册') }}
    </button>
    <button
      v-if="isRecover"
      id="recshow-skip"
      class="linkbtn later-link"
      type="button"
      :disabled="continueBusy"
      @click="onSkipClick"
    >
      {{ t('稍后设置（不推荐）') }}
    </button>

    <AuthModal
      v-if="skipOpen"
      title="稍后保存新的恢复密钥？"
      cancel-label="取消"
      confirm-label="仍要进入"
      :busy="skipBusy"
      @cancel="skipOpen = false"
      @confirm="onSkipConfirm"
    >
      <p>
        {{ t('新的恢复密钥已经生效，但只显示这一次。若现在不保存，以后无法再次查看，只能到「配置 → 恢复密钥」重新生成；重新生成后这把新密钥也会失效。') }}
      </p>
    </AuthModal>
  </AuthFrame>
</template>
