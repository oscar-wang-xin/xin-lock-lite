// Typed Tauri command bridge + in-memory MockBridge (for `pnpm dev` / tests without Tauri).
//
// Backend and window commands exposed by the Tauri bridge
//   vault_status, create_vault, unlock_password, unlock_recovery, reset_with_recovery,
//   regenerate_recovery_key, generate_recovery_key, change_password, save_vault,
//   lock_vault, list_backups, restore_backup, get_config, set_config, get_data_dir,
//   open_data_dir, pick_folder, change_data_dir, reset_data_dir,
// get_lock_state (), confirm_first_run_data_dir (), window_minimize, window_toggle_maximize,
//   window_close, window_start_dragging, window_is_maximized.
// JS args are camelCase; JSON returns are camelCase; errors are `{ code, message }`
// with UPPER_SNAKE codes from the backend API. The mock mirrors backend semantics
// (including recovery-key normalization/CRC, backup credential checks and error
// codes) but keeps everything in memory — never localStorage / cookies / files.
import type { AppConfig } from './features/settings/types.ts';
import { cloneConfig, normalizeConfig } from './features/settings/defaults.ts';
import {
  formatRecoveryKey,
  generateRecoveryKeyNorm,
  normalizeRecoveryKey,
  validateRecoveryKey,
} from './features/recovery/recovery.ts';
import type { VaultDoc } from './editor/doc.ts';

export type { VaultDoc, VaultTab, VaultLine, VaultStyleSpan } from './editor/doc.ts';

export interface AppError {
  code: string;
  message: string;
 /** `TOO_MANY_ATTEMPTS` 携带的冷却剩余秒数。 */
  retryAfterSec?: number;
  /** 预留：失败计数（当前后端仅在 `get_lock_state` 返回 `fails`）。 */
  fails?: number;
}

export type ErrorCode =
  | 'WRONG_PASSWORD'
  | 'PASSWORD_LOCKED'
  | 'TOO_MANY_ATTEMPTS'
  | 'RECOVERY_KEY_EMPTY'
  | 'RECOVERY_KEY_INVALID'
  | 'RECOVERY_KEY_INCORRECT'
  | 'RECOVERY_KEY_MISSING'
  | 'CORRUPT_PAYLOAD'
  | 'CORRUPT_FILE'
  | 'CORRUPT_CONFIG'
  | 'NOT_FOUND'
  | 'LOCKED'
  | 'ALREADY_LOCKED'
  | 'VAULT_EXISTS'
  | 'INVALID_INPUT'
  | 'ROTATION_NOT_FOUND'
  | 'ROTATION_INVALID'
  | 'IO'
  | 'WINDOW_ERROR'
  | 'UNKNOWN';

export const DEFAULT_ERROR_MESSAGE: Record<ErrorCode, string> = {
  WRONG_PASSWORD: '主密码不正确，请重试',
  PASSWORD_LOCKED: '已连续输错 10 次，主密码解锁已停用。请用恢复密钥重置主密码。',
  TOO_MANY_ATTEMPTS: '主密码不正确，请重试',
  RECOVERY_KEY_EMPTY: '请输入恢复密钥',
  RECOVERY_KEY_INVALID: '恢复密钥无效，请检查抄写',
  RECOVERY_KEY_INCORRECT: '恢复密钥不正确',
  RECOVERY_KEY_MISSING: '未设置恢复密钥',
  CORRUPT_PAYLOAD: '账册数据已损坏或被篡改，请从备份恢复',
  CORRUPT_FILE: '账册文件已损坏或格式不受支持',
  CORRUPT_CONFIG: '配置文件已损坏，已恢复默认设置',
  NOT_FOUND: '未找到文件',
  LOCKED: '账册尚未解锁',
  ALREADY_LOCKED: '已有实例正在使用该数据目录',
  VAULT_EXISTS: '账册已存在，不能重复创建',
  INVALID_INPUT: '参数无效：主密码不能为空',
  ROTATION_NOT_FOUND: '恢复密钥轮换已失效，请重试',
  ROTATION_INVALID: '恢复密钥轮换已过期或账册已变化，请重试',
  IO: '文件读写失败',
  WINDOW_ERROR: '窗口操作失败',
  UNKNOWN: '未知错误',
};

export class BridgeError extends Error implements AppError {
  code: string;
  retryAfterSec?: number;
  constructor(code: string, message?: string, extra?: { retryAfterSec?: number }) {
    super(message && message.trim() ? message : (DEFAULT_ERROR_MESSAGE[code as ErrorCode] ?? code));
    this.name = 'BridgeError';
    this.code = code;
    if (typeof extra?.retryAfterSec === 'number') this.retryAfterSec = extra.retryAfterSec;
  }
}

export function isAppError(e: unknown): e is AppError {
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof (e as AppError).code === 'string' &&
    typeof (e as AppError).message === 'string'
  );
}

function toBridgeError(e: unknown): BridgeError {
  if (e instanceof BridgeError) return e;
  if (isAppError(e)) {
    const extra =
      typeof (e as AppError).retryAfterSec === 'number'
        ? { retryAfterSec: (e as AppError).retryAfterSec }
        : undefined;
    return new BridgeError(e.code, e.message, extra);
  }
  return new BridgeError('UNKNOWN', e instanceof Error ? e.message : String(e));
}

/* ---------- / data contracts ---------- */

export interface VaultStatus {
  exists: boolean;
  tmpResidual: boolean;
  corrupt: boolean | null;
  backups: number;
  hasRecovery: boolean | null;
  path: string;
}

/** `get_lock_state` 返回（与 Rust `LockGuardState` camelCase 一致）。 */
export interface LockGuardState {
  fails: number;
  locked: boolean;
  retryAfterSec: number;
  hasRecovery: boolean;
  cooldownSec: number;
  cooldownUntilMs: number;
}

export interface KdfInfo {
  alg: string;
  mKib: number;
  t: number;
  p: number;
  inRange: boolean | null;
}

export interface CreateResult {
  doc: VaultDoc;
  recoveryKey: string | null;
  kdf: KdfInfo;
}

export interface UnlockResult {
  doc: VaultDoc;
  hasRecovery: boolean;
  generation: number;
  vaultId: string;
}

export interface RecoveryStepResult {
  doc: VaultDoc;
  hasRecovery: boolean;
  generation: number;
}

export interface RotationResult {
  doc: VaultDoc;
  newRecoveryKey: string;
  generation: number;
  kdf: KdfInfo;
}

/** two-phase rotation (prepare): the new key is not active until commit. */
export interface RecoveryPrepareResult {
  rotationId: string;
  newRecoveryKey: string;
  hasRecovery: boolean;
  kdf: KdfInfo;
}

/** two-phase rotation (commit). */
export interface CommitRotationResult {
  generation: number;
  hasRecovery: boolean;
}

export interface SaveResult {
  updatedAt: string;
  generation: number;
}

export interface BackupInfo {
  name: string;
  timestamp: string;
  size: number;
  generation: number | null;
  hasRecovery: boolean | null;
  corrupt: boolean;
}

