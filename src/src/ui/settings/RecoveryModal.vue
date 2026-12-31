<script setup lang="ts">
/**
 * /drawer recovery-key flow (two-phase rotation)
 * password confirmation → prepare (generate_recovery_key / regenerate_recovery_key)
 * → show one-time new key while the old key is still valid → cancel (best-effort
 * cancel_recovery_rotation; nothing written, old key stays valid) or acknowledge +
 * commit (old key becomes invalid only after commit succeeds).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { bridge, isAppError } from '../../bridge.ts';
import { bridgeErrorKey, markRecoveryCommitted } from '../../features/auth/store.ts';
import { copyPlainText } from '../../features/auth/clipboard.ts';
import { formatRecoveryKey, normalizeRecoveryKey } from '../../features/recovery/recovery.ts';
import { notifyKdfFallback } from '../../features/auth/kdf.ts';
import {
  holdSavesForRotation,
  noteRotationCommitted,
  releaseSavesForRotation,
  saveNow,
} from '../../features/save/controller.ts';
import { showToast } from '../../features/ui/toast.ts';
import { t, tDynamic } from '../../i18n/index.ts';
import { cooldownMessage } from '../../features/auth/lockGuard.ts';

const props = defineProps<{ mode: 'generate' | 'regenerate' }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'completed', mode: 'generate' | 'regenerate'): void;
}>();

const stage = ref<'password' | 'key'>('password');
const password = ref('');
const error = ref('');
const busy = ref(false);
const newKey = ref('');
const ack = ref(false);
const ackError = ref('');
// /change_password 失败计入 guard；冷却时显示实时倒计时并禁用提交。
const coolingUntilMs = ref(0);
const nowTick = ref(Date.now());
let cooldownTimer: ReturnType<typeof setInterval> | null = null;
const coolingSec = computed(() => {
  const left = coolingUntilMs.value - nowTick.value;
  return left > 0 ? Math.ceil(left / 1000) : 0;
});
const errorText = computed(() => {
  if (coolingSec.value > 0) return tDynamic(cooldownMessage(coolingSec.value));
  return error.value ? tDynamic(error.value) : '';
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

function setRecoveryError(e: unknown): void {
  error.value = recoveryErrorKey(e);
  if (isAppError(e) && e.code === 'TOO_MANY_ATTEMPTS' && typeof e.retryAfterSec === 'number') {
    startCooldown(e.retryAfterSec);
  }
}

const modalEl = ref<HTMLElement | null>(null);
const pwInput = ref<HTMLInputElement | null>(null);
const copyBtn = ref<HTMLButtonElement | null>(null);
let previousFocus: HTMLElement | null = null;

/** Active backend rotation id (only while the key display stage is open). */
let rotationId = '';
/** True only when this component called holdSavesForRotation() and must release it. */
let heldForRotation = false;
let unmounted = false;
let closing = false;

const ROTATION_RETRY_KEY = '账册已保存或有变化，恢复密钥尚未更换，请重新验证主密码';

const passwordTitle = computed(() =>
  props.mode === 'regenerate' ? '重新生成恢复密钥' : '生成恢复密钥',
);
const passwordDesc = computed(() =>
  props.mode === 'regenerate'
    ? '重新生成会先展示新密钥，确认完成后旧恢复密钥才会失效。请先输入主密码确认身份。'
    : '请先输入主密码确认身份。',
);
const keyTitle = computed(() =>
  props.mode === 'regenerate' ? '新的恢复密钥' : '恢复密钥已生成',
);
const keyDesc = computed(() =>
  props.mode === 'regenerate'
    ? '新恢复密钥尚未生效，旧恢复密钥仍然有效。请先抄写或打印新密钥并离线保存（只显示这一次，不要和备份放在一起）；勾选并确认完成后，旧密钥立即失效。'
    : '新恢复密钥尚未生效，请先抄写或打印并离线保存（只显示这一次，不要和备份放在一起）；勾选并确认完成后生效。',
);
const confirmLabel = computed(() =>
  props.mode === 'regenerate' ? '确认更换并完成' : '确认生成并完成',
);
const displayKey = computed(() => newKey.value);

function recoveryErrorKey(e: unknown): string {
  if (isAppError(e) && e.code === 'WRONG_PASSWORD') return '主密码不正确';
  return bridgeErrorKey(e);
}

