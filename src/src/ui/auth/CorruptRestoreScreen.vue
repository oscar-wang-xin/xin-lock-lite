<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { t, tDynamic } from '../../i18n/index.ts';
import { cooldownMessage } from '../../features/auth/lockGuard.ts';
import AuthFrame from './AuthFrame.vue';
import AuthModal from './AuthModal.vue';
import {
  authState,
  backFromCorrupt,
  restoreBackup,
  selectBackup,
} from '../../features/auth/store.ts';
import { formatBackupSize, formatBackupTime } from '../../features/auth/format.ts';

const dialogOpen = ref(false);
const credKind = ref<'password' | 'recovery'>('password');
const credValue = ref('');
const dialogError = ref('');
const dialogShaking = ref(false);
// 冷却倒计时（TOO_MANY_ATTEMPTS.retryAfterSec）实时显示并禁用确认。
const coolingUntilMs = ref(0);
const nowTick = ref(Date.now());
let cooldownTimer: ReturnType<typeof setInterval> | null = null;
const coolingSec = computed(() => {
  const left = coolingUntilMs.value - nowTick.value;
  return left > 0 ? Math.ceil(left / 1000) : 0;
});
// 冷却只约束主密码分支；恢复密钥分支不受主密码失败冷却影响，也不显示主密码倒计时。
const passwordCooling = computed(() => credKind.value === 'password' && coolingSec.value > 0);
const dialogErrorText = computed(() => {
  if (passwordCooling.value) return tDynamic(cooldownMessage(coolingSec.value));
  return dialogError.value ? tDynamic(dialogError.value) : '';
});

function startCooldown(sec: number): void {
  if (!(sec > 0)) return;
  coolingUntilMs.value = Date.now() + sec * 1000;
  nowTick.value = Date.now();
  if (cooldownTimer) clearInterval(cooldownTimer);
  cooldownTimer = setInterval(() => {
    nowTick.value = Date.now();
    if (coolingUntilMs.value <= nowTick.value) {
      coolingUntilMs.value = 0;
      if (cooldownTimer) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }
    }
  }, 250);
}

onBeforeUnmount(() => {
  if (cooldownTimer) clearInterval(cooldownTimer);
});

const isFromLock = computed(() => authState.corruptSource === 'lock');
const latestName = computed(() => {
  const b = authState.backups.find((x) => !x.corrupt);
  return b ? b.name : null;
});
const selectedBackup = computed(
  () => authState.backups.find((b) => b.name === authState.restoreSelected && !b.corrupt) ?? null,
);
const hasUsable = computed(() => authState.backups.some((b) => !b.corrupt));

const desc = computed(() => {
  if (isFromLock.value) return '从滚动备份中选择一份恢复到当前账册；恢复前会把当前文件留底。';
  const c = authState.corrupt;
  if (c && c.corrupt && c.tmpResidual) {
    return '主文件可能已损坏，且检测到上次写入残留的临时文件（vault.xinlock.tmp）。可从备份恢复；替换前会把当前文件留底。';
  }
  if (c && c.tmpResidual && !c.corrupt) {
    return '检测到上次写入残留的临时文件（vault.xinlock.tmp），主文件可能尚未写完。可从备份恢复；替换前会把当前文件留底。';
  }
  return 'vault.xinlock 可能已损坏，或上次写入被中断。可从备份恢复；替换前会把当前文件留底。';
});

const restoreDisabled = computed(() => !authState.restoreSelected || authState.busy);
const credPlaceholder = computed(() =>
  credKind.value === 'password' ? '输入备份的主密码' : '输入备份的恢复密钥',
);

function openDialog(): void {
  if (restoreDisabled.value) return;
  dialogError.value = '';
  credValue.value = '';
  credKind.value = 'password';
  dialogOpen.value = true;
}

function closeDialog(): void {
  if (authState.busy) return;
  dialogOpen.value = false;
  dialogError.value = '';
  credValue.value = '';
}

function switchKind(kind: 'password' | 'recovery'): void {
  if (authState.busy || credKind.value === kind) return;
  credKind.value = kind;
  credValue.value = '';
  dialogError.value = '';
}

function shakeDialog(): void {
  dialogShaking.value = false;
  window.setTimeout(() => {
    dialogShaking.value = true;
    window.setTimeout(() => {
      dialogShaking.value = false;
    }, 380);
  }, 0);
}

async function onConfirmRestore(): Promise<void> {
  if (authState.busy || passwordCooling.value || !selectedBackup.value) return;
  dialogError.value = '';
  const res = await restoreBackup(selectedBackup.value.name, credKind.value, credValue.value);
  if (!res.ok) {
    if (!res.error) return;
    dialogError.value = res.error;
    if (credKind.value === 'password' && res.retryAfterSec && res.retryAfterSec > 0) {
      startCooldown(res.retryAfterSec);
    }
    if (res.shake) shakeDialog();
  } else {
    dialogOpen.value = false;
  }
}
</script>