export interface BackupRestoreCredential {
  kind: 'password' | 'recovery';
  value: string;
}

export interface ConfigLoadResult {
  config: AppConfig;
  recovered: boolean;
}

export interface DataDirInfo {
  path: string;
  isCustom: boolean;
  defaultPath: string;
  customUnavailable: boolean;
  customPath: string | null;
 /** 全新环境首次启动（前端据此弹出「选择数据存放目录」模态）。 */
  firstRun: boolean;
}

export interface DirSwitchResult {
  mode: 'same' | 'adopted' | 'migrated';
}

/** 首次选择数据存放目录的结果。 */
export interface FirstRunConfirmResult {
  mode: 'default' | 'custom' | 'adopted';
}

export interface Bridge {
  vault_status(): Promise<VaultStatus>;
  create_vault(password: string, withRecovery: boolean): Promise<CreateResult>;
  get_lock_state(): Promise<LockGuardState>;
  unlock_password(password: string): Promise<UnlockResult>;
  unlock_recovery(recoveryKey: string): Promise<RecoveryStepResult>;
  reset_with_recovery(recoveryKey: string, newPassword: string): Promise<RotationResult>;
  regenerate_recovery_key(password: string): Promise<RecoveryPrepareResult>;
  generate_recovery_key(password: string): Promise<RecoveryPrepareResult>;
  commit_recovery_rotation(rotationId: string): Promise<CommitRotationResult>;
  cancel_recovery_rotation(rotationId: string): Promise<void>;
  change_password(oldPassword: string, newPassword: string): Promise<RotationResult>;
  save_vault(doc: VaultDoc): Promise<SaveResult>;
  lock_vault(): Promise<void>;
  list_backups(): Promise<BackupInfo[]>;
  restore_backup(backupName: string, credential: BackupRestoreCredential): Promise<UnlockResult>;
  get_config(): Promise<ConfigLoadResult>;
  set_config(config: AppConfig): Promise<ConfigLoadResult>;
  get_data_dir(): Promise<DataDirInfo>;
  open_data_dir(): Promise<void>;
 /** 系统文件夹选择框；取消返回 null。 */
  pick_folder(): Promise<string | null>;
 /** 更改数据目录（后端复制 / 校验 / 写指针；非 same 时后端重启）。 */
  change_data_dir(path: string): Promise<DirSwitchResult>;
 /** 恢复默认数据目录（后端复制 / 删指针；非 same 时后端重启）。 */
  reset_data_dir(): Promise<DirSwitchResult>;
 /** 首次选择数据存放目录确认（默认 / 自定义 / 采用已有账册；原地切换不重启）。 */
  confirm_first_run_data_dir(path: string | null): Promise<FirstRunConfirmResult>;
  window_minimize(): Promise<void>;
  window_toggle_maximize(): Promise<boolean>;
  window_close(): Promise<void>;
  window_start_dragging(): Promise<void>;
  window_is_maximized(): Promise<boolean>;
 /** 设置 / 取消窗口置顶；返回生效后的状态（不持久化）。 */
  window_set_always_on_top(enabled: boolean): Promise<boolean>;
 /** 告知后端前端「保存保护关闭」监听已就绪；启动早期未就绪时原生关闭直接放行。 */
  window_close_guard_ready(): Promise<void>;
 /** 订阅后端转发的原生关闭请求（Alt+F4 / 任务栏 / 系统菜单）；返回取消订阅函数。 */
  onCloseRequested(cb: () => void): Promise<() => void>;
}

/* ---------- runtime detection + real Tauri invoke ---------- */

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import('@tauri-apps/api/core');
  return core.invoke<T>(cmd, args);
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args);
  } catch (e) {
    throw toBridgeError(e);
  }
}

export function makeRealBridge(): Bridge {
  return {
    vault_status: () => call('vault_status'),
    create_vault: (password, withRecovery) => call('create_vault', { password, withRecovery }),
    get_lock_state: () => call('get_lock_state'),
  unlock_password: (password) => call('unlock_password', { password }),
    unlock_recovery: (recoveryKey) => call('unlock_recovery', { recoveryKey }),
    reset_with_recovery: (recoveryKey, newPassword) => call('reset_with_recovery', { recoveryKey, newPassword }),
    regenerate_recovery_key: (password) => call('regenerate_recovery_key', { password }),
    generate_recovery_key: (password) => call('generate_recovery_key', { password }),
    commit_recovery_rotation: (rotationId) => call('commit_recovery_rotation', { rotationId }),
    cancel_recovery_rotation: (rotationId) => call('cancel_recovery_rotation', { rotationId }),
    change_password: (oldPassword, newPassword) => call('change_password', { oldPassword, newPassword }),
    save_vault: (doc) => call('save_vault', { doc }),
    lock_vault: () => call('lock_vault'),
    list_backups: () => call('list_backups'),
    restore_backup: (backupName, credential) => call('restore_backup', { backupName, credential }),
    get_config: () => call('get_config'),
    set_config: (config) => call('set_config', { config }),
    get_data_dir: () => call('get_data_dir'),
    open_data_dir: () => call('open_data_dir'),
    pick_folder: () => call('pick_folder'),
    change_data_dir: (path) => call('change_data_dir', { path }),
    reset_data_dir: () => call('reset_data_dir'),
  confirm_first_run_data_dir: (path) => call('confirm_first_run_data_dir', { path: path ?? null }),
    window_minimize: () => call('window_minimize'),
    window_toggle_maximize: () => call('window_toggle_maximize'),
    window_close: () => call('window_close'),
    window_start_dragging: () => call('window_start_dragging'),
    window_is_maximized: () => call('window_is_maximized'),
    window_set_always_on_top: (enabled) => call('window_set_always_on_top', { enabled }),
    window_close_guard_ready: () => call('window_close_guard_ready'),
    async onCloseRequested(cb: () => void): Promise<() => void> {
      const { listen } = await import('@tauri-apps/api/event');
      return listen('xin://close-requested', () => cb());
    },
  };
}

