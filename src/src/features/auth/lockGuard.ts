/**
 * 锁屏本地防暴力破解（前端展示 / 错误分类 / 倒计时工具）。
 *
 * 后端（以及 MockBridge）是规则与持久化的唯一权威：
 * - `PASSWORD_LOCKED`：已连续输错 10 次且账册已设恢复密钥 → 停用主密码解锁；
 * - `TOO_MANY_ATTEMPTS`（带 `retryAfterSec`）：第 5–9 次后冷却 15/30/60/120/300 秒
 *   （未设恢复密钥时第 10 次起封顶 300 秒）；
 * - `WRONG_PASSWORD`：1–4 次，即时提示不冷却。
 * 前端只按错误码 / `retryAfterSec` 映射文案与倒计时，不自行计数。
 */
import type { LockGuardState } from '../../bridge.ts';

export const LOCK_GUARD_LOCKED_MSG = '已连续输错 10 次，主密码解锁已停用。请用恢复密钥重置主密码。';
export const LOCK_GUARD_WRONG_MSG = '主密码不正确，请重试';

export function emptyLockGuard(): LockGuardState {
  return {
    fails: 0,
    locked: false,
    retryAfterSec: 0,
    hasRecovery: false,
    cooldownSec: 0,
    cooldownUntilMs: 0,
  };
}

export function normalizeLockGuard(raw: unknown): LockGuardState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<LockGuardState>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    fails: num(r.fails),
    locked: r.locked === true,
    retryAfterSec: r.locked === true ? 0 : Math.ceil(num(r.retryAfterSec)),
    hasRecovery: r.hasRecovery === true,
    cooldownSec: num(r.cooldownSec),
    cooldownUntilMs: num(r.cooldownUntilMs),
  };
}

/** 冷却文案（dynamic；EN 由 I18N_EN_RE 第 33 条规则翻译）。 */
export function cooldownMessage(seconds: number): string {
  const n = Math.max(1, Math.ceil(seconds));
  return `主密码不正确，请 ${n} 秒后重试`;
}

/** 本地倒计时剩余秒数（向上取整；到期为 0）。 */
export function lockGuardRemainingSec(deadlineMs: number, nowMs: number = Date.now()): number {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) return 0;
  return Math.ceil((deadlineMs - nowMs) / 1000);
}

export type LockGuardErrorKind =
  | { kind: 'locked' }
  | { kind: 'cooldown'; retryAfterSec: number }
  | { kind: 'wrong' }
  | { kind: 'other' };

/** 按错误码优先分类（`retryAfterSec` 缺失时从后端中文消息兜底解析）。 */
export function classifyLockGuardError(e: unknown): LockGuardErrorKind {
  const obj = (e && typeof e === 'object' ? e : {}) as {
    code?: unknown;
    message?: unknown;
    retryAfterSec?: unknown;
  };
  const code = typeof obj.code === 'string' ? obj.code : '';
  if (code === 'PASSWORD_LOCKED') return { kind: 'locked' };
  if (code === 'TOO_MANY_ATTEMPTS') {
    if (typeof obj.retryAfterSec === 'number' && Number.isFinite(obj.retryAfterSec) && obj.retryAfterSec > 0) {
      return { kind: 'cooldown', retryAfterSec: Math.ceil(obj.retryAfterSec) };
    }
    const m = typeof obj.message === 'string' ? /主密码不正确，请 (\d+) 秒后重试/.exec(obj.message) : null;
    if (m) return { kind: 'cooldown', retryAfterSec: Number(m[1]) };
    return { kind: 'wrong' };
  }
  if (code === 'WRONG_PASSWORD') return { kind: 'wrong' };
  return { kind: 'other' };
}

/** 本地视图：由后端状态 / 错误结果生成 UI 需要的字段（倒计时使用本地 deadline）。 */
export interface LockGuardView {
  fails: number;
  locked: boolean;
  hasRecovery: boolean;
  /** 冷却中的本地截止时间（`Date.now()` 基准；0 = 无冷却）。 */
  deadlineMs: number;
}

export function viewFromLockGuardState(st: LockGuardState, nowMs: number = Date.now()): LockGuardView {
  const norm = normalizeLockGuard(st);
  return {
    fails: norm.fails,
    locked: norm.locked,
    hasRecovery: norm.hasRecovery,
    deadlineMs: norm.locked || norm.retryAfterSec <= 0 ? 0 : nowMs + norm.retryAfterSec * 1000,
  };
}
