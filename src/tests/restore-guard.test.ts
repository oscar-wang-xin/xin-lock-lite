import { afterEach, describe, expect, it } from 'vitest';
import { BridgeError, createMockBridge, clearStoredMockLockGuard, writeStoredMockLockGuard, type MockSeed } from '../src/bridge.ts';
import { restoreErrorKey, restoreErrorResult } from '../src/features/auth/store.ts';
import { LOCK_GUARD_LOCKED_MSG } from '../src/features/auth/lockGuard.ts';
import { linesToVault, type VaultDoc, type VaultLine } from '../src/editor/doc.ts';
import { textLine, dividerLine, type Line } from '../src/editor/model.ts';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
const BACKUP_NAME = 'vault-20260101-000000-000.xinlock';

function mkDoc(text: string): VaultDoc {
  return {
    schema: 1,
    tabs: [{ id: 't1', name: '记事本 1', order: 0, lines: [{ id: 'l1', kind: 'text', text }] }],
    activeTabId: 't1',
    updatedAt: '2026-01-01T00:00:00Z',
    customQuick: [],
  };
}

function restoreSeed(T = 1_000_000): MockSeed {
  return {
    exists: true,
    password: 'pw',
    recoveryKey: KEY_A,
    generation: 2,
    doc: mkDoc('current'),
    lockClockMs: T,
    backups: [
      {
        name: BACKUP_NAME,
        timestamp: '2026-01-01T00:00:00Z',
        generation: 1,
        password: 'pw',
        recoveryKey: KEY_A,
        hasRecovery: true,
        doc: mkDoc('backup-source'),
      },
    ],
  };
}

afterEach(() => {
  clearStoredMockLockGuard();
});