/* ---------- in-memory mock (semantics aligned with /) ---------- */

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function nowSec(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function utcBackupStamp(date = new Date()): { name: string; timestamp: string } {
  const timestamp = date.toISOString();
  const compact = timestamp.slice(0, 23).replace(/[-:T.]/g, '');
  return { name: `vault-${compact}.xinlock`, timestamp };
}

function randomHex32(): string {
  const bytes = new Uint8Array(16);
  const c = typeof globalThis !== 'undefined' ? (globalThis.crypto as Crypto | undefined) : undefined;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function emptyDoc(updatedAt = nowSec()): VaultDoc {
  return {
    schema: 1,
    tabs: [],
    activeTabId: null,
    updatedAt,
    customQuick: [],
  };
}

function mockKdf(inRange = true): KdfInfo {
  return { alg: 'argon2id', mKib: 131072, t: 3, p: 1, inRange };
}

export interface MockBackupRecord extends BackupInfo {
  /** Credentials / doc needed by restore_backup (this backup's own header). */
  doc?: VaultDoc;
  password?: string;
  recoveryKey?: string | null;
  vaultId?: string;
}

export interface MockBackupSeed {
  name?: string;
  timestamp: string;
  size?: number;
  generation?: number | null;
  hasRecovery?: boolean | null;
  corrupt?: boolean;
  doc?: VaultDoc;
  password?: string;
  recoveryKey?: string | null;
  vaultId?: string;
}

export interface MockSeed {
  exists?: boolean;
  doc?: VaultDoc;
  password?: string;
  recoveryKey?: string | null;
  generation?: number;
  vaultId?: string;
  config?: Partial<AppConfig>;
  configRecovered?: boolean;
  corrupt?: boolean | null;
  tmpResidual?: boolean;
  backups?: MockBackupSeed[];
  dataDir?: string;
 /** 默认数据目录（mock 未给时回退 dataDir / 'mock://xin-lock-lite'）。 */
  defaultDataDir?: string;
  isCustom?: boolean;
  customUnavailable?: boolean;
  customPath?: string | null;
  pickFolderResult?: string | null;
  failPickFolder?: boolean;
  failChangeDataDir?: boolean;
  failResetDataDir?: boolean;
  existingVaultDirs?: string[];
 /** 首次启动（默认 false，避免影响既有 fresh 用例）。 */
  firstRun?: boolean;
  failConfirmFirstRunDataDir?: boolean;
  windowMaximized?: boolean;
 /** inject `save_vault` failure (`IO`) for error-path tests. */
  failSave?: boolean;
 /** make KDF-returning commands report `inRange: false`. */
  kdfInRange?: boolean;
 /** e2e: artificial save latency (ms) to observe the 保存中 state. */
  saveDelayMs?: number;
 /** pre-seed mock lock guard (persisted to localStorage; tests / e2e). */
  lockGuard?: Partial<MockLockGuard>;
 /** optional controllable mock clock for lock-guard rules (epoch ms; null = Date.now()). */
  lockClockMs?: number | null;
}

export interface MockState {
  exists: boolean;
  unlocked: boolean;
  doc: VaultDoc | null;
  password: string;
  recoveryKey: string | null;
  generation: number;
  vaultId: string;
  backups: MockBackupRecord[];
  config: AppConfig;
  configRecovered: boolean;
  corrupt: boolean | null;
  tmpResidual: boolean;
  dataDir: string;
  defaultDataDir: string;
  isCustom: boolean;
  customUnavailable: boolean;
  customPath: string | null;
  windowMaximized: boolean;
 /** number of `open_data_dir` calls (mock-side assertion hook). */
  openDataDirCalls: number;
 /** data dir switching hooks + counters. */
  pickFolderCalls: number;
  pickFolderResult: string | null;
  failPickFolder: boolean;
  changeDataDirCalls: string[];
  failChangeDataDir: boolean;
  resetDataDirCalls: number;
  failResetDataDir: boolean;
  existingVaultDirs: string[];
 /** first-run data dir hooks + counters. */
  firstRun: boolean;
  confirmFirstRunCalls: (string | null)[];
  failConfirmFirstRunDataDir: boolean;
 /** inject save_vault failure + counters for save/close assertions. */
  failSave: boolean;
  kdfInRange: boolean;
  saveDelayMs: number;
 /** unlock_password KDF checks (0 while cooldown / locked / empty). */
  kdfCalls: number;
 /** controllable mock clock (epoch ms); null = Date.now(). */
  lockClockMs: number | null;
  saveAttempts: number;
  saveCalls: number;
  windowCloseCalls: number;
 /** guard-ready 调用计数（mock-side assertion hook）。 */
  closeGuardReadyCalls: number;
 /** window_start_dragging 调用计数（标题栏最大化时不应再启动原生拖拽）。 */
  windowStartDraggingCalls: number;
 /** window_set_always_on_top 调用记录与当前置顶状态（mock-side）。 */
  alwaysOnTopCalls: boolean[];
  alwaysOnTop: boolean;
 /** mock two-phase recovery-key rotation state + call counters. */
  rotationPending: boolean;
  rotationCommitCalls: number;
  rotationCancelCalls: number;
}

interface MockRotationPending {
  rotationId: string;
  newKeyNorm: string;
  createdAt: number;
  baseGeneration: number;
  baseVaultId: string;
  baseDocJson: string;
  expired: boolean;
  tampered: boolean;
}

interface MockRotationTestHooks {
  expire: () => boolean;
  tamper: () => boolean;
  drop: () => void;
}

const MOCK_ROTATION_TTL_MS = 10 * 60 * 1000;
const mockRotationHooks = new WeakMap<MockState, MockRotationTestHooks>();

interface MockCloseTestHooks {
  emit: () => void;
  listenerCount: () => number;
}
const mockCloseHooks = new WeakMap<MockState, MockCloseTestHooks>();

/* ---------- mock lock guard（同后端规则；localStorage 持久化使刷新保持） ---------- */
const MOCK_LOCK_GUARD_KEY = 'xinlocklite_mock_lockguard_v1';
const MOCK_FAIL_FREE = 4;
const MOCK_FAIL_LOCKOUT = 10;
const MOCK_COOLDOWN_SECS = [15, 30, 60, 120, 300] as const;

export interface MockLockGuard {
  vaultId: string;
  fails: number;
  cooldownUntilMs: number;
  cooldownSec: number;
  lastFailAtMs: number;
}

let mockLockGuardFallback: MockLockGuard | null = null;

function sanitizeMockGuard(raw: unknown): MockLockGuard | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.vaultId !== 'string' || typeof r.fails !== 'number' || !Number.isFinite(r.fails) || r.fails < 0) {
    return null;
  }
  const n = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  return {
    vaultId: r.vaultId,
    fails: Math.floor(r.fails),
    cooldownUntilMs: n(r.cooldownUntilMs),
    cooldownSec: n(r.cooldownSec),
    lastFailAtMs: n(r.lastFailAtMs),
  };
}

/** 读取持久化 guard（localStorage；不可用时退回模块内存）。损坏 / 不存在 → null。 */
export function readStoredMockLockGuard(): MockLockGuard | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(MOCK_LOCK_GUARD_KEY);
      if (!raw) return null;
      return sanitizeMockGuard(JSON.parse(raw));
    }
  } catch {
    return null;
  }
  return sanitizeMockGuard(mockLockGuardFallback);
}

export function writeStoredMockLockGuard(guard: MockLockGuard): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(MOCK_LOCK_GUARD_KEY, JSON.stringify(guard));
      mockLockGuardFallback = null;
      return;
    }
  } catch {
    /* fall through to memory */
  }
  mockLockGuardFallback = guard;
}

export function clearStoredMockLockGuard(): void {
  mockLockGuardFallback = null;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(MOCK_LOCK_GUARD_KEY);
  } catch {
    /* ignore */
  }
}

export function freshMockLockGuard(vaultId: string): MockLockGuard {
  return { vaultId, fails: 0, cooldownUntilMs: 0, cooldownSec: 0, lastFailAtMs: 0 };
}