function focusable(): HTMLElement[] {
  const root = modalEl.value;
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.hasAttribute('hidden'));
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (!busy.value) void cancel();
    return;
  }
  if (e.key === 'Tab') {
    const list = focusable();
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (active === first || !modalEl.value?.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !modalEl.value?.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
}

function clearSecrets(): void {
  password.value = '';
  newKey.value = '';
  ack.value = false;
  ackError.value = '';
  error.value = '';
}

function releaseRotationHold(): void {
  if (!heldForRotation) return;
  heldForRotation = false;
  releaseSavesForRotation();
}

function restoreFocus(): void {
  const el = previousFocus;
  previousFocus = null;
  if (el && el.isConnected && typeof el.focus === 'function') {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  }
}

async function cancel(): Promise<void> {
  if (busy.value || closing) return;
  closing = true;
  const rid = rotationId;
  rotationId = '';
  const hadKeyStage = stage.value === 'key';
  clearSecrets();
  if (hadKeyStage && rid) {
    busy.value = true;
    try {
      await bridge.cancel_recovery_rotation(rid);
    } catch {
      // Best-effort cancel: backend TTL / next prepare will discard any leftover pending.
    }
  }
  releaseRotationHold();
  if (unmounted) return;
  busy.value = false;
  closing = false;
  emit('close');
}

function onPasswordKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    void submitPassword();
  }
}

async function submitPassword(): Promise<void> {
  if (busy.value || coolingSec.value > 0) return;
  if (!password.value) {
    error.value = '请输入主密码';
    await nextTick();
    pwInput.value?.focus();
    return;
  }
  busy.value = true;
  error.value = '';
  try {
 // 1) Flush pending autosave first so the session/disk document is the base
    //    the backend prepare validates. A failed flush does not block prepare.
    try {
      await saveNow();
    } catch {
      // Backend prepare/sha checks decide whether rotation can proceed.
    }
    if (unmounted) return;
    // 2) Pause autosave and block non-forced background/Ctrl+S saves while the key is shown.
    holdSavesForRotation();
    heldForRotation = true;

    const res =
      props.mode === 'regenerate'
        ? await bridge.regenerate_recovery_key(password.value)
        : await bridge.generate_recovery_key(password.value);
    const raw = res && typeof res.newRecoveryKey === 'string' ? res.newRecoveryKey : '';
    const formatted = raw ? formatRecoveryKey(normalizeRecoveryKey(raw)) : '';
    const rid = res && typeof res.rotationId === 'string' ? res.rotationId : '';
    if (unmounted) {
      if (rid) {
        try {
          void bridge.cancel_recovery_rotation(rid).catch(() => {});
        } catch {
          // ignore
        }
      }
      releaseRotationHold();
      return;
    }
    if (!formatted || !rid) {
      error.value = '未知错误';
      releaseRotationHold();
      busy.value = false;
      await nextTick();
      pwInput.value?.focus();
      return;
    }
    rotationId = rid;
    newKey.value = formatted;
    password.value = '';
    notifyKdfFallback(res.kdf);
    stage.value = 'key';
    ack.value = false;
    ackError.value = '';
    busy.value = false;
    await nextTick();
    copyBtn.value?.focus();
  } catch (e) {
    if (unmounted) {
      releaseRotationHold();
      return;
    }
    releaseRotationHold();
    setRecoveryError(e);
    busy.value = false;
    await nextTick();
    pwInput.value?.focus();
    pwInput.value?.select();
  }
}

async function copyKey(): Promise<void> {
  if (!newKey.value) return;
  const ok = await copyPlainText(newKey.value);
  showToast(ok ? t('恢复密钥已复制') : t('复制失败，请手动抄写恢复密钥'));
}

async function complete(): Promise<void> {
  if (busy.value) return;
  if (!ack.value) {
    ackError.value = t('请先勾选「我已离线保存恢复密钥」');
    showToast(ackError.value);
    return;
  }
  if (!rotationId) {
    clearSecrets();
    stage.value = 'password';
    error.value = ROTATION_RETRY_KEY;
    await nextTick();
    pwInput.value?.focus();
    return;
  }
  const rid = rotationId;
  const mode = props.mode;
  busy.value = true;
  ackError.value = '';
  try {
    await bridge.commit_recovery_rotation(rid);
    if (unmounted) {
      releaseRotationHold();
      return;
    }
    rotationId = '';
    // Commit persisted the session document (including edits flushed before prepare).
    // Refresh the save state to saved without scheduling another save_vault.
    noteRotationCommitted();
    markRecoveryCommitted();
    releaseRotationHold();
    clearSecrets();
    busy.value = false;
    emit('completed', mode);
  } catch (e) {
    if (unmounted) {
      releaseRotationHold();
      return;
    }
    const code = isAppError(e) ? e.code : '';
    rotationId = '';
    const message =
      code === 'ROTATION_NOT_FOUND' || code === 'ROTATION_INVALID'
        ? ROTATION_RETRY_KEY
        : code === 'LOCKED'
          ? '账册尚未解锁'
          : recoveryErrorKey(e);
    clearSecrets();
    releaseRotationHold();
    stage.value = 'password';
    password.value = '';
    error.value = message;
    if (isAppError(e) && e.code === 'TOO_MANY_ATTEMPTS' && typeof e.retryAfterSec === 'number') {
      startCooldown(e.retryAfterSec);
    }
    busy.value = false;
    await nextTick();
    pwInput.value?.focus();
  }
}