describe('v1.1.0 R1 restore guard + R2 no session (mock + store mapping)', () => {
  it('restore password branch reuses D-070 guard: wrong counts, cooldown, locked, empty no KDF, success clears; R2 unlocked=false', async () => {
    const T = 1_000_000;
    const mock = createMockBridge(restoreSeed(T));
    // 1-4 wrong restore password: WRONG_PASSWORD, counts + KDF.
    for (let f = 1; f <= 4; f++) {
      await expect(
        mock.restore_backup(BACKUP_NAME, { kind: 'password', value: 'bad' }),
      ).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
      expect((await mock.get_lock_state()).fails).toBe(f);
      expect(mock.state.kdfCalls).toBe(f);
    }
    // 5th wrong: cold 15s.
    await expect(
      mock.restore_backup(BACKUP_NAME, { kind: 'password', value: 'bad' }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS', retryAfterSec: 15 });
    expect((await mock.get_lock_state()).fails).toBe(5);
    expect(mock.state.kdfCalls).toBe(5);

    // Cooling: rejected before KDF, guard unchanged.
    await expect(
      mock.restore_backup(BACKUP_NAME, { kind: 'password', value: 'bad' }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS', retryAfterSec: 15 });
    expect(mock.state.kdfCalls).toBe(5);

    // After cooldown: 6th wrong → 30s.
    mock.state.lockClockMs = T + 15_000;
    await expect(
      mock.restore_backup(BACKUP_NAME, { kind: 'password', value: 'bad' }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS', retryAfterSec: 30 });
    expect((await mock.get_lock_state()).fails).toBe(6);
    expect(mock.state.kdfCalls).toBe(6);

    // Empty password: WRONG_PASSWORD without count/KDF.
    mock.state.lockClockMs = T + 45_000;
    await expect(
      mock.restore_backup(BACKUP_NAME, { kind: 'password', value: '' }),
    ).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    expect((await mock.get_lock_state()).fails).toBe(6);
    expect(mock.state.kdfCalls).toBe(6);

    // Correct password: succeeds, clears guard, does NOT install session (R2).
    const restored = await mock.restore_backup(BACKUP_NAME, { kind: 'password', value: 'pw' });
    expect(restored.generation).toBe(1);
    expect(mock.state.unlocked).toBe(false);
    await expect(mock.save_vault(mkDoc('should-fail'))).rejects.toMatchObject({ code: 'LOCKED' });
    expect((await mock.get_lock_state()).fails).toBe(0);
    // Re-unlock with restored credentials.
    const unlocked = await mock.unlock_password('pw');
    expect(unlocked.doc.tabs[0].lines[0].text).toBe('backup-source');
  });

  it('restore locked (10 fails with recovery) rejects correct password without KDF; recovery branch does not count and clears', async () => {
    const mock = createMockBridge(restoreSeed(2_000_000));
    writeStoredMockLockGuard({
      vaultId: mock.state.vaultId,
      fails: 10,
      cooldownUntilMs: 0,
      cooldownSec: 0,
      lastFailAtMs: 1_900_000,
    });
    const kdfBefore = mock.state.kdfCalls;
    await expect(
      mock.restore_backup(BACKUP_NAME, { kind: 'password', value: 'pw' }),
    ).rejects.toMatchObject({ code: 'PASSWORD_LOCKED' });
    expect(mock.state.kdfCalls).toBe(kdfBefore);

    // Recovery branch: even with fails=1 guard, no count/KDF and success clears guard.
    clearStoredMockLockGuard();
    writeStoredMockLockGuard({
      vaultId: mock.state.vaultId,
      fails: 1,
      cooldownUntilMs: 0,
      cooldownSec: 0,
      lastFailAtMs: 1_900_000,
    });
    const restored = await mock.restore_backup(BACKUP_NAME, { kind: 'recovery', value: KEY_A });
    expect(restored.generation).toBe(1);
    expect(mock.state.kdfCalls).toBe(kdfBefore);
    expect((await mock.get_lock_state()).fails).toBe(0);
    expect(mock.state.unlocked).toBe(false);
  });

  it('store maps PASSWORD_LOCKED / TOO_MANY_ATTEMPTS to copy with retryAfterSec for countdown', () => {
    const locked = new BridgeError('PASSWORD_LOCKED');
    expect(restoreErrorKey(locked)).toBe(LOCK_GUARD_LOCKED_MSG);
    const cooling = new BridgeError('TOO_MANY_ATTEMPTS', '冷却', { retryAfterSec: 15 });
    expect(restoreErrorKey(cooling)).toContain('15');
    const res = restoreErrorResult(cooling);
    expect(res).toMatchObject({ ok: false, retryAfterSec: 15, shake: true });
    expect(restoreErrorResult(locked).retryAfterSec).toBeUndefined();
    expect(restoreErrorKey(new BridgeError('WRONG_PASSWORD'))).toBe('主密码不正确，请重试');
  });
});


function refAlign(lines: Line[], prev: VaultLine[]): (VaultLine | undefined)[] {
  const n = lines.length;
  const m = prev.length;
  const out: (VaultLine | undefined)[] = new Array(n).fill(undefined);
  if (!m) return out;
  const key = (kind: string, text: string) => (kind === 'divider' ? 'D' : 'T:' + text);
  const eq = (i: number, j: number) =>
    key(lines[j].kind, lines[j].kind === 'text' ? lines[j].text : '') ===
    key(prev[i].kind, prev[i].kind === 'text' ? (prev[i].text ?? '') : '');
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = eq(i, j) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (eq(i, j)) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  let pi = 0;
  let pj = 0;
  for (const [mi, mj] of [...pairs, [m, n] as [number, number]]) {
    const pairCount = Math.min(mi - pi, mj - pj);
    for (let k = 0; k < pairCount; k++) out[pj + k] = prev[pi + k];
    if (mi < m) out[mj] = prev[mi];
    pi = mi + 1;
    pj = mj + 1;
  }
  return out;
}

describe('v1.1.0 F-P1 alignPrevLines optimization equivalence with duplicate lines', () => {
  const mkPrev = (kinds: Array<'text' | 'divider'>, texts: string[]): VaultLine[] =>
    kinds.map((kind, idx) => ({
      id: `prev-${idx}`,
      kind,
      ...(kind === 'text' ? { text: texts[idx] } : {}),
      createdAt: `2026-01-0${idx + 1}T00:00:00Z`,
    }));
  const mkLines = (kinds: Array<'text' | 'divider'>, texts: string[]): Line[] =>
    kinds.map((kind, idx) => (kind === 'divider' ? dividerLine() : textLine(texts[idx])));

  const cases: Array<{ oldK: Array<'text' | 'divider'>; oldT: string[]; newK: Array<'text' | 'divider'>; newT: string[] }> = [
    { oldK: ['text', 'text', 'text'], oldT: ['A', 'A', 'B'], newK: ['text', 'text', 'text'], newT: ['X', 'A', 'B'] },
    { oldK: ['text', 'text'], oldT: ['A', 'A'], newK: ['text', 'text', 'text'], newT: ['A', 'A', 'A'] },
    { oldK: ['text', 'text', 'text'], oldT: ['A', 'B', 'A'], newK: ['text', 'text', 'text'], newT: ['A', 'X', 'A'] },
    { oldK: ['text', 'text', 'text'], oldT: ['B', 'A', 'A'], newK: ['text', 'text', 'text'], newT: ['A', 'A', 'A'] },
    { oldK: ['divider', 'text', 'divider', 'text'], oldT: ['', 'A', '', 'A'], newK: ['text', 'divider', 'text', 'divider'], newT: ['A', '', 'A', ''] },
    { oldK: [], oldT: [], newK: ['text'], newT: ['only-new'] },
    { oldK: ['text'], oldT: ['only-old'], newK: [], newT: [] },
  // prefix + unique suffix trims around a changed middle
    { oldK: ['text', 'text', 'text', 'text', 'text'], oldT: ['P', 'm1', 'm2', 'U1', 'U2'], newK: ['text', 'text', 'text', 'text'], newT: ['P', 'm2', 'U1', 'U2'] },
  ];

  it.each(cases)('matches reference LCS alignment/tie-break for case %#', ({ oldK, oldT, newK, newT }) => {
    const prev = mkPrev(oldK, oldT);
    const model = mkLines(newK, newT);
    const expected = refAlign(model, prev);
    const actual = linesToVault(model, prev, '2026-12-30T00:00:00Z');
    expect(actual).toHaveLength(model.length);
    const prevIds = new Set(prev.map((p) => p.id));
    for (let j = 0; j < model.length; j++) {
      if (expected[j]) {
        expect(actual[j].id).toBe(expected[j]!.id);
        expect(actual[j].createdAt).toBe(expected[j]!.createdAt);
      } else {
        expect(prevIds.has(actual[j].id)).toBe(false);
      }
    }
  });
});