function mockCooldownSecForFails(fails: number): number {
  if (fails <= MOCK_FAIL_FREE) return 0;
  const idx = Math.min(fails - (MOCK_FAIL_FREE + 1), MOCK_COOLDOWN_SECS.length - 1);
  return MOCK_COOLDOWN_SECS[Math.max(0, idx)];
}

function mockRetryAfterSec(guard: MockLockGuard, nowMs: number): number {
  const rem = guard.cooldownUntilMs - nowMs;
  return rem > 0 ? Math.ceil(rem / 1000) : 0;
}

function mockNextGuardFailure(prev: MockLockGuard, vaultId: string, nowMs: number): MockLockGuard {
  const fails = prev.fails + 1;
  const sec = mockCooldownSecForFails(fails);
  const next: MockLockGuard = { vaultId, fails, cooldownSec: 0, cooldownUntilMs: 0, lastFailAtMs: nowMs };
  if (sec > 0) {
    next.cooldownSec = sec;
    // 时钟回拨只延长、不解除（与后端 next_failure 一致）。
    next.cooldownUntilMs = Math.max(nowMs + sec * 1000, prev.cooldownUntilMs);
  }
  return next;
}

function normalizeSeedKey(v: string | null | undefined): string | null {
  if (v == null) return null;
  const n = normalizeRecoveryKey(v);
  return n || null;
}

function publicBackup(r: MockBackupRecord): BackupInfo {
  return {
    name: r.name,
    timestamp: r.timestamp,
    size: r.size,
    generation: r.generation,
    hasRecovery: r.hasRecovery,
    corrupt: r.corrupt,
  };
}

