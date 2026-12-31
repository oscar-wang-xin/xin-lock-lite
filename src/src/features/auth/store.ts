/**
 * /auth/lock state machine (first-run setup → recovery-show → app; unlock;
 * two-step recovery with new-key show; corrupt / tmp-residual backup restore;
 * manual + idle auto-lock). All backend calls go through `bridge` .
 *
 * Sensitive values (passwords, recovery keys, pending docs) live only in this module's
 * memory and are cleared when leaving their screen / locking.
 */
import { reactive } from 'vue';
import {
  bridge,
  isAppError,
  isTauriRuntime,
  type BackupInfo,
  type BackupRestoreCredential,
  type Bridge,
  type FirstRunConfirmResult,
  type LockGuardState,
  type RotationResult,
  type UnlockResult,
  type VaultDoc,
  type VaultStatus,
} from '../../bridge.ts';
import { appConfigStore } from '../settings/store.ts';
import { normalizeConfig } from '../settings/defaults.ts';
import { queryOverrides, applyConfigToDom } from '../settings/apply.ts';
import { applyConfigPatch, flushConfigSave, markConfigLoaded } from '../settings/persist.ts';
import { setLang, t, tDynamic } from '../../i18n/index.ts';
import * as session from '../../editor/session.ts';
import { makeId, normalizeVaultDoc } from '../../editor/doc.ts';
import { showToast, hideToast } from '../ui/toast.ts';
import { AutoLockTimer } from './autoLock.ts';
import {
  classifyLockGuardError,
  cooldownMessage,
  emptyLockGuard,
  LOCK_GUARD_LOCKED_MSG,
  LOCK_GUARD_WRONG_MSG,
  normalizeLockGuard,
  viewFromLockGuardState,
} from './lockGuard.ts';
import { advanceAuthClock, resetAuthClock } from './clock.ts';
import { copyPlainText } from './clipboard.ts';
import { formatRecoveryKey, normalizeRecoveryKey, validateRecoveryKey } from '../recovery/recovery.ts';
import type { AutoLockMin, Lang } from '../settings/types.ts';
import {
  beginSaveSession,
  endSaveSession,
  cancelPendingSavesForRestore,
  pauseAutoSave,
  resumeAutoSave,
  saveNow,
  saveState,
  resetSaveControllerForTests,
} from '../save/controller.ts';
import { isCloseInFlight, openSaveGuard, resetSaveGuardForTests, saveGuardState } from '../save/guard.ts';
import { notifyKdfFallback } from './kdf.ts';

export type AuthScreen =
  | 'loading'
  | 'first-run'
  | 'recovery-show'
  | 'unlock'
  | 'recovery-step1'
  | 'recovery-step2'
  | 'recovery-show-new'
  | 'corrupt'
  | 'app';

export type LockReason = 'manual' | 'auto' | null;
export type RecoveryContext = 'setup' | 'recover' | null;

export interface CorruptInfo {
  corrupt: boolean;
  tmpResidual: boolean;
  backups: number;
  hasRecovery: boolean | null;
  path: string;
}

export interface AuthActionError {
  ok: false;
  error: string;
  shake?: boolean;
  /** TOO_MANY_ATTEMPTS 时后端返回的冷却秒数（供恢复面板显示倒计时）。 */
  retryAfterSec?: number;
}

export type AuthActionResult = { ok: true } | AuthActionError;

export interface AuthState {
  screen: AuthScreen;
  booted: boolean;
  bootError: string;
  busy: boolean;
  busyKey: string;
  status: VaultStatus | null;
  hasRecovery: boolean | null;
  /** Formatted recovery key shown once on recovery-show / recovery-show-new; never persisted. */
  recoveryKey: string | null;
  recoveryContext: RecoveryContext;
  lockReason: LockReason;
  lockAutoMinutes: number;
  corrupt: CorruptInfo | null;
  corruptSource: 'boot' | 'lock' | null;
  backups: BackupInfo[];
  backupsLoading: boolean;
  backupsError: string;
  restoreSelected: string | null;
 /** 首次启动「选择数据存放目录」模态（`firstRun` 来自后端 `get_data_dir()`）。 */
  firstRun: boolean;
  firstRunDefaultPath: string;
  /** 模态是否已完成 / 关闭（确认成功）。 */
  firstRunDirDone: boolean;
  /** 提交中标记（独立于 `busy`，不干扰首设屏）。 */
  firstRunBusy: boolean;
 /** 锁屏防爆破状态（`get_lock_state`；错误码同步更新）。 */
  lockGuard: LockGuardState;
 /** 本地冷却截止时间（`Date.now()` 基准；0 = 无冷却）。 */
  lockDeadlineMs: number;
}

