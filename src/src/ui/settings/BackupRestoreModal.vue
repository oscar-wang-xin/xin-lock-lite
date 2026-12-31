<script setup lang="ts">
/**
 * drawer backup restore: confirm (replace main file, old file kept as backup) →
 * credentials (password or recovery key, validated locally) → restore_backup → unlock screen.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import type { BackupInfo } from '../../bridge.ts';
import { restoreBackupFromApp } from '../../features/auth/store.ts';
import { validateRecoveryKey } from '../../features/recovery/recovery.ts';
import { formatBackupSize, formatBackupTime } from '../../features/auth/format.ts';
import { t, tDynamic } from '../../i18n/index.ts';
import { cooldownMessage } from '../../features/auth/lockGuard.ts';
import { useFocusTrap } from '../useFocusTrap.ts';

const props = defineProps<{ backup: BackupInfo }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'restored'): void;
}>();

const stage = ref<'confirm' | 'credential'>('confirm');
const credKind = ref<'password' | 'recovery'>('password');
const credValue = ref('');
const credError = ref('');
const busy = ref(false);
const nextBtn = ref<HTMLButtonElement | null>(null);
const credInput = ref<HTMLInputElement | null>(null);
// 恢复密码分支复用 冷却；本地倒计时实时刷新错误并禁用提交。
const coolingUntilMs = ref(0);
const nowTick = ref(Date.now());
let cooldownTimer: ReturnType<typeof setInterval> | null = null;
const modalRef = ref<HTMLElement | null>(null);
useFocusTrap(modalRef, {
  initialFocus: () => (stage.value === 'confirm' ? nextBtn.value : credInput.value),
});

const backupTime = computed(() => formatBackupTime(props.backup.timestamp));
const backupSize = computed(() => formatBackupSize(props.backup.size));
const coolingSec = computed(() => {
  const left = coolingUntilMs.value - nowTick.value;
  return left > 0 ? Math.ceil(left / 1000) : 0;
});
// 冷却只约束主密码分支；切到恢复密钥后立即解除输入/提交/文案限制，取消始终仅受 busy 约束。
const passwordCooling = computed(() => credKind.value === 'password' && coolingSec.value > 0);
const credErrorText = computed(() =>
  passwordCooling.value
    ? tDynamic(cooldownMessage(coolingSec.value))
    : credError.value
      ? tDynamic(credError.value)
      : '',
);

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
const credPlaceholder = computed(() =>
  credKind.value === 'password' ? t('输入备份的主密码') : t('输入备份的恢复密钥'),
);

async function focusStage(): Promise<void> {
  await nextTick();
  if (stage.value === 'confirm') nextBtn.value?.focus();
  else credInput.value?.focus();
}

function close(): void {
  if (busy.value) return;
  emit('close');
}

function toCredential(): void {
  if (busy.value) return;
  credError.value = '';
  credValue.value = '';
  credKind.value = 'password';
  stage.value = 'credential';
  void focusStage();
}

function setCredKind(kind: 'password' | 'recovery'): void {
  if (busy.value || credKind.value === kind) return;
  credKind.value = kind;
  credError.value = '';
  credValue.value = '';
  void focusStage();
}

function onCredInput(): void {
  if (credError.value) credError.value = '';
}

async function submitCredential(): Promise<void> {
  if (busy.value || passwordCooling.value) return;
  let kind = credKind.value;
  let value = credValue.value;
  if (kind === 'password') {
    if (!value) {
      credError.value = '请输入主密码';
      await focusStage();
      return;
    }
  } else {
    const v = validateRecoveryKey(value);
    if (v.reason === 'empty') {
      credError.value = '请输入恢复密钥';
      await focusStage();
      return;
    }
    if (!v.ok) {
      credError.value = '恢复密钥无效，请检查抄写';
      await focusStage();
      return;
    }
    value = v.norm;
  }
  busy.value = true;
  credError.value = '';
  try {
    const res = await restoreBackupFromApp(props.backup.name, { kind, value });
    if (!res.ok) {
      credError.value = res.error || '未知错误';
      if (kind === 'password' && res.retryAfterSec && res.retryAfterSec > 0) {
        startCooldown(res.retryAfterSec);
      }
      busy.value = false;
      await focusStage();
      if (credInput.value) credInput.value.select();
      return;
    }
    credValue.value = '';
    busy.value = false;
    emit('restored');
  } catch {
    credError.value = '未知错误';
    busy.value = false;
    await focusStage();
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  close();
}

function onCredKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    void submitCredential();
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true);
  if (cooldownTimer) clearInterval(cooldownTimer);
  credValue.value = '';
});
</script>

<template>
  <div class="modal-mask" @mousedown.self="close">
    <div
      id="bk-restore-dialog"
      ref="modalRef"
      class="modal bk-restore-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bk-restore-title"
      :data-stage="stage"
      :aria-busy="busy ? 'true' : 'false'"
    >
      <template v-if="stage === 'confirm'">
        <h2 id="bk-restore-title">{{ t('从备份恢复？') }}</h2>
        <div class="modal-body">
          <p id="bk-restore-backup" class="bk-restore-meta">
            <span class="bk-time">{{ backupTime }}</span>
            <span class="bk-size">{{ backupSize }}</span>
          </p>
          <p id="bk-restore-warning" class="bk-restore-warning">
            {{ t('将替换当前文件，旧文件会先留底。') }}
          </p>
          <p>{{ t('恢复后需用该备份当时的主密码或恢复密钥重新解锁。') }}</p>
        </div>
        <div class="m-actions">
          <button id="bk-restore-cancel" class="btn" type="button" @click="close">
            {{ t('取消') }}
          </button>
          <button
            id="bk-restore-next"
            ref="nextBtn"
            class="btn btn-primary"
            type="button"
            @click="toCredential"
          >
            {{ t('确认继续') }}
          </button>
        </div>
      </template>

      <template v-else>
        <h2 id="bk-restore-title">{{ t('输入备份凭据') }}</h2>
        <div class="modal-body">
          <p class="bk-restore-meta">
            <span class="bk-time">{{ backupTime }}</span>
            <span class="bk-size">{{ backupSize }}</span>
          </p>
          <p id="bk-cred-hint">{{ t('请使用该备份当时的主密码或恢复密钥。') }}</p>
          <div class="bk-kind" role="radiogroup" :aria-label="t('备份凭据')">
            <label class="bk-kind-opt" :class="{ on: credKind === 'password' }">
              <input
                id="bk-cred-kind-password"
                type="radio"
                name="bk-cred-kind"
                :checked="credKind === 'password'"
                :disabled="busy"
                @change="setCredKind('password')"
              />
              <span>{{ t('主密码') }}</span>
            </label>
            <label class="bk-kind-opt" :class="{ on: credKind === 'recovery' }">
              <input
                id="bk-cred-kind-recovery"
                type="radio"
                name="bk-cred-kind"
                :checked="credKind === 'recovery'"
                :disabled="busy"
                @change="setCredKind('recovery')"
              />
              <span>{{ t('恢复密钥') }}</span>
            </label>
          </div>
          <input
            id="bk-cred"
            ref="credInput"
            class="bk-cred-input"
            :type="credKind === 'password' ? 'password' : 'text'"
            :value="credValue"
            :placeholder="credPlaceholder"
            :disabled="busy || passwordCooling"
            autocomplete="off"
            spellcheck="false"
            :aria-invalid="credErrorText ? 'true' : 'false'"
            aria-describedby="bk-cred-error"
            @input="credValue = ($event.target as HTMLInputElement).value; onCredInput()"
            @keydown="onCredKeydown"
          />
          <p v-if="credErrorText" id="bk-cred-error" class="bk-cred-error" role="alert">
            {{ credErrorText }}
          </p>
        </div>
        <div class="m-actions">
          <button id="bk-cred-cancel" class="btn" type="button" :disabled="busy" @click="close">
            {{ t('取消') }}
          </button>
          <button
            id="bk-cred-submit"
            class="btn btn-primary"
            type="button"
            :disabled="busy || passwordCooling"
            :aria-busy="busy ? 'true' : 'false'"
            @click="submitCredential"
          >
            {{ busy ? t('恢复中…') : t('确认恢复') }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