export function createMockBridge(seed: MockSeed = {}): Bridge & { readonly state: MockState } {
  const inferredExists =
    seed.exists ??
    (seed.doc !== undefined ||
      seed.password !== undefined ||
      seed.corrupt === true ||
      seed.tmpResidual === true ||
      (seed.backups?.length ?? 0) > 0);
  const doc = seed.doc ? clone(seed.doc) : inferredExists ? emptyDoc() : null;
  const backups: MockBackupRecord[] = (seed.backups ?? []).map((b, idx) => {
    const stamp = utcBackupStamp(new Date(b.timestamp));
    return {
      name: b.name ?? stamp.name,
      timestamp: b.timestamp,
      size: b.size ?? (b.doc ? JSON.stringify(b.doc).length : 0),
      generation: b.generation === undefined ? (b.corrupt ? null : (b.doc?.schema ? (seed.generation ?? idx + 1) : null)) : b.generation,
      hasRecovery: b.hasRecovery === undefined ? (b.corrupt ? null : b.recoveryKey != null ? true : false) : b.hasRecovery,
      corrupt: !!b.corrupt,
      doc: b.doc ? clone(b.doc) : undefined,
      password: b.password,
      recoveryKey: normalizeSeedKey(b.recoveryKey),
      vaultId: b.vaultId,
    };
  });

  const state: MockState = {
    exists: inferredExists,
    unlocked: false,
    doc,
    password: seed.password ?? '',
    recoveryKey: normalizeSeedKey(seed.recoveryKey),
    generation: seed.generation ?? (inferredExists ? 1 : 0),
    vaultId: seed.vaultId ?? '0123456789abcdef0123456789abcdef',
    backups,
    config: normalizeConfig(seed.config ? { ...seed.config } : {}),
    configRecovered: seed.configRecovered ?? false,
    corrupt: seed.corrupt ?? (inferredExists ? false : null),
    tmpResidual: seed.tmpResidual ?? false,
    dataDir: seed.dataDir ?? 'mock://xin-lock-lite',
    defaultDataDir: seed.defaultDataDir ?? seed.dataDir ?? 'mock://xin-lock-lite',
    isCustom: seed.isCustom ?? false,
    customUnavailable: seed.customUnavailable ?? false,
    customPath: seed.customPath ?? null,
    windowMaximized: seed.windowMaximized ?? false,
    openDataDirCalls: 0,
    pickFolderCalls: 0,
    pickFolderResult: seed.pickFolderResult ?? null,
    failPickFolder: seed.failPickFolder ?? false,
    changeDataDirCalls: [],
    failChangeDataDir: seed.failChangeDataDir ?? false,
    resetDataDirCalls: 0,
    failResetDataDir: seed.failResetDataDir ?? false,
    existingVaultDirs: seed.existingVaultDirs ? [...seed.existingVaultDirs] : [],
    firstRun: seed.firstRun ?? false,
    confirmFirstRunCalls: [],
    failConfirmFirstRunDataDir: seed.failConfirmFirstRunDataDir ?? false,
    failSave: seed.failSave ?? false,
    kdfInRange: seed.kdfInRange ?? true,
    saveDelayMs: seed.saveDelayMs ?? 0,
    kdfCalls: 0,
    lockClockMs: seed.lockClockMs ?? null,
    saveAttempts: 0,
    saveCalls: 0,
    windowCloseCalls: 0,
    closeGuardReadyCalls: 0,
    windowStartDraggingCalls: 0,
    alwaysOnTopCalls: [],
    alwaysOnTop: false,
    rotationPending: false,
    rotationCommitCalls: 0,
    rotationCancelCalls: 0,
  };

 // 可选预置 guard（测试 / e2e），持久化到 mock localStorage。
  if (seed.lockGuard) {
    const sl = seed.lockGuard;
    const pos = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    writeStoredMockLockGuard({
      vaultId: state.vaultId,
      fails: pos(sl.fails),
      cooldownUntilMs: pos(sl.cooldownUntilMs),
      cooldownSec: pos(sl.cooldownSec),
      lastFailAtMs: pos(sl.lastFailAtMs),
    });
  }

  function mockNowMs(): number {
    return state.lockClockMs ?? Date.now();
  }

  function loadMockGuard(): MockLockGuard {
    const g = readStoredMockLockGuard();
    return g && g.vaultId === state.vaultId ? g : freshMockLockGuard(state.vaultId);
  }

  function mockGuardLocked(guard: MockLockGuard): boolean {
    return guard.fails >= MOCK_FAIL_LOCKOUT && !!state.recoveryKey;
  }

  let pendingRotation: MockRotationPending | null = null;

  function clearPendingRotation(): void {
    pendingRotation = null;
    state.rotationPending = false;
  }

  function mockRotationHooksForThisBridge(): MockRotationTestHooks {
    return {
      expire: () => {
        if (!pendingRotation) return false;
        pendingRotation.expired = true;
        return true;
      },
      tamper: () => {
        if (!pendingRotation) return false;
        pendingRotation.tampered = true;
        return true;
      },
      drop: () => clearPendingRotation(),
    };
  }

  mockRotationHooks.set(state, mockRotationHooksForThisBridge());

 // 原生关闭请求监听集合（`emitCloseRequested` 触发全部回调）。
  const closeRequestedListeners = new Set<() => void>();
  mockCloseHooks.set(state, {
    emit: () => {
      for (const cb of Array.from(closeRequestedListeners)) cb();
    },
    listenerCount: () => closeRequestedListeners.size,
  });

  function dataPath(): string {
    return `${state.dataDir.replace(/\/+$/, '')}/vault.xinlock`;
  }

  function needExists(): void {
    if (!state.exists) throw new BridgeError('NOT_FOUND');
    if (state.corrupt === true) throw new BridgeError('CORRUPT_FILE');
  }

  function addBackupRecord(make: () => { record: MockBackupRecord | null }): void {
    const built = make().record;
    if (!built) return;
    let name = built.name;
    if (state.backups.some((b) => b.name === name)) {
      const base = name.replace(/\.xinlock$/i, '');
      let n = 1;
      while (state.backups.some((b) => b.name === `${base}-${n}.xinlock`)) n += 1;
      name = `${base}-${n}.xinlock`;
    }
    state.backups.unshift({ ...built, name });
    if (state.backups.length > 2) state.backups.length = 2;
  }

  function snapshotCurrent(corrupt: boolean): MockBackupRecord {
    const stamp = utcBackupStamp();
    return {
      name: stamp.name,
      timestamp: stamp.timestamp,
      size: state.doc ? JSON.stringify(state.doc).length : 0,
      generation: corrupt ? null : state.generation,
      hasRecovery: corrupt ? null : !!state.recoveryKey,
      corrupt,
      doc: corrupt ? undefined : state.doc ? clone(state.doc) : undefined,
      password: corrupt ? undefined : state.password,
      recoveryKey: corrupt ? undefined : state.recoveryKey,
      vaultId: corrupt ? undefined : state.vaultId,
    };
  }

  function backupCurrentAsUsable(): void {
    if (!state.exists) return;
    const corrupt = state.corrupt === true;
    addBackupRecord(() => ({ record: snapshotCurrent(corrupt) }));
  }

  function rotationResult(newPassword: string): RotationResult {
    clearPendingRotation();
 // reset_with_recovery / change_password 成功后清除 guard。
    clearStoredMockLockGuard();
    backupCurrentAsUsable();
    const newKeyNorm = generateRecoveryKeyNorm();
    state.password = newPassword;
    state.recoveryKey = newKeyNorm;
    state.generation += 1;
    state.unlocked = true;
    state.exists = true;
    state.corrupt = false;
    state.tmpResidual = false;
    const now = nowSec();
    if (!state.doc) state.doc = emptyDoc(now);
    state.doc.updatedAt = now;
    return {
      doc: clone(state.doc),
      newRecoveryKey: formatRecoveryKey(newKeyNorm),
      generation: state.generation,
      kdf: mockKdf(state.kdfInRange),
    };
  }

 /** prepare: validate password, create pending only; no disk/session mutation. */
  function prepareRotation(password: string): RecoveryPrepareResult {
    if (!state.unlocked) throw new BridgeError('LOCKED');
    clearPendingRotation();
    needExists();
    checkPassword(password, state.password);
    const newKeyNorm = generateRecoveryKeyNorm();
    const rotationId = randomHex32();
    pendingRotation = {
      rotationId,
      newKeyNorm,
      createdAt: Date.now(),
      baseGeneration: state.generation,
      baseVaultId: state.vaultId,
      baseDocJson: JSON.stringify(state.doc ?? null),
      expired: false,
      tampered: false,
    };
    state.rotationPending = true;
    return {
      rotationId,
      newRecoveryKey: formatRecoveryKey(newKeyNorm),
      hasRecovery: true,
      kdf: mockKdf(state.kdfInRange),
    };
  }

  function checkRecoveryKey(key: string, expected: string | null): string {
    if (!expected) throw new BridgeError('RECOVERY_KEY_MISSING');
    const v = validateRecoveryKey(key);
    if (v.reason === 'empty' || (!v.norm && !String(key ?? '').trim())) throw new BridgeError('RECOVERY_KEY_EMPTY');
    if (!v.ok) throw new BridgeError('RECOVERY_KEY_INVALID');
    if (v.norm !== expected) throw new BridgeError('RECOVERY_KEY_INCORRECT');
    return v.norm;
  }

  function checkPassword(value: string, expected: string): void {
    if (String(value ?? '') !== expected) throw new BridgeError('WRONG_PASSWORD');
  }

  const mock: Bridge = {
    async vault_status(): Promise<VaultStatus> {
      const exists = state.exists;
      const corrupt = !exists ? null : state.corrupt === true;
      const corruptResolved = !exists ? null : corrupt;
      return {
        exists,
        tmpResidual: !!state.tmpResidual,
        corrupt: corruptResolved,
        backups: state.backups.length,
        hasRecovery: !exists || corrupt ? null : !!state.recoveryKey,
        path: dataPath(),
      };
    },

    async create_vault(password: string, withRecovery: boolean): Promise<CreateResult> {
      if (state.exists) throw new BridgeError('VAULT_EXISTS');
      if (!password) throw new BridgeError('INVALID_INPUT');
      clearPendingRotation();
      const now = nowSec();
      state.exists = true;
      state.unlocked = true;
      state.corrupt = false;
      state.tmpResidual = false;
      state.password = password;
      state.generation = 1;
      state.vaultId = randomHex32();
      state.doc = emptyDoc(now);
      let recoveryKey: string | null = null;
      if (withRecovery) {
        const norm = generateRecoveryKeyNorm();
        state.recoveryKey = norm;
        recoveryKey = formatRecoveryKey(norm);
      } else {
        state.recoveryKey = null;
      }
 // create_vault 成功清除 guard。
      clearStoredMockLockGuard();
      return { doc: clone(state.doc), recoveryKey, kdf: mockKdf(state.kdfInRange) };
    },

    async get_lock_state(): Promise<LockGuardState> {
      if (!state.exists) {
        return { fails: 0, locked: false, retryAfterSec: 0, hasRecovery: false, cooldownSec: 0, cooldownUntilMs: 0 };
      }
      const nowMs = mockNowMs();
      const g = loadMockGuard();
      const hasRecovery = !!state.recoveryKey;
      const locked = mockGuardLocked(g);
      return {
        fails: g.fails,
        locked,
        retryAfterSec: locked ? 0 : mockRetryAfterSec(g, nowMs),
        hasRecovery,
        cooldownSec: g.cooldownSec,
        cooldownUntilMs: g.cooldownUntilMs,
      };
    },

    async unlock_password(password: string): Promise<UnlockResult> {
      needExists();
      const nowMs = mockNowMs();
      const prev = loadMockGuard();
      if (mockGuardLocked(prev)) throw new BridgeError('PASSWORD_LOCKED');
      const cooling = mockRetryAfterSec(prev, nowMs);
      if (cooling > 0) {
        throw new BridgeError('TOO_MANY_ATTEMPTS', `主密码不正确，请 ${cooling} 秒后重试`, { retryAfterSec: cooling });
      }
      // 空密码：不计数、不跑 KDF（与后端一致）。
      if (!password) throw new BridgeError('WRONG_PASSWORD');
      state.kdfCalls += 1;
      if (String(password) !== state.password) {
        const next = mockNextGuardFailure(prev, state.vaultId, nowMs);
        writeStoredMockLockGuard(next);
        if (mockGuardLocked(next)) throw new BridgeError('PASSWORD_LOCKED');
        const retry = mockRetryAfterSec(next, nowMs);
        if (retry > 0) {
          throw new BridgeError('TOO_MANY_ATTEMPTS', `主密码不正确，请 ${retry} 秒后重试`, { retryAfterSec: retry });
        }
        throw new BridgeError('WRONG_PASSWORD');
      }
      clearStoredMockLockGuard();
      state.unlocked = true;
      if (!state.doc) state.doc = emptyDoc();
      return {
        doc: clone(state.doc),
        hasRecovery: !!state.recoveryKey,
        generation: state.generation,
        vaultId: state.vaultId,
      };
    },

    async unlock_recovery(recoveryKey: string): Promise<RecoveryStepResult> {
      needExists();
      // Priority per contract: missing slot wins over empty/bad input; does NOT create a session.
      checkRecoveryKey(recoveryKey, state.recoveryKey);
      if (!state.doc) state.doc = emptyDoc();
      return { doc: clone(state.doc), hasRecovery: !!state.recoveryKey, generation: state.generation };
    },

    async reset_with_recovery(recoveryKey: string, newPassword: string): Promise<RotationResult> {
      if (!newPassword) throw new BridgeError('INVALID_INPUT');
      needExists();
      const norm = checkRecoveryKey(recoveryKey, state.recoveryKey);
      if (norm !== state.recoveryKey) throw new BridgeError('RECOVERY_KEY_INCORRECT');
      return rotationResult(newPassword);
    },

    async regenerate_recovery_key(password: string): Promise<RecoveryPrepareResult> {
      return prepareRotation(password);
    },

    async generate_recovery_key(password: string): Promise<RecoveryPrepareResult> {
      return prepareRotation(password);
    },

    async commit_recovery_rotation(rotationId: string): Promise<CommitRotationResult> {
      state.rotationCommitCalls += 1;
      const pending = pendingRotation;
      const failNotFound = (): never => {
        clearPendingRotation();
        throw new BridgeError('ROTATION_NOT_FOUND', '恢复密钥轮换已失效，请重试');
      };
      if (!state.unlocked) return failNotFound();
      if (!pending || typeof rotationId !== 'string' || pending.rotationId !== rotationId) {
        return failNotFound();
      }
      const expired = pending.expired || Date.now() - pending.createdAt > MOCK_ROTATION_TTL_MS;
      const docChanged = JSON.stringify(state.doc ?? null) !== pending.baseDocJson;
      const generationChanged = state.generation !== pending.baseGeneration;
      const vaultChanged = state.vaultId !== pending.baseVaultId;
      if (expired || pending.tampered || docChanged || generationChanged || vaultChanged) {
        clearPendingRotation();
        throw new BridgeError('ROTATION_INVALID', '恢复密钥轮换已过期或账册已变化，请重试');
      }
      backupCurrentAsUsable();
      const now = nowSec();
      state.recoveryKey = pending.newKeyNorm;
      state.generation += 1;
      state.unlocked = true;
      state.exists = true;
      state.corrupt = false;
      state.tmpResidual = false;
      if (!state.doc) state.doc = emptyDoc(now);
      state.doc.updatedAt = now;
      clearPendingRotation();
      return { generation: state.generation, hasRecovery: true };
    },

    async cancel_recovery_rotation(_rotationId: string): Promise<void> {
      state.rotationCancelCalls += 1;
      clearPendingRotation();
    },

    async change_password(oldPassword: string, newPassword: string): Promise<RotationResult> {
      if (!newPassword) throw new BridgeError('INVALID_INPUT');
      needExists();
      checkPassword(oldPassword, state.password);
      return rotationResult(newPassword);
    },

    async save_vault(doc: VaultDoc): Promise<SaveResult> {
      state.saveAttempts += 1;
      if (!state.unlocked) throw new BridgeError('LOCKED');
      if (!state.exists) throw new BridgeError('NOT_FOUND');
      if (state.failSave) throw new BridgeError('IO', '模拟写入失败');
      if (state.saveDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.saveDelayMs));
      }
      backupCurrentAsUsable();
      const updatedAt = nowSec();
      const nextDoc = clone(doc);
      nextDoc.updatedAt = updatedAt;
      state.doc = nextDoc;
      state.corrupt = false;
      state.saveCalls += 1;
 // a successful save invalidates any prepared recovery-key rotation.
      clearPendingRotation();
      return { updatedAt, generation: state.generation };
    },

    async lock_vault(): Promise<void> {
      clearPendingRotation();
      state.unlocked = false;
    },

    async list_backups(): Promise<BackupInfo[]> {
      return state.backups.map((b) => clone(publicBackup(b)));
    },

    async restore_backup(backupName: string, credential: BackupRestoreCredential): Promise<UnlockResult> {
      if (
        typeof backupName !== 'string' ||
        !backupName ||
        /[\\/]/.test(backupName) ||
        backupName.includes('..')
      ) {
        throw new BridgeError('NOT_FOUND');
      }
      const picked = state.backups.find((b) => b.name === backupName);
      if (!picked) throw new BridgeError('NOT_FOUND');
      if (picked.corrupt) throw new BridgeError('CORRUPT_FILE');
      if (!credential || (credential.kind !== 'password' && credential.kind !== 'recovery')) {
        throw new BridgeError('INVALID_INPUT', '凭据类型无效');
      }
 // 密码分支复用 mock guard（与后端同规则）；恢复密钥分支不计数。
      // guard 归属：当前主文件可读时取当前 vaultId（与后端 restore_guard_owner 一致），否则退回备份 vaultId。
      const guardHasRecovery =
        picked.hasRecovery === true ||
        (picked.hasRecovery == null && picked.recoveryKey != null);
      if (credential.kind === 'password') {
        const guardOwner = state.exists ? state.vaultId : (picked.vaultId ?? state.vaultId);
        const stored = readStoredMockLockGuard();
        const prev =
          stored && stored.vaultId === guardOwner ? stored : freshMockLockGuard(guardOwner);
        const nowMs = mockNowMs();
        if (prev.fails >= MOCK_FAIL_LOCKOUT && guardHasRecovery) {
          throw new BridgeError('PASSWORD_LOCKED');
        }
        const cooling = mockRetryAfterSec(prev, nowMs);
        if (cooling > 0) {
          throw new BridgeError('TOO_MANY_ATTEMPTS', `主密码不正确，请 ${cooling} 秒后重试`, {
            retryAfterSec: cooling,
          });
        }
        // 空密码：不计数、不跑 KDF。
        if (!credential.value) throw new BridgeError('WRONG_PASSWORD');
        state.kdfCalls += 1;
        if (String(credential.value) !== (picked.password ?? '')) {
          const next = mockNextGuardFailure(prev, guardOwner, nowMs);
          writeStoredMockLockGuard(next);
          if (next.fails >= MOCK_FAIL_LOCKOUT && guardHasRecovery) {
            throw new BridgeError('PASSWORD_LOCKED');
          }
          const retry = mockRetryAfterSec(next, nowMs);
          if (retry > 0) {
            throw new BridgeError('TOO_MANY_ATTEMPTS', `主密码不正确，请 ${retry} 秒后重试`, {
              retryAfterSec: retry,
            });
          }
          throw new BridgeError('WRONG_PASSWORD');
        }
      } else {
        checkRecoveryKey(credential.value, picked.recoveryKey ?? null);
      }
      // Leave the current file behind in backups before replacing it.
      const leaveBehind = {
        doc: picked.doc ? clone(picked.doc) : undefined,
        password: picked.password,
        recoveryKey: picked.recoveryKey ?? null,
        vaultId: picked.vaultId,
        generation: picked.generation,
      };
      if (state.exists) backupCurrentAsUsable();
      const now = nowSec();
      const restoredDoc = leaveBehind.doc ? clone(leaveBehind.doc) : emptyDoc(now);
      restoredDoc.updatedAt = now;
      const restoredGen =
        typeof leaveBehind.generation === 'number' && leaveBehind.generation >= 1
          ? leaveBehind.generation
          : state.generation;
      state.exists = true;
      state.corrupt = false;
      state.tmpResidual = false;
// 恢复成功不安装会话（清空现有会话）；需用恢复后的凭据重新解锁。
      state.unlocked = false;
      state.doc = restoredDoc;
      state.password = leaveBehind.password ?? '';
      state.recoveryKey = leaveBehind.recoveryKey ?? null;
      state.generation = restoredGen;
      state.vaultId = leaveBehind.vaultId ?? state.vaultId;
      clearPendingRotation();
 // restore_backup 成功（新账册解锁）清除 guard；失败路径不触发本段。
      clearStoredMockLockGuard();
      return {
        doc: clone(restoredDoc),
        hasRecovery: !!state.recoveryKey,
        generation: state.generation,
        vaultId: state.vaultId,
      };
    },

    async get_config(): Promise<ConfigLoadResult> {
      return { config: cloneConfig(state.config), recovered: state.configRecovered };
    },

    async set_config(config: AppConfig): Promise<ConfigLoadResult> {
      const next = normalizeConfig(config);
      // Server keeps the latest on-disk window state; incoming window is ignored when disk has one.
      if (state.config.window !== undefined) next.window = { ...state.config.window };
      state.config = next;
      state.configRecovered = false;
      return { config: cloneConfig(state.config), recovered: false };
    },

    async get_data_dir(): Promise<DataDirInfo> {
      return {
        path: state.dataDir,
        isCustom: state.isCustom,
        defaultPath: state.defaultDataDir,
        customUnavailable: state.customUnavailable,
        customPath: state.customPath,
        firstRun: state.firstRun,
      };
    },

    async open_data_dir(): Promise<void> {
      state.openDataDirCalls += 1;
    },

    async pick_folder(): Promise<string | null> {
      state.pickFolderCalls += 1;
      if (state.failPickFolder) throw new BridgeError('IO', 'pick failed');
      return state.pickFolderResult;
    },

    async change_data_dir(path: string): Promise<DirSwitchResult> {
      state.changeDataDirCalls.push(path);
      if (state.failChangeDataDir) throw new BridgeError('IO', 'change failed');
      if (path === state.dataDir) return { mode: 'same' };
      const mode = state.existingVaultDirs.includes(path) ? 'adopted' : 'migrated';
      state.dataDir = path;
      state.isCustom = true;
      state.customUnavailable = false;
      state.customPath = null;
      return { mode };
    },

    async reset_data_dir(): Promise<DirSwitchResult> {
      state.resetDataDirCalls += 1;
      if (state.failResetDataDir) throw new BridgeError('IO', 'reset failed');
      if (state.dataDir === state.defaultDataDir && !state.isCustom) {
        return { mode: 'same' };
      }
      state.dataDir = state.defaultDataDir;
      state.isCustom = false;
      state.customUnavailable = false;
      state.customPath = null;
      return { mode: 'migrated' };
    },

    async confirm_first_run_data_dir(path: string | null): Promise<FirstRunConfirmResult> {
      state.confirmFirstRunCalls.push(path);
      if (state.failConfirmFirstRunDataDir) {
        throw new BridgeError('IO', 'confirm first run failed');
      }
      const applyDefault = (): FirstRunConfirmResult => {
        state.dataDir = state.defaultDataDir;
        state.isCustom = false;
        state.customUnavailable = false;
        state.customPath = null;
        state.firstRun = false;
        return { mode: 'default' };
      };
      const raw = typeof path === 'string' ? path.trim() : '';
      if (!raw) return applyDefault();
      let s = raw;
      if (s.length >= 2) {
        const first = s[0];
        const last = s[s.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
          s = s.slice(1, -1).trim();
        }
      }
      if (s.startsWith('\\\\?\\')) s = s.slice(4);
      if (!/^[A-Za-z]:[\\/]$/.test(s)) s = s.replace(/[\\/]+$/, '');
      if (!s) return applyDefault();
      if (!/^[A-Za-z]:[\\/]/.test(s) && !/^\\\\/.test(s)) {
        throw new BridgeError('INVALID_INPUT', '数据目录路径无效');
      }
      const key = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (key(s) === key(state.defaultDataDir)) return applyDefault();
      const adopted = state.existingVaultDirs.some((v) => key(v) === key(s));
      state.dataDir = s;
      state.isCustom = true;
      state.customUnavailable = false;
      state.customPath = null;
      state.firstRun = false;
      if (adopted) {
        // 直接使用已有账册：mock 把账册置为存在（seed 的 password / recoveryKey / doc，缺省空账册）
        state.exists = true;
        state.corrupt = false;
        state.unlocked = false;
        if (!state.doc) state.doc = emptyDoc(nowSec());
        if (state.generation < 1) state.generation = 1;
        return { mode: 'adopted' };
      }
      return { mode: 'custom' };
    },

    async window_minimize(): Promise<void> {
      /* mock: no-op */
    },

    async window_toggle_maximize(): Promise<boolean> {
      state.windowMaximized = !state.windowMaximized;
      return state.windowMaximized;
    },

    async window_close(): Promise<void> {
      state.windowCloseCalls += 1;
    },

    async window_start_dragging(): Promise<void> {
      state.windowStartDraggingCalls += 1;
    },

    async window_is_maximized(): Promise<boolean> {
      return state.windowMaximized;
    },
    async window_set_always_on_top(enabled: boolean): Promise<boolean> {
      const on = Boolean(enabled);
      state.alwaysOnTopCalls.push(on);
      state.alwaysOnTop = on;
      return on;
    },
    async window_close_guard_ready(): Promise<void> {
      state.closeGuardReadyCalls += 1;
    },
    async onCloseRequested(cb: () => void): Promise<() => void> {
      closeRequestedListeners.add(cb);
      return () => {
        closeRequestedListeners.delete(cb);
      };
    },
  };

  return Object.assign(mock, { state });
}