export const authState = reactive<AuthState>({
  screen: 'loading',
  booted: false,
  bootError: '',
  busy: false,
  busyKey: '',
  status: null,
  hasRecovery: null,
  recoveryKey: null,
  recoveryContext: null,
  lockReason: null,
  lockAutoMinutes: 0,
  corrupt: null,
  corruptSource: null,
  backups: [],
  backupsLoading: false,
  backupsError: '',
  restoreSelected: null,
  firstRun: false,
  firstRunDefaultPath: '',
  firstRunDirDone: false,
  firstRunBusy: false,
  lockGuard: emptyLockGuard(),
  lockDeadlineMs: 0,
});

/** In-memory pending state (never persisted, cleared on lock / cancel / screen leave). */
let pendingDoc: VaultDoc | null = null;
let pendingRecoveryKey: string | null = null;
let locking = false;
let activityAttached = false;

const autoLock = new AutoLockTimer({
  onIdle: () => {
    void lockNow('auto');
  },
});

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart', 'mousemove'] as const;

function onActivity(): void {
  autoLock.touch();
}

function attachActivity(): void {
  if (activityAttached || typeof document === 'undefined') return;
  activityAttached = true;
  for (const ev of ACTIVITY_EVENTS) {
    document.addEventListener(ev, onActivity, { capture: true, passive: true });
  }
  if (typeof window !== 'undefined') window.addEventListener('focus', onActivity);
}

function detachActivity(): void {
  if (!activityAttached || typeof document === 'undefined') return;
  activityAttached = false;
  for (const ev of ACTIVITY_EVENTS) {
    document.removeEventListener(ev, onActivity, { capture: true });
  }
  if (typeof window !== 'undefined') window.removeEventListener('focus', onActivity);
}

/* ---------- error mapping ---------- */

export function bridgeErrorKey(e: unknown): string {
  const code = isAppError(e) ? e.code : '';
  switch (code) {
    case 'WRONG_PASSWORD':
      return LOCK_GUARD_WRONG_MSG;
    case 'PASSWORD_LOCKED':
      return LOCK_GUARD_LOCKED_MSG;
    case 'TOO_MANY_ATTEMPTS':
      return isAppError(e) && typeof e.retryAfterSec === 'number' && e.retryAfterSec > 0
        ? cooldownMessage(e.retryAfterSec)
        : LOCK_GUARD_WRONG_MSG;
    case 'RECOVERY_KEY_EMPTY':
      return '请输入恢复密钥';
    case 'RECOVERY_KEY_INVALID':
      return '恢复密钥无效，请检查抄写';
    case 'RECOVERY_KEY_INCORRECT':
      return '恢复密钥不正确';
    case 'RECOVERY_KEY_MISSING':
      return '未设置恢复密钥';
    case 'CORRUPT_PAYLOAD':
      return '账册数据已损坏或被篡改，请从备份恢复';
    case 'CORRUPT_FILE':
      return '账册文件已损坏或格式不受支持';
    case 'NOT_FOUND':
      return '未找到文件';
    case 'LOCKED':
      return '账册尚未解锁';
    case 'ALREADY_LOCKED':
      return '已有实例正在使用该数据目录';
    case 'VAULT_EXISTS':
      return '账册已存在，不能重复创建';
    case 'INVALID_INPUT':
      return '参数无效：主密码不能为空';
    case 'IO':
      return '文件读写失败';
    case 'ROTATION_NOT_FOUND':
      return '恢复密钥轮换已失效，请重试';
    case 'ROTATION_INVALID':
      return '恢复密钥轮换已过期或账册已变化，请重试';
    case 'WINDOW_ERROR':
      return '窗口操作失败';
    case 'CORRUPT_CONFIG':
      return '配置文件已损坏，已恢复默认设置';
    default:
      if (e instanceof Error && e.message) return e.message;
      return '未知错误';
  }
}

/** 本地清空锁屏 guard 视图（成功解锁 / 恢复重置 / 恢复备份 / 进入应用 / 测试重置）。 */
let lockGuardQuerySeq = 0;
export function resetLockGuardLocal(): void {
  lockGuardQuerySeq += 1;
  authState.lockGuard = emptyLockGuard();
  authState.lockDeadlineMs = 0;
}

/** 重新查询后端 / mock guard 状态（进入锁屏、启动 / 锁屏、从恢复屏返回、错误后同步）。 */
export async function refreshLockGuard(): Promise<void> {
  const seq = ++lockGuardQuerySeq;
  try {
    const st = await bridge.get_lock_state();
    if (seq !== lockGuardQuerySeq) return;
    const norm = normalizeLockGuard(st);
    const view = viewFromLockGuardState(norm, Date.now());
    authState.lockGuard = norm;
    authState.lockDeadlineMs = view.deadlineMs;
  } catch {
    /* 查询失败不阻断解锁；保留上次状态 */
  }
}



