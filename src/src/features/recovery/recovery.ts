/**
 * /恢复密钥纯函数（与 Rust 后端一致）。
 *
 * - 字母表：Crockford Base32（无 I / L / O / U）
 * - 24 字符 = 22 数据字符（110 bit 熵）+ 2 校验字符
 * - CRC-10/ATM：width 10, poly 0x233, init 0, refin/refout false, xorout 0；MSB-first 5 bit
 * - 显示：XXXX-XXXX-XXXX-XXXX-XXXX-XXXX（6 组 × 4）
 * - 归一化：全角→半角，去空白 / 下划线 / 各种连字符，转大写，O→0，I/L→1
 */

export const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_KEY_LENGTH = 24;

export type RecoveryKeyIssue = 'empty' | 'length' | 'char' | 'crc';

export interface RecoveryKeyValidation {
  ok: boolean;
  /** Normalized 24-char form when available (may be shorter/contain invalid chars when !ok). */
  norm: string;
  reason?: RecoveryKeyIssue;
}

const FULLWIDTH_RE = /[\uFF01-\uFF5E]/g;
const SEPARATOR_RE = /[\s_\-\u2010\u2011\u2012\u2013\u2014\u2212\uFE63\uFF0D]/g;

/** Normalize user input (case / spaces / dashes / full-width / Crockford look-alikes). */
export function normalizeRecoveryKey(raw: unknown): string {
  let s = String(raw == null ? '' : raw);
  s = s.replace(FULLWIDTH_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  s = s.replace(SEPARATOR_RE, '').toUpperCase();
  return s.replace(/O/g, '0').replace(/[IL]/g, '1');
}

/** CRC-10/ATM over a 22-char (or shorter) body; chars outside the alphabet are ignored (validation catches them first). */
export function recoveryCrc10(body: string): number {
  let crc = 0;
  for (let k = 0; k < body.length; k++) {
    const v = RECOVERY_ALPHABET.indexOf(body.charAt(k));
    if (v < 0) continue;
    for (let i = 4; i >= 0; i--) {
      crc ^= ((v >> i) & 1) << 9;
      if (crc & 0x200) crc = ((crc << 1) ^ 0x233) & 0x3ff;
      else crc = (crc << 1) & 0x3ff;
    }
  }
  return crc;
}

/** Two check characters for a 22-char data body. */
export function recoveryCheckChars(body: string): string {
  const crc = recoveryCrc10(body);
  return RECOVERY_ALPHABET.charAt((crc >> 5) & 31) + RECOVERY_ALPHABET.charAt(crc & 31);
}

/** Validate normalized form, returning the same classification as backend error codes. */
export function validateRecoveryKey(raw: unknown): RecoveryKeyValidation {
  const norm = normalizeRecoveryKey(raw);
  if (norm.length === 0) return { ok: false, norm, reason: 'empty' };
  if (norm.length !== RECOVERY_KEY_LENGTH) return { ok: false, norm, reason: 'length' };
  for (let i = 0; i < norm.length; i++) {
    if (RECOVERY_ALPHABET.indexOf(norm.charAt(i)) < 0) return { ok: false, norm, reason: 'char' };
  }
  const expected = recoveryCheckChars(norm.slice(0, 22));
  if (norm.slice(22) !== expected) return { ok: false, norm, reason: 'crc' };
  return { ok: true, norm };
}

/** Format a normalized 24-char key as six groups of four separated by hyphens. */
export function formatRecoveryKey(raw: unknown): string {
  const norm = normalizeRecoveryKey(raw);
  return norm.replace(/(.{4})(?=.)/g, '$1-');
}

/** Format any 24-char key (including invalid CRC) for display/tests; falls back to normalized grouping. */
export function groupRecoveryKey(raw: unknown): string {
  return formatRecoveryKey(raw);
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const c = typeof globalThis !== 'undefined' ? (globalThis.crypto as Crypto | undefined) : undefined;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

/** 22 random Crockford Base32 data chars (each from one random byte & 31) + 2 CRC chars → 24-char normalized key. */
export function generateRecoveryKeyNorm(): string {
  const bytes = randomBytes(22);
  let body = '';
  for (let i = 0; i < 22; i++) body += RECOVERY_ALPHABET[bytes[i] & 31];
  return body + recoveryCheckChars(body);
}

/** Generate a complete key in display form (`XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`). */
export function generateRecoveryKey(): string {
  return formatRecoveryKey(generateRecoveryKeyNorm());
}

/** Classify a backend error code into the UI error key (zh source key used by i18n). */
export function recoveryKeyErrorKey(code: string | undefined): string | null {
  switch (code) {
    case 'RECOVERY_KEY_EMPTY':
      return '请输入恢复密钥';
    case 'RECOVERY_KEY_INVALID':
      return '恢复密钥无效，请检查抄写';
    case 'RECOVERY_KEY_INCORRECT':
      return '恢复密钥不正确';
    case 'RECOVERY_KEY_MISSING':
      return '未设置恢复密钥';
    default:
      return null;
  }
}