function readWindowSeed(): MockSeed {
  if (typeof window === 'undefined') return {};
  const raw = (window as unknown as { __XINLOCK_LITE_MOCK_SEED__?: unknown }).__XINLOCK_LITE_MOCK_SEED__;
  return raw && typeof raw === 'object' ? (raw as MockSeed) : {};
}

/** Default singleton mock seeded from `window.__XINLOCK_LITE_MOCK_SEED__` (e2e) or empty (fresh install). */
export const mockBridge = createMockBridge(readWindowSeed());

let activeBridge: Bridge = isTauriRuntime() ? makeRealBridge() : mockBridge;

/** Dynamic bridge facade: always forwards to the active real/mock/test bridge. */
export const bridge: Bridge = new Proxy({} as Bridge, {
  get(_target, prop) {
    const b = activeBridge as unknown as Record<PropertyKey, unknown>;
    const v = b[prop as string];
    return typeof v === 'function' ? (v as (...args: unknown[]) => unknown).bind(activeBridge) : v;
  },
});

export function getActiveBridge(): Bridge {
  return activeBridge;
}

export function setActiveBridge(next: Bridge): void {
  activeBridge = next;
}

/** Test helper: swap in a fresh mock bridge with the given seed. */
export function resetMockBridge(seed: MockSeed = {}): Bridge & { readonly state: MockState } {
 // 测试隔离 — 清掉上一个 mock 持久化的 lock-guard。
  clearStoredMockLockGuard();
  const b = createMockBridge(seed);
  activeBridge = b;
  return b;
}