/** known data-dir error messages (exact Rust AppError messages → dictionary keys). */
export const DATA_DIR_ERROR_KEYS: readonly string[] = [
  '数据目录路径无效',
  '请输入完整的目录路径',
  '目标不是目录',
  '不能选择默认目录内部的目录',
  '不能选择当前数据目录内部的目录',
  '所选目录路径无效',
  '目标目录中的账册文件已损坏或格式不受支持，无法使用',
  '目标目录中的账册文件已损坏或格式不受支持，无法接管',
  '不能选择包含当前数据目录的上级目录',
  '默认数据目录中的账册文件已损坏或格式不受支持，无法恢复',
  '目标目录已存在账册文件，不能覆盖',
  '目标目录已有配置文件，不能覆盖',
  '目标目录已存在同名备份文件，不能覆盖',
  '源数据目录中没有可迁移的账册文件',
];

export function dataDirErrorKnownKey(e: unknown): string {
  const msg =
    e && typeof e === 'object' && 'message' in e
      ? String((e as { message?: unknown }).message ?? '')
      : e instanceof Error
        ? e.message
        : String(e ?? '');
  for (const key of DATA_DIR_ERROR_KEYS) {
    if (msg.includes(key)) return key;
  }
  return '';
}

export function dataDirErrorKey(e: unknown, fallback: string): string {
  return dataDirErrorKnownKey(e) || fallback;
}

export function restoreErrorKey(e: unknown): string {
  const code = isAppError(e) ? e.code : '';
  if (code === 'NOT_FOUND') return '未找到备份文件';
  if (code === 'CORRUPT_FILE' || code === 'CORRUPT_PAYLOAD') return '备份文件已损坏，无法恢复';
  return bridgeErrorKey(e);
}

/** 恢复失败结果（映射错误文案 + 保留冷却秒数供倒计时）。 */
export function restoreErrorResult(e: unknown, withShake = true): AuthActionError {
  const error = restoreErrorKey(e);
  const retryAfterSec =
    isAppError(e) &&
    e.code === 'TOO_MANY_ATTEMPTS' &&
    typeof e.retryAfterSec === 'number' &&
    e.retryAfterSec > 0
      ? e.retryAfterSec
      : undefined;
  if (withShake) {
    return retryAfterSec
      ? { ok: false, error, shake: true, retryAfterSec }
      : { ok: false, error, shake: true };
  }
  return retryAfterSec ? { ok: false, error, retryAfterSec } : { ok: false, error };
}

/* ---------- config ---------- */

async function loadConfigFromBridge(): Promise<boolean> {
  const res = await bridge.get_config();
  const overrides = typeof window !== 'undefined' && window.location ? queryOverrides(window.location.search) : {};
  const merged = Object.keys(overrides).length ? normalizeConfig({ ...res.config, ...overrides }) : res.config;
  appConfigStore.replaceConfig(merged);
  setLang(appConfigStore.config.lang);
  applyConfigToDom(appConfigStore.config);
  markConfigLoaded();
  return res.recovered;
}

export async function toggleLanguage(): Promise<void> {
  const next: Lang = appConfigStore.config.lang === 'en' ? 'zh' : 'en';
  applyConfigPatch({ lang: next });
  // Auth-screen language toggle persists immediately (same debounced writer, flushed on await).
  await flushConfigSave();
}

/* ---------- helpers ---------- */

export function pickLatestUsableBackup(backups: readonly BackupInfo[]): BackupInfo | null {
  return backups.find((b) => !b.corrupt) ?? null;
}

export function validateNewPassword(
  pw1: string,
  pw2: string,
  opts: { requireAck?: boolean; ack?: boolean; emptyKey?: string } = {},
): string | null {
  if (!pw1) return opts.emptyKey ?? '请输入主密码';
  if (pw1 !== pw2) return '两次输入的主密码不一致';
  if (opts.requireAck && !opts.ack) return '请先勾选确认：已明白主密码与恢复密钥的保管责任';
  return null;
}

function ensureUsableDoc(raw: unknown): VaultDoc {
  const doc = normalizeVaultDoc(raw);
  if (!doc.tabs.length) {
    const tabId = makeId('tab');
    const now = doc.updatedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    doc.tabs.push({
      id: tabId,
      name: appConfigStore.config.lang === 'en' ? 'Password Book' : '密码本',
      order: 0,
      lines: [{ id: makeId('l'), kind: 'text', text: '', createdAt: now }],
    });
    doc.activeTabId = tabId;
  }
  return doc;
}

function markVaultReady(hasRecovery: boolean): void {
  const base: VaultStatus = authState.status ?? {
    exists: true,
    tmpResidual: false,
    corrupt: false,
    backups: 0,
    hasRecovery,
    path: '',
  };
  authState.status = {
    ...base,
    exists: true,
    tmpResidual: false,
    corrupt: false,
    hasRecovery,
  };
  authState.hasRecovery = hasRecovery;
}

/**
 * mark the recovery-key rotation as committed. Only call after
 * `commit_recovery_rotation` succeeds — prepare must not flip `hasRecovery`.
 */