onMounted(async () => {
  previousFocus = (document.activeElement as HTMLElement | null) ?? null;
  document.addEventListener('keydown', onDocKeydown, true);
  await nextTick();
  pwInput.value?.focus();
});

onBeforeUnmount(() => {
  unmounted = true;
  document.removeEventListener('keydown', onDocKeydown, true);
  const rid = rotationId;
  rotationId = '';
  if (rid) {
    try {
      void bridge.cancel_recovery_rotation(rid).catch(() => {});
    } catch {
      // Best-effort cancel; never block unmount.
    }
  }
  if (cooldownTimer) clearInterval(cooldownTimer);
  clearSecrets();
  releaseRotationHold();
  restoreFocus();
});
</script>

<template>
  <div class="modal-mask" @click.self="cancel">
    <div
      v-if="stage === 'password'"
      ref="modalEl"
      class="modal settings-modal recovery-password-modal"
      role="dialog"
      aria-modal="true"
      :aria-label="t(passwordTitle)"
    >
      <h2>{{ t(passwordTitle) }}</h2>
      <div class="modal-body">
        <p>{{ t(passwordDesc) }}</p>
        <label class="field">
          <span>{{ t('主密码') }}</span>
          <input
            id="m-recpw"
            ref="pwInput"
            v-model="password"
            type="password"
            maxlength="64"
            autocomplete="current-password"
            :placeholder="t('输入主密码')"
            aria-describedby="m-recerr"
            :disabled="busy || coolingSec > 0"
            @keydown="onPasswordKeydown"
          />
        </label>
        <div id="m-recerr" class="auth-error" role="alert">{{ errorText }}</div>
      </div>
      <div class="m-actions">
        <button id="btn-recovery-cancel" type="button" class="btn" :disabled="busy" @click="cancel">
          {{ t('取消') }}
        </button>
        <button
          id="m-recsubmit"
          type="button"
          class="btn btn-primary"
          :disabled="busy || coolingSec > 0"
          @click="submitPassword"
        >
          {{ t('验证并生成') }}
        </button>
      </div>
    </div>

    <div
      v-else
      ref="modalEl"
      class="modal settings-modal recovery-key-modal"
      role="dialog"
      aria-modal="true"
      :aria-label="t(keyTitle)"
    >
      <h2>{{ t(keyTitle) }}</h2>
      <div class="modal-body">
        <p>{{ t(keyDesc) }}</p>
        <div
          id="m-reckey"
          class="reckey m-reckey"
          role="textbox"
          aria-readonly="true"
          :aria-label="t('恢复密钥')"
        >{{ displayKey }}</div>
        <div class="reckey-row">
          <button
            id="m-reccopy"
            ref="copyBtn"
            type="button"
            class="btn reckey-copy"
            :disabled="busy"
            @click="copyKey"
          >
            {{ t('复制恢复密钥') }}
          </button>
        </div>
        <p class="reckey-warn">
          {{ t('与主密码同权：拿到这本账册文件和恢复密钥即可解密。') }}
        </p>
        <label class="check reckey-check">
          <input
            id="m-recack"
            v-model="ack"
            data-testid="recovery-ack"
            type="checkbox"
            :disabled="busy"
            @change="ackError = ''"
          />
          <span>{{ t('我已离线保存恢复密钥') }}</span>
        </label>
        <div v-if="ackError" class="auth-error" role="alert">{{ ackError }}</div>
      </div>
      <div class="m-actions">
        <button
          id="btn-recovery-cancel"
          type="button"
          class="btn"
          :disabled="busy"
          @click="cancel"
        >
          {{ t('取消') }}
        </button>
        <button
          id="m-recok"
          data-testid="btn-recovery-commit"
          type="button"
          class="btn btn-primary"
          :disabled="!ack || busy"
          :aria-busy="busy"
          @click="complete"
        >
          {{ t(confirmLabel) }}
        </button>
      </div>
    </div>
  </div>
</template>