/** Test helper: restore runtime default (fresh mock in browser/vitest, real bridge in Tauri). */
export function resetBridgeForTests(): void {
  clearStoredMockLockGuard();
  activeBridge = isTauriRuntime() ? makeRealBridge() : createMockBridge(readWindowSeed());
}

/* ---------- mock hooks (e2e): dynamic failure injection + call counters ---------- */

function activeMockState(): MockState | null {
  const b = activeBridge as unknown as { state?: MockState };
  return b && b.state ? b.state : null;
}

function activeMockRotationHooks(): MockRotationTestHooks | null {
  const s = activeMockState();
  return s ? mockRotationHooks.get(s) ?? null : null;
}
function activeMockCloseHooks(): MockCloseTestHooks | null {
  const s = activeMockState();
  return s ? mockCloseHooks.get(s) ?? null : null;
}

function installMockHooks(): void {
  if (typeof window === 'undefined') return;
 // mock test hooks must not exist in the shipped Tauri app.
  if (isTauriRuntime()) return;
  const w = window as unknown as { __xinlock_lite?: Record<string, unknown> };
  const base = w.__xinlock_lite ?? {};
  const mock = {
    state: () => {
      const s = activeMockState();
      if (!s) return null;
      return {
        failSave: s.failSave,
        kdfInRange: s.kdfInRange,
        saveAttempts: s.saveAttempts,
        saveCalls: s.saveCalls,
        windowCloseCalls: s.windowCloseCalls,
        backups: s.backups.length,
        generation: s.generation,
        unlocked: s.unlocked,
        rotationPending: s.rotationPending,
        rotationCommitCalls: s.rotationCommitCalls,
        rotationCancelCalls: s.rotationCancelCalls,
        alwaysOnTop: s.alwaysOnTop,
        alwaysOnTopCalls: [...s.alwaysOnTopCalls],
        dataDir: s.dataDir,
        defaultDataDir: s.defaultDataDir,
        isCustom: s.isCustom,
        customUnavailable: s.customUnavailable,
        customPath: s.customPath,
        pickFolderCalls: s.pickFolderCalls,
        pickFolderResult: s.pickFolderResult,
        changeDataDirCalls: [...s.changeDataDirCalls],
        resetDataDirCalls: s.resetDataDirCalls,
        existingVaultDirs: [...s.existingVaultDirs],
        firstRun: s.firstRun,
        confirmFirstRunCalls: [...s.confirmFirstRunCalls],
        failConfirmFirstRunDataDir: s.failConfirmFirstRunDataDir,
        kdfCalls: s.kdfCalls,
        lockClockMs: s.lockClockMs,
        lockGuard: readStoredMockLockGuard(),
      };
    },
    setFailSave: (v: boolean) => {
      const s = activeMockState();
      if (s) s.failSave = !!v;
    },
    setKdfInRange: (v: boolean) => {
      const s = activeMockState();
      if (s) s.kdfInRange = !!v;
    },
    setSaveDelay: (ms: number) => {
      const s = activeMockState();
      if (s) s.saveDelayMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
    },
    getSaveCalls: () => activeMockState()?.saveCalls ?? 0,
    getSaveAttempts: () => activeMockState()?.saveAttempts ?? 0,
    getWindowCloseCalls: () => activeMockState()?.windowCloseCalls ?? 0,
    getCloseGuardReadyCalls: () => activeMockState()?.closeGuardReadyCalls ?? 0,
    getWindowStartDraggingCalls: () => activeMockState()?.windowStartDraggingCalls ?? 0,
    getAlwaysOnTopCalls: () => [...(activeMockState()?.alwaysOnTopCalls ?? [])],
    isAlwaysOnTop: () => activeMockState()?.alwaysOnTop ?? false,
    resetAlwaysOnTop: () => {
      const s = activeMockState();
      if (s) {
        s.alwaysOnTopCalls.length = 0;
        s.alwaysOnTop = false;
      }
    },
    emitCloseRequested: () => {
      activeMockCloseHooks()?.emit();
    },
    getCloseRequestedListenerCount: () => activeMockCloseHooks()?.listenerCount() ?? 0,
    expireRotation: () => activeMockRotationHooks()?.expire() ?? false,
    tamperRotation: () => activeMockRotationHooks()?.tamper() ?? false,
    dropRotation: () => activeMockRotationHooks()?.drop(),
    getRotationState: () => {
      const s = activeMockState();
      if (!s) return null;
      return {
        pending: s.rotationPending,
        commitCalls: s.rotationCommitCalls,
        cancelCalls: s.rotationCancelCalls,
      };
    },
 // mock lock-guard 控制（测试 / e2e）：读取、预置、清除、可控时钟。
    getLockGuard: () => readStoredMockLockGuard(),
    setLockGuard: (partial?: Partial<MockLockGuard>) => {
      const s = activeMockState();
      if (!s) return null;
      const pos = (v: unknown): number =>
        typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
      const g: MockLockGuard = {
        vaultId: s.vaultId,
        fails: pos(partial?.fails),
        cooldownUntilMs: pos(partial?.cooldownUntilMs),
        cooldownSec: pos(partial?.cooldownSec),
        lastFailAtMs: pos(partial?.lastFailAtMs),
      };
      writeStoredMockLockGuard(g);
      return g;
    },
    clearLockGuard: () => clearStoredMockLockGuard(),
    setLockClock: (ms?: number | null) => {
      const s = activeMockState();
      if (s) s.lockClockMs = typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    },
    advanceLockClock: (ms: number) => {
      const s = activeMockState();
      if (!s) return;
      s.lockClockMs = (s.lockClockMs ?? Date.now()) + (Number.isFinite(ms) ? ms : 0);
    },
    getLockClock: () => activeMockState()?.lockClockMs ?? null,
  };
  w.__xinlock_lite = { ...base, mock };
}

installMockHooks();