export function markRecoveryCommitted(): void {
  authState.hasRecovery = true;
  if (authState.status) {
    authState.status = { ...authState.status, hasRecovery: true };
  }
}

async function enterApp(rawDoc: unknown, toastKey?: string): Promise<void> {
 // 成功进入应用 → 本地 guard 视图清零（后端 / mock 已在解锁成功时清除）。
  resetLockGuardLocal();
  const doc = ensureUsableDoc(rawDoc);
  pendingDoc = null;
  pendingRecoveryKey = null;
  authState.recoveryKey = null;
  authState.recoveryContext = null;
  authState.bootError = '';
  authState.corrupt = null;
  authState.corruptSource = null;
  authState.backups = [];
  authState.backupsError = '';
  authState.restoreSelected = null;
  session.setDoc(doc, { clean: true, emit: true });
  beginSaveSession();
  authState.screen = 'app';
  authState.lockReason = null;
  authState.lockAutoMinutes = 0;
  try {
    const recovered = await loadConfigFromBridge();
    if (recovered) showToast(t('配置文件已损坏，已恢复默认设置'));
  } catch {
    /* keep current config */
  }
  autoLock.start(appConfigStore.config.autoLock);
  attachActivity();
  if (toastKey) showToast(t(toastKey));
}

/** Wipe plaintext + stop timers when leaving the app screen (lock / corrupt / restore). */
function leaveAppMemory(): void {
  autoLock.stop();
  detachActivity();
  endSaveSession();
  session.wipeSensitive();
  pendingDoc = null;
  pendingRecoveryKey = null;
  authState.recoveryKey = null;
  authState.recoveryContext = null;
  hideToast();
}

/* ---------- boot ---------- */

