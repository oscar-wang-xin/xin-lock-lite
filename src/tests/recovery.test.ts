import { describe, expect, it } from 'vitest';
import {
  RECOVERY_ALPHABET,
  RECOVERY_KEY_LENGTH,
  formatRecoveryKey,
  generateRecoveryKey,
  generateRecoveryKeyNorm,
  groupRecoveryKey,
  normalizeRecoveryKey,
  recoveryCheckChars,
  recoveryCrc10,
  recoveryKeyErrorKey,
  validateRecoveryKey,
} from '../src/features/recovery/index.ts';

describe('recovery key — Crockford Base32 + CRC-10/ATM vectors', () => {
  it('alphabet excludes I, L, O, U and has 32 chars', () => {
    expect(RECOVERY_ALPHABET).toBe('0123456789ABCDEFGHJKMNPQRSTVWXYZ');
    expect(RECOVERY_ALPHABET).toHaveLength(32);
    for (const ch of 'ILOU') expect(RECOVERY_ALPHABET).not.toContain(ch);
    expect(RECOVERY_KEY_LENGTH).toBe(24);
  });

  it('vector 1: 0123456789ABCDEFGHJKMN → 0123-4567-89AB-CDEF-GHJK-MNMT', () => {
    const body = '0123456789ABCDEFGHJKMN';
    expect(recoveryCrc10(body)).toBe(0x29a);
    expect(recoveryCheckChars(body)).toBe('MT');
    expect(formatRecoveryKey(body + 'MT')).toBe('0123-4567-89AB-CDEF-GHJK-MNMT');
    const v = validateRecoveryKey('0123-4567-89AB-CDEF-GHJK-MNMT');
    expect(v).toEqual({ ok: true, norm: '0123456789ABCDEFGHJKMNMT' });
  });

  it('vector 2: ZZZZZZZZZZZZZZZZZZZZZZ → ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB', () => {
    const body = 'Z'.repeat(22);
    expect(recoveryCrc10(body)).toBe(0x38b);
    expect(recoveryCheckChars(body)).toBe('WB');
    expect(formatRecoveryKey(body + 'WB')).toBe('ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB');
    expect(validateRecoveryKey('ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB')).toEqual({
      ok: true,
      norm: 'Z'.repeat(22) + 'WB',
    });
  });

  it('vector 3: 22 zeros → 24 zeros, check chars 00', () => {
    const body = '0'.repeat(22);
    expect(recoveryCrc10(body)).toBe(0);
    expect(recoveryCheckChars(body)).toBe('00');
    expect(formatRecoveryKey(body + '00')).toBe('0000-0000-0000-0000-0000-0000');
    expect(validateRecoveryKey('000000000000000000000000')).toEqual({
      ok: true,
      norm: '0'.repeat(24),
    });
  });
});

describe('recovery key — normalization and display formatting', () => {
  const canonical = '0123-4567-89AB-CDEF-GHJK-MNMT';

  it('accepts lowercase, spaces, underscores, dashes, full-width characters and O/I/L look-alikes', () => {
    const variants = [
      '0123 4567 89AB CDEF GHJK MNMT',
      '0123_4567_89AB_CDEF_GHJK_MNMT',
      '0123456789abcdefghjkmnmt',
      '  0123-4567-89AB-CDEF-GHJK-MNMT  ',
      'Ｏ１２３-４５６７-８９ＡＢ-ＣＤＥＦ-ＧＨＪＫ-ＭＮＭＴ', // full-width O→0 / digits / letters
      '0123\u20134567\u201489AB\u2212CDEF\tGHJK\nMNMT',
      'o123-4567-89ab-cdef-ghjk-mnmt', // o→0
    ];
    for (const raw of variants) {
      const norm = normalizeRecoveryKey(raw);
      expect(norm, JSON.stringify(raw)).toBe('0123456789ABCDEFGHJKMNMT');
      expect(validateRecoveryKey(raw)).toEqual({ ok: true, norm: '0123456789ABCDEFGHJKMNMT' });
    }
  });

  it('maps I/L → 1 and accepts equivalent canonical key', () => {
    // Canonical key with every '1' typed as I or L.
    const norm = normalizeRecoveryKey('0I23-4567-89AB-CDEF-GHJK-MNMT');
    expect(norm).toBe('0123456789ABCDEFGHJKMNMT');
    expect(normalizeRecoveryKey('0l23-4567-89ab-cdef-ghjk-mnmt')).toBe('0123456789ABCDEFGHJKMNMT');
  });

  it('formats into six groups of four (XXXX-XXXX-XXXX-XXXX-XXXX-XXXX)', () => {
    expect(formatRecoveryKey('0123456789ABCDEFGHJKMNMT')).toBe(canonical);
    expect(formatRecoveryKey(' 0123_4567 89ab-cdef-ghjk-mnmt ')).toBe(canonical);
    expect(groupRecoveryKey('0123456789ABCDEFGHJKMNMT')).toBe(canonical);
    expect(formatRecoveryKey(canonical)).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
  });
});