<template>
  <AuthFrame label="无法打开账册" :foot="false">
    <h1 class="corrupt-title">{{ t('无法打开这本账册') }}</h1>
    <p class="corrupt-desc">{{ t(desc) }}</p>

    <div class="bk-section">
      <div class="bk-section-label">{{ t('可用备份') }}</div>
      <p v-if="authState.backupsLoading" class="bk-empty">{{ t('正在检查账册…') }}</p>
      <template v-else>
        <div v-if="authState.backups.length" class="bk-list bk-window-list">
          <label
            v-for="b in authState.backups"
            :key="b.name"
            class="bk-row"
            :class="{ on: authState.restoreSelected === b.name && !b.corrupt }"
            :data-backup="b.name"
          >
            <input
              type="radio"
              name="restore-backup"
              :value="b.name"
              :checked="authState.restoreSelected === b.name && !b.corrupt"
              :disabled="b.corrupt || authState.busy"
              @change="selectBackup(b.name)"
            />
            <span class="bk-time">{{ formatBackupTime(b.timestamp) }}</span>
            <span v-if="b.corrupt" class="bk-tag bad">{{ t('不可用') }}</span>
            <span v-else-if="b.name === latestName" class="bk-tag ok">{{ t('最新可用') }}</span>
            <span class="bk-size">{{ formatBackupSize(b.size) }}</span>
          </label>
        </div>
        <p v-if="authState.backupsError" class="auth-error bk-error" role="alert">
          {{ t(authState.backupsError) }}
        </p>
        <p v-else-if="!authState.backups.length || !hasUsable" class="bk-empty">
          {{ t('未找到可用备份') }}
        </p>
      </template>
    </div>

    <div class="corrupt-actions">
      <button
        id="corrupt-restore"
        class="btn-seal"
        type="button"
        style="letter-spacing: .12em; text-indent: .12em"
        :disabled="restoreDisabled"
        @click="openDialog"
      >
        {{ t('从选中的备份恢复') }}
      </button>
      <button v-if="isFromLock" id="corrupt-back" class="btn-ghost" type="button" @click="backFromCorrupt">
        {{ t('返回') }}
      </button>
    </div>

    <AuthModal
      v-if="dialogOpen"
      title="确认从备份恢复？"
      dialog-class="restore-dialog-modal"
      :class="{ shake: dialogShaking }"
      cancel-label="取消"
      confirm-label="确认恢复"
      primary
      :busy="authState.busy"
      :confirm-disabled="passwordCooling"
      @cancel="closeDialog"
      @confirm="onConfirmRestore"
    >
      <p v-if="selectedBackup" class="bk-target">
        {{ formatBackupTime(selectedBackup.timestamp) }} · {{ formatBackupSize(selectedBackup.size) }}
      </p>
      <p class="bk-warn">{{ t('将替换当前文件，旧文件会先留底。') }}</p>
      <div class="seg" role="tablist" :aria-label="t('凭据')">
        <button type="button" role="tab" :aria-selected="credKind === 'password' ? 'true' : 'false'" :class="{ on: credKind === 'password' }" @click="switchKind('password')">
          {{ t('使用主密码') }}
        </button>
        <button type="button" role="tab" :aria-selected="credKind === 'recovery' ? 'true' : 'false'" :class="{ on: credKind === 'recovery' }" @click="switchKind('recovery')">
          {{ t('使用恢复密钥') }}
        </button>
      </div>
      <label class="field">
        <span>{{ t('凭据') }}</span>
        <input
          v-if="credKind === 'password'"
          id="restore-cred"
          v-model="credValue"
          type="password"
          name="restore-cred"
          :placeholder="t(credPlaceholder)"
          maxlength="64"
          autocomplete="off"
          :disabled="authState.busy || passwordCooling"
          @input="dialogError = ''"
        />
        <input
          v-else
          id="restore-cred"
          v-model="credValue"
          class="reckey-input"
          type="text"
          name="restore-cred"
          :placeholder="t(credPlaceholder)"
          maxlength="40"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          :disabled="authState.busy"
          @input="dialogError = ''"
        />
      </label>
      <div v-if="dialogErrorText" class="auth-error" role="alert">{{ dialogErrorText }}</div>
      <div v-if="authState.busy" class="auth-error">{{ t(authState.busyKey || '恢复中…') }}</div>
    </AuthModal>
  </AuthFrame>
</template>