export async function boot(): Promise<void> {
  if (authState.booted) return;
  authState.screen = 'loading';
  authState.busy = true;
  authState.busyKey = '正在检查账册…';
  authState.bootError = '';
  authState.recoveryKey = null;
  authState.lockReason = null;
  authState.firstRun = false;
  authState.firstRunDefaultPath = '';
  authState.firstRunDirDone = false;
  authState.firstRunBusy = false;
  hideToast();
 // Drop any pre-auth editor content (e.g. the demo doc) from frontend memory.
  session.wipeSensitive();
  try {
    let configRecovered = false;
    try {
      configRecovered = await loadConfigFromBridge();
    } catch {
      configRecovered = false;
    }
    if (configRecovered) showToast(t('配置文件已损坏，已恢复默认设置'));

 // 首次启动判定（失败不阻断 boot → 视为非首次）。
    try {
      const dirInfo = await bridge.get_data_dir();
      authState.firstRun = dirInfo.firstRun === true;
      authState.firstRunDefaultPath = dirInfo.defaultPath ?? '';
    } catch {
      authState.firstRun = false;
      authState.firstRunDefaultPath = '';
    }
    authState.firstRunDirDone = false;

    let status: VaultStatus;
    try {
      status = await bridge.vault_status();
    } catch {
      authState.bootError = '无法读取账册状态';
      authState.screen = 'loading';
      return;
    }
    authState.status = status;
    authState.hasRecovery = status.hasRecovery;
    authState.booted = true;
    if (status.corrupt === true || status.tmpResidual === true) {
      await enterCorrupt('boot', status);
      return;
    }
    if (!status.exists) {
      authState.screen = 'first-run';
      return;
    }
 // 进入锁屏前读取持久化 guard（停用 / 冷却 / fails）。
    await refreshLockGuard();
    authState.screen = 'unlock';
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

export async function retryBoot(): Promise<void> {
  authState.booted = false;
  await boot();
}

/**
 * 确认首次选择数据存放目录（default / custom / adopted）。
 * 防重入（busy 中不发第二次调用）；成功 → `firstRunDirDone=true`、`firstRun=false`；
 * adopted → 重新 `vault_status()` 并切到解锁屏；失败 → 状态不变、错误抛回调用方显示。
 */
export async function confirmFirstRunDir(path: string | null): Promise<FirstRunConfirmResult> {
  if (authState.firstRunBusy) {
    throw new Error('first-run data dir confirmation already in progress');
  }
  authState.firstRunBusy = true;
  try {
    const res = await bridge.confirm_first_run_data_dir(path);
    authState.firstRunDirDone = true;
    authState.firstRun = false;
    if (res.mode === 'adopted') {
      try {
        const status = await bridge.vault_status();
        authState.status = status;
        authState.hasRecovery = status.hasRecovery;
        authState.screen = status.exists ? 'unlock' : 'first-run';
      } catch {
        authState.screen = 'unlock';
      }
    }
    return res;
  } finally {
    authState.firstRunBusy = false;
  }
}

/* ---------- first-run setup ---------- */

export async function submitFirstRun(
  password: string,
  confirm: string,
  ack: boolean,
): Promise<AuthActionResult> {
  const err = validateNewPassword(password, confirm, { requireAck: true, ack });
  if (err) return { ok: false, error: err, shake: true };
  if (authState.busy) return { ok: false, error: '' };
  authState.busy = true;
  authState.busyKey = '封存中…';
  try {
    const res = await bridge.create_vault(password, true);
    notifyKdfFallback(res.kdf);
    pendingDoc = res.doc;
    authState.status = {
      exists: true,
      tmpResidual: false,
      corrupt: false,
      backups: authState.status?.backups ?? 0,
      hasRecovery: true,
      path: authState.status?.path ?? '',
    };
    authState.hasRecovery = true;
    authState.recoveryKey = res.recoveryKey;
    authState.recoveryContext = 'setup';
    authState.screen = 'recovery-show';
    return { ok: true };
  } catch (e) {
    return { ok: false, error: bridgeErrorKey(e), shake: true };
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

/**
 * First-run alternative: create the vault without a recovery key (confirm modal in UI).
 * Still validates password fields + acknowledgement from the setup form.
 */
export async function submitFirstRunWithoutRecovery(
  password: string,
  confirm: string,
  ack: boolean,
): Promise<AuthActionResult> {
  const err = validateNewPassword(password, confirm, { requireAck: true, ack });
  if (err) return { ok: false, error: err, shake: true };
  if (authState.busy) return { ok: false, error: '' };
  authState.busy = true;
  authState.busyKey = '封存中…';
  try {
    const res = await bridge.create_vault(password, false);
    pendingDoc = res.doc;
    authState.recoveryKey = null;
    authState.recoveryContext = null;
    markVaultReady(false);
    authState.busy = false;
    authState.busyKey = '';
    await enterApp(res.doc, '已封存 · 未设置恢复密钥，可在配置里生成');
    notifyKdfFallback(res.kdf);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: bridgeErrorKey(e), shake: true };
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

export async function confirmRecoveryShown(ack: boolean): Promise<AuthActionResult> {
  if (!ack) return { ok: false, error: '请先勾选确认：已明白主密码与恢复密钥的保管责任' };
  if (authState.screen !== 'recovery-show') return { ok: false, error: '' };
  await enterApp(pendingDoc, '已封存 · 开始使用');
  return { ok: true };
}

/* ---------- unlock ---------- */

export async function unlockWithPassword(password: string): Promise<AuthActionResult> {
  if (authState.busy) return { ok: false, error: '' };
 // 停用 / 冷却期间禁止提交（UI 输入与按钮同时禁用；此处兜底，不调用后端）。
  if (authState.lockGuard.locked) {
    return { ok: false, error: LOCK_GUARD_LOCKED_MSG, shake: true };
  }
  const coolingLeft = authState.lockDeadlineMs > Date.now() ? Math.ceil((authState.lockDeadlineMs - Date.now()) / 1000) : 0;
  if (coolingLeft > 0) {
    return { ok: false, error: cooldownMessage(coolingLeft), shake: true };
  }
 // 空密码提交：不计数、不调用后端。
  if (!password) return { ok: false, error: '请输入主密码', shake: true };
  authState.busy = true;
  authState.busyKey = '解密中…';
  try {
    const res: UnlockResult = await bridge.unlock_password(password);
    resetLockGuardLocal();
    markVaultReady(res.hasRecovery);
    await enterApp(res.doc);
    return { ok: true };
  } catch (e) {
    const kind = classifyLockGuardError(e);
    if (kind.kind === 'locked') {
      authState.lockGuard = {
        ...authState.lockGuard,
        fails: Math.max(authState.lockGuard.fails, 10),
        locked: true,
        retryAfterSec: 0,
      };
      authState.lockDeadlineMs = 0;
      return { ok: false, error: LOCK_GUARD_LOCKED_MSG, shake: true };
    }
    if (kind.kind === 'cooldown') {
      authState.lockGuard = {
        ...authState.lockGuard,
        locked: false,
        retryAfterSec: kind.retryAfterSec,
      };
      authState.lockDeadlineMs = Date.now() + kind.retryAfterSec * 1000;
      return { ok: false, error: cooldownMessage(kind.retryAfterSec), shake: true };
    }
    if (kind.kind === 'wrong') {
      // 1–4 次：同步 fails（不冷却）；文案保持「主密码不正确，请重试」。
      await refreshLockGuard();
      return { ok: false, error: bridgeErrorKey(e), shake: true };
    }
    return { ok: false, error: bridgeErrorKey(e), shake: true };
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

/* ---------- recovery flow (two steps) ---------- */

export type RequestRecoveryResult = 'entered' | 'unset';

export function requestRecovery(): RequestRecoveryResult {
  if (authState.screen !== 'unlock') return 'entered';
  if (authState.hasRecovery === false) return 'unset';
  pendingRecoveryKey = null;
  pendingDoc = null;
  authState.recoveryKey = null;
  authState.recoveryContext = null;
  authState.screen = 'recovery-step1';
  return 'entered';
}

export async function submitRecoveryKey(raw: string): Promise<AuthActionResult> {
  if (authState.busy) return { ok: false, error: '' };
  if (authState.hasRecovery === false) return { ok: false, error: '未设置恢复密钥', shake: true };
  const v = validateRecoveryKey(raw);
  if (v.reason === 'empty') return { ok: false, error: '请输入恢复密钥', shake: true };
  if (!v.ok) return { ok: false, error: '恢复密钥无效，请检查抄写', shake: true };
  authState.busy = true;
  authState.busyKey = '正在验证…';
  try {
    const res = await bridge.unlock_recovery(v.norm);
    pendingRecoveryKey = v.norm;
    pendingDoc = res.doc;
    authState.hasRecovery = res.hasRecovery;
    authState.screen = 'recovery-step2';
    return { ok: true };
  } catch (e) {
    return { ok: false, error: bridgeErrorKey(e), shake: true };
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

export async function submitNewPassword(pw1: string, pw2: string): Promise<AuthActionResult> {
  if (authState.busy) return { ok: false, error: '' };
  const err = validateNewPassword(pw1, pw2, { emptyKey: '请输入新主密码' });
  if (err) return { ok: false, error: err, shake: true };
  if (!pendingRecoveryKey) {
    authState.screen = 'unlock';
    return { ok: false, error: '请输入恢复密钥', shake: true };
  }
  authState.busy = true;
  authState.busyKey = '重设中…';
  try {
    const res: RotationResult = await bridge.reset_with_recovery(pendingRecoveryKey, pw1);
    resetLockGuardLocal();
    notifyKdfFallback(res.kdf);
    pendingRecoveryKey = null;
    pendingDoc = res.doc;
    authState.recoveryKey = res.newRecoveryKey;
    authState.recoveryContext = 'recover';
    markVaultReady(true);
    authState.screen = 'recovery-show-new';
    return { ok: true };
  } catch (e) {
    return { ok: false, error: bridgeErrorKey(e), shake: true };
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

export async function confirmNewRecoveryShown(ack: boolean): Promise<AuthActionResult> {
  if (!ack) return { ok: false, error: '请先勾选确认：已明白主密码与恢复密钥的保管责任' };
  if (authState.screen !== 'recovery-show-new') return { ok: false, error: '' };
  await enterApp(pendingDoc, '已用恢复密钥解锁');
  return { ok: true };
}

export async function skipNewRecoveryShown(): Promise<void> {
  if (authState.screen !== 'recovery-show-new') return;
  await enterApp(pendingDoc, '已用恢复密钥解锁');
}

export function backToUnlock(): void {
  pendingRecoveryKey = null;
  pendingDoc = null;
  authState.recoveryKey = null;
  authState.recoveryContext = null;
  authState.busy = false;
  authState.busyKey = '';
  authState.lockReason = null;
  authState.screen = 'unlock';
 // 从恢复屏返回 / 打开锁屏 → 重新查询 guard 状态。
  void refreshLockGuard();
}

export async function copyRecoveryKey(): Promise<boolean> {
  if (!authState.recoveryKey) return false;
  const ok = await copyPlainText(formatRecoveryKey(normalizeRecoveryKey(authState.recoveryKey)));
  showToast(ok ? t('恢复密钥已复制') : t('复制失败，请手动抄写恢复密钥'));
  return ok;
}

/* ---------- lock (manual / auto) ---------- */

async function finalizeLock(reason: 'manual' | 'auto'): Promise<void> {
  try {
    await bridge.lock_vault();
  } catch {
    /* still clear frontend memory */
  }
  leaveAppMemory();
  authState.lockReason = reason;
  authState.lockAutoMinutes = reason === 'auto' ? (appConfigStore.config.autoLock as number) : 0;
  authState.busy = false;
  authState.busyKey = '';
 // 锁屏后重新查询 guard（显示持久化的停用 / 冷却态）。
  await refreshLockGuard();
  authState.screen = 'unlock';
}

export async function lockNow(reason: 'manual' | 'auto' = 'manual'): Promise<void> {
  // never start a lock while a close pre-flight or any save-failure guard is active.
  if (authState.screen !== 'app' || locking || authState.busy || isCloseInFlight() || saveGuardState.open) return;
  locking = true;
  autoLock.stop();
  detachActivity();
  pauseAutoSave();
 // freeze edits while the forced pre-lock save is in flight; otherwise a
  // keystroke during the await was neither saved nor scheduled by the paused autosave.
  session.setEditorReadOnly(true);
  try {
 // flush any debounced config edits before leaving the unlocked screen.
    await flushConfigSave();
  } catch {
    /* config flush failure must not block locking */
  }
  if (!session.isDirty() && saveState.status !== 'failed') {
    try {
      await finalizeLock(reason);
    } finally {
      locking = false;
    }
    return;
  }
  const res = await saveNow({ force: true });
  if (res.ok) {
    try {
      await finalizeLock(reason);
    } finally {
      locking = false;
    }
    return;
  }
 // never lock silently when saving fails; keep memory and wait for an explicit
  // Retry / Cancel / Discard choice. `locking` stays true while the dialog is open.
  openSaveGuard({
    intent: 'lock',
    errorKey: res.errorKey || saveState.lastError || '保存失败，请重试',
    dirtyCount: saveState.unsavedCount || 1,
    retry: () => saveNow({ force: true }),
    proceed: async () => {
      try {
        await finalizeLock(reason);
      } finally {
        locking = false;
      }
    },
    cancel: () => {
      locking = false;
      session.setEditorReadOnly(false);
      if (authState.screen === 'app') {
        autoLock.start(appConfigStore.config.autoLock);
        attachActivity();
        resumeAutoSave();
      }
    },
  });
}

/** App-level watcher for `config.autoLock` changes while unlocked. */
export function updateAutoLockMinutes(minutes: number): void {
  autoLock.setMinutes(minutes);
}

/** Auto-lock note text for the unlock screen ('' for manual lock). */
export function lockNoteText(): string {
  if (authState.lockReason !== 'auto' || !authState.lockAutoMinutes) return '';
  return tDynamic(`已闲置 ${authState.lockAutoMinutes} 分钟，自动锁定`);
}

/* ---------- corrupt / tmp-residual / backup restore ---------- */

async function loadBackups(): Promise<void> {
  authState.backupsLoading = true;
  authState.backupsError = '';
  try {
    const list = await bridge.list_backups();
    authState.backups = Array.isArray(list) ? list : [];
    const latest = pickLatestUsableBackup(authState.backups);
    authState.restoreSelected = latest ? latest.name : null;
  } catch {
    authState.backups = [];
    authState.restoreSelected = null;
    authState.backupsError = '无法读取备份列表';
  } finally {
    authState.backupsLoading = false;
  }
}

async function enterCorrupt(source: 'boot' | 'lock', statusOverride?: VaultStatus): Promise<void> {
  let st = statusOverride ?? authState.status;
  if (source === 'boot' && !st) {
    try {
      st = await bridge.vault_status();
      authState.status = st;
      authState.hasRecovery = st.hasRecovery;
    } catch {
      st = null;
    }
  }
  authState.corruptSource = source;
  authState.corrupt = {
    corrupt: st?.corrupt === true,
    tmpResidual: st?.tmpResidual === true,
    backups: st?.backups ?? 0,
    hasRecovery: st?.hasRecovery ?? authState.hasRecovery,
    path: st?.path ?? '',
  };
  authState.screen = 'corrupt';
  authState.lockReason = null;
  authState.busy = false;
  authState.busyKey = '';
  await loadBackups();
}

export async function openRestoreFromLock(): Promise<void> {
  if (authState.screen !== 'unlock') return;
  await enterCorrupt('lock');
}

export async function refreshBackups(): Promise<void> {
  await loadBackups();
}

export function selectBackup(name: string): void {
  const b = authState.backups.find((x) => x.name === name);
  if (!b || b.corrupt) return;
  authState.restoreSelected = name;
}

export async function restoreBackup(
  backupName: string,
  kind: BackupRestoreCredential['kind'],
  value: string,
): Promise<AuthActionResult> {
  if (authState.busy) return { ok: false, error: '' };
  if (!backupName) return { ok: false, error: '请选择一个可用的备份' };
  if (kind === 'password' && !value) return { ok: false, error: '请输入主密码', shake: true };
  if (kind === 'recovery' && !normalizeRecoveryKey(value)) return { ok: false, error: '请输入恢复密钥', shake: true };
  authState.busy = true;
  authState.busyKey = '恢复中…';
  try {
    const res = await bridge.restore_backup(backupName, { kind, value });
// 恢复成功不安装会话，回锁屏需重新解锁；guard 已由后端 / mock 清除，本地视图清零。
    resetLockGuardLocal();
 // after restore, return to the unlock screen and require unlock again.
    leaveAppMemory();
    authState.hasRecovery = res.hasRecovery;
    authState.status = {
      exists: true,
      tmpResidual: false,
      corrupt: false,
      backups: authState.status?.backups ?? authState.backups.length,
      hasRecovery: res.hasRecovery,
      path: authState.status?.path ?? '',
    };
    authState.corrupt = null;
    authState.corruptSource = null;
    authState.backups = [];
    authState.backupsError = '';
    authState.restoreSelected = null;
    authState.lockReason = null;
    authState.busy = false;
    authState.busyKey = '';
    authState.screen = 'unlock';
    showToast(t('已从备份恢复，请重新解锁'));
    return { ok: true };
  } catch (e) {
    void refreshLockGuard();
    return restoreErrorResult(e);
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

/**
 * drawer backup restore: runs while the app is unlocked, switches the vault to the
 * backup's credentials/document, then clears the current session and returns to unlock.
 * The backup already replaced the main file on disk (old main left in backups).
 */
export async function restoreBackupFromApp(
  backupName: string,
  credential: BackupRestoreCredential,
): Promise<AuthActionResult> {
  if (authState.screen !== 'app') return { ok: false, error: '请选择一个可用的备份' };
  if (authState.busy) return { ok: false, error: '' };
  authState.busy = true;
  authState.busyKey = '恢复中…';
  // stop autosave + cancel the debounce timer + invalidate in-flight saves
  // before restore_backup replaces the vault (backend  serializes under session lock).
  pauseAutoSave();
  cancelPendingSavesForRestore();
  try {
    const res = await bridge.restore_backup(backupName, credential);
    resetLockGuardLocal();
    try {
      await bridge.lock_vault();
    } catch {
      /* still clear frontend memory */
    }
    leaveAppMemory();
    authState.hasRecovery = res.hasRecovery;
    authState.status = {
      exists: true,
      tmpResidual: false,
      corrupt: false,
      backups: authState.status?.backups ?? authState.backups.length,
      hasRecovery: res.hasRecovery,
      path: authState.status?.path ?? '',
    };
    authState.corrupt = null;
    authState.corruptSource = null;
    authState.backups = [];
    authState.backupsError = '';
    authState.restoreSelected = null;
    authState.lockReason = null;
    authState.lockAutoMinutes = 0;
    authState.busy = false;
    authState.busyKey = '';
    authState.screen = 'unlock';
    showToast(t('已从备份恢复，请重新解锁'));
    return { ok: true };
  } catch (e) {
    if (authState.screen === 'app') resumeAutoSave();
    void refreshLockGuard();
    return restoreErrorResult(e, false);
  } finally {
    authState.busy = false;
    authState.busyKey = '';
  }
}

export function backFromCorrupt(): void {
  if (authState.corruptSource !== 'lock') return;
  authState.corrupt = null;
  authState.corruptSource = null;
  authState.backups = [];
  authState.backupsError = '';
  authState.restoreSelected = null;
  authState.screen = 'unlock';
}

/* ---------- test helpers + window.__xinlock_lite hooks ---------- */

export function resetAuthForTests(): void {
  autoLock.stop();
  detachActivity();
  resetSaveControllerForTests();
  resetSaveGuardForTests();
  resetAuthClock();
  pendingDoc = null;
  pendingRecoveryKey = null;
  locking = false;
  authState.screen = 'loading';
  authState.booted = false;
  authState.bootError = '';
  authState.busy = false;
  authState.busyKey = '';
  authState.status = null;
  authState.hasRecovery = null;
  authState.recoveryKey = null;
  authState.recoveryContext = null;
  authState.lockReason = null;
  authState.lockAutoMinutes = 0;
  authState.corrupt = null;
  authState.corruptSource = null;
  authState.backups = [];
  authState.backupsLoading = false;
  authState.backupsError = '';
  authState.restoreSelected = null;
  authState.firstRun = false;
  authState.firstRunDefaultPath = '';
  authState.firstRunDirDone = false;
  authState.firstRunBusy = false;
  resetLockGuardLocal();
}

export function getAutoLockTimer(): AutoLockTimer {
  return autoLock;
}

export function getPendingDocForTests(): VaultDoc | null {
  return pendingDoc;
}

function installAuthHooks(): void {
  if (typeof window === 'undefined') return;
 // test hooks must not exist in the shipped Tauri app.
  if (isTauriRuntime()) return;
  const w = window as unknown as { __xinlock_lite?: Record<string, unknown> };
  const base = w.__xinlock_lite ?? {};
  const auth = {
    state: () => ({
      screen: authState.screen,
      busy: authState.busy,
      firstRun: authState.firstRun,
      firstRunDirDone: authState.firstRunDirDone,
      hasRecovery: authState.hasRecovery,
      recoveryContext: authState.recoveryContext,
      lockReason: authState.lockReason,
      backups: authState.backups.length,
      corrupt: authState.corrupt,
    }),
    boot: () => boot(),
    advanceClock: (ms: number) => advanceAuthClock(ms),
    resetClock: () => resetAuthClock(),
    checkAutoLock: () => autoLock.check(),
    getAutoLockMinutes: () => autoLock.getMinutes(),
    touchActivity: () => autoLock.touch(),
    lockNow: (reason: 'manual' | 'auto' = 'manual') => lockNow(reason),
    getBackups: () => authState.backups.map((b) => ({ ...b })),
    restoreSelected: () => authState.restoreSelected,
  };
  w.__xinlock_lite = { ...base, auth };
}

installAuthHooks();

export { autoLock };