describe('recovery key — validation classification matches backend errors', () => {
  it('empty (blank / separators only) → empty', () => {
    for (const raw of ['', '   ', '----', '___', '\u3000', null, undefined]) {
      const v = validateRecoveryKey(raw);
      expect(v.ok, JSON.stringify(raw)).toBe(false);
      expect(v.reason, JSON.stringify(raw)).toBe('empty');
      expect(v.norm).toBe('');
    }
  });

  it('wrong length / illegal characters → invalid (length or char)', () => {
    expect(validateRecoveryKey('0123')).toMatchObject({ ok: false, reason: 'length' });
    expect(validateRecoveryKey('0123456789ABCDEFGHJKMNM')).toMatchObject({ ok: false, reason: 'length' });
    expect(validateRecoveryKey('0123456789ABCDEFGHJKMNMT0')).toMatchObject({ ok: false, reason: 'length' });
    expect(validateRecoveryKey('0123456789ABCDEFGHJKM!MT')).toMatchObject({ ok: false, reason: 'char' });
    expect(validateRecoveryKey('0123456789ABCDEFGHJKMUMT')).toMatchObject({ ok: false, reason: 'char' });
  });

  it('correct format with bad CRC → crc issue (UI: Incorrect/invalid copy)', () => {
    // Flip a data char but keep the original check chars.
    const v = validateRecoveryKey('1123-4567-89AB-CDEF-GHJK-MNMT');
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('crc');
    // Valid CRC but different key (22 Zs + WB) passes validation; backend decides incorrect.
    expect(validateRecoveryKey('ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB').ok).toBe(true);
  });

  it('generated keys are valid, formatted, and unique', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const norm = generateRecoveryKeyNorm();
      expect(norm).toHaveLength(24);
      expect(validateRecoveryKey(norm)).toEqual({ ok: true, norm });
      const formatted = generateRecoveryKey();
      expect(formatted).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
      expect(validateRecoveryKey(formatted).ok).toBe(true);
      seen.add(formatted);
    }
    expect(seen.size).toBe(20);
  });

  it('maps backend recovery error codes to UI copy keys', () => {
    expect(recoveryKeyErrorKey('RECOVERY_KEY_EMPTY')).toBe('请输入恢复密钥');
    expect(recoveryKeyErrorKey('RECOVERY_KEY_INVALID')).toBe('恢复密钥无效，请检查抄写');
    expect(recoveryKeyErrorKey('RECOVERY_KEY_INCORRECT')).toBe('恢复密钥不正确');
    expect(recoveryKeyErrorKey('RECOVERY_KEY_MISSING')).toBe('未设置恢复密钥');
    expect(recoveryKeyErrorKey('WRONG_PASSWORD')).toBeNull();
    expect(recoveryKeyErrorKey(undefined)).toBeNull();
  });
});
