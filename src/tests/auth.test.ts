import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { setLang } from '../src/i18n/index.ts';
import { resetMockBridge, type MockSeed } from '../src/bridge.ts';
import * as session from '../src/editor/session.ts';
import {
  authState,
  backFromCorrupt,
  backToUnlock,
  boot,
  confirmNewRecoveryShown,
  confirmRecoveryShown,
  getAutoLockTimer,
  lockNoteText,
  lockNow,
  openRestoreFromLock,
  requestRecovery,
  resetAuthForTests,
  restoreBackup,
  selectBackup,
  skipNewRecoveryShown,
  submitFirstRun,
  submitFirstRunWithoutRecovery,
  submitNewPassword,
  submitRecoveryKey,
  unlockWithPassword,
} from '../src/features/auth/store.ts';
import type { VaultDoc } from '../src/editor/doc.ts';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
const KEY_A_NORM = '0123456789ABCDEFGHJKMNMT';
const KEY_B = 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB';

function mkDoc(text: string): VaultDoc {
  return {
    schema: 1,
    tabs: [
      {
        id: 't1',
        name: '记事本 1',
        order: 0,
        lines: [{ id: 'l1', kind: 'text', text }],
      },
    ],
    activeTabId: 't1',
    updatedAt: '2026-01-01T00:00:00Z',
    customQuick: [],
  };
}

function seed(overrides: MockSeed = {}): void {
  resetMockBridge(overrides);
}

async function flushMicrotasks(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

beforeEach(() => {
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
  session.wipeSensitive();
});

afterEach(() => {
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
  session.wipeSensitive();
  vi.useRealTimers();
});

describe('auth boot + first-run setup', () => {
  it('fresh vault → first-run screen; validation errors per prototype copy', async () => {
    await boot();
    expect(authState.screen).toBe('first-run');
    expect(authState.hasRecovery).toBeNull();

    const r1 = await submitFirstRun('', '', false);
    expect(r1).toMatchObject({ ok: false, error: '请输入主密码', shake: true });
    const r2 = await submitFirstRun('pw', 'pw2', false);
    expect(r2).toMatchObject({ ok: false, error: '两次输入的主密码不一致' });
    const r3 = await submitFirstRun('pw', 'pw', false);
    expect(r3).toMatchObject({
      ok: false,
      error: '请先勾选确认：已明白主密码与恢复密钥的保管责任',
    });
    expect(authState.screen).toBe('first-run');
  });

  it('first-run → create_vault(withRecovery) → recovery-show (key once, no skip) → ack → app', async () => {
    await boot();
    const res = await submitFirstRun('master', 'master', true);
    expect(res).toEqual({ ok: true });
    expect(authState.screen).toBe('recovery-show');
    expect(authState.recoveryContext).toBe('setup');
    expect(authState.recoveryKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(authState.hasRecovery).toBe(true);
    expect(authState.status?.exists).toBe(true);
    // Not in the app yet: plaintext doc is not loaded into the session before acknowledgement.
    expect(session.docState.locked).toBe(true);

    // The key is only accepted after checking the offline-save box.
    const noAck = await confirmRecoveryShown(false);
    expect(noAck.ok).toBe(false);
    expect(authState.screen).toBe('recovery-show');

    const done = await confirmRecoveryShown(true);
    expect(done).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(authState.recoveryKey).toBeNull();
    expect(authState.recoveryContext).toBeNull();
    expect(session.docState.locked).toBe(false);
    const doc = session.getDoc();
    expect(doc.tabs).toHaveLength(1);
    expect(doc.tabs[0].lines[0].text).toBe('');
    expect(getAutoLockTimer().isRunning()).toBe(true);
    expect(getAutoLockTimer().getMinutes()).toBe(5);
    expect(document.body.dataset.mode).toBeUndefined(); // App.vue sets body mode; store alone does not.
  });

  it('first-run skip → create_vault(withRecovery=false) → app with hasRecovery=false', async () => {
    await boot();
    const res = await submitFirstRunWithoutRecovery('master', 'master', true);
    expect(res).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(authState.hasRecovery).toBe(false);
    expect(authState.status?.hasRecovery).toBe(false);
    expect(authState.recoveryKey).toBeNull();
    expect(session.docState.locked).toBe(false);

    await lockNow('manual');
    expect(authState.screen).toBe('unlock');
    expect(authState.lockReason).toBe('manual');
    expect(lockNoteText()).toBe('');
    expect(requestRecovery()).toBe('unset');
    expect(authState.screen).toBe('unlock');

    const ok = await unlockWithPassword('master');
    expect(ok).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
  });

  it('skip path still validates password/ack before creating the vault', async () => {
    await boot();
    const res = await submitFirstRunWithoutRecovery('pw', 'pw', false);
    expect(res).toMatchObject({ ok: false, error: '请先勾选确认：已明白主密码与恢复密钥的保管责任' });
    expect(authState.screen).toBe('first-run');
  });
});

describe('unlock / lock', () => {
  it('seeded vault boots to unlock; wrong password error, correct password loads doc', async () => {
    seed({ exists: true, password: 'master', recoveryKey: KEY_A, doc: mkDoc('secret-line') });
    await boot();
    expect(authState.screen).toBe('unlock');
    expect(authState.hasRecovery).toBe(true);

    const empty = await unlockWithPassword('');
    expect(empty).toMatchObject({ ok: false, error: '请输入主密码' });

    const wrong = await unlockWithPassword('nope');
    expect(wrong).toMatchObject({ ok: false, error: '主密码不正确，请重试', shake: true });
    expect(authState.screen).toBe('unlock');

    const ok = await unlockWithPassword('master');
    expect(ok).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(session.getDoc().tabs[0].lines[0].text).toBe('secret-line');
    expect(authState.lockReason).toBeNull();
  });

  it('lockNow saves then locks and wipes frontend plaintext; unlock restores saved doc', async () => {
    seed({ exists: true, password: 'master', doc: mkDoc('before-lock') });
    await boot();
    await unlockWithPassword('master');
    // Simulate editing.
    session.setDoc(mkDoc('after-edit'), { clean: false });
    await lockNow('manual');
    expect(authState.screen).toBe('unlock');
    expect(authState.lockReason).toBe('manual');
    expect(session.docState.locked).toBe(true);
    expect(session.getDoc().tabs).toEqual([]);
    // No plaintext left in the editor model (an empty placeholder line may remain).
    expect(
      session.getActiveModelLines().every((l) => (l.kind === 'text' ? l.text === '' : true)),
    ).toBe(true);

    await unlockWithPassword('master');
    expect(session.getDoc().tabs[0].lines[0].text).toBe('after-edit');
  });

  it('corrupt header on boot → corrupt screen; unlock_password not attempted', async () => {
    seed({ exists: true, corrupt: true, password: 'master', recoveryKey: KEY_A });
    await boot();
    expect(authState.screen).toBe('corrupt');
    expect(authState.corrupt).toMatchObject({ corrupt: true, tmpResidual: false });
    expect(authState.hasRecovery).toBeNull();
  });
});

describe('recovery flow (two steps + new key show)', () => {
  async function reachStep2(): Promise<void> {
    seed({ exists: true, password: 'oldpw', recoveryKey: KEY_A, doc: mkDoc('recovered-doc') });
    await boot();
    expect(requestRecovery()).toBe('entered');
    expect(authState.screen).toBe('recovery-step1');
    const step1 = await submitRecoveryKey('０１２３-４５６７-８９ａｂ-ｃｄｅｆ-ｇｈｊｋ-ｍｎｍｔ');
    expect(step1).toEqual({ ok: true });
    expect(authState.screen).toBe('recovery-step2');
  }

  it('step1: empty / invalid / incorrect errors do not advance', async () => {
    seed({ exists: true, password: 'oldpw', recoveryKey: KEY_A, doc: mkDoc('d') });
    await boot();
    expect(requestRecovery()).toBe('entered');

    expect(await submitRecoveryKey('')).toMatchObject({ ok: false, error: '请输入恢复密钥', shake: true });
    expect(await submitRecoveryKey('nope')).toMatchObject({ ok: false, error: '恢复密钥无效，请检查抄写' });
    expect(await submitRecoveryKey(KEY_B)).toMatchObject({ ok: false, error: '恢复密钥不正确' });
    expect(authState.screen).toBe('recovery-step1');
  });

  it('backToUnlock clears inputs/state and returns to unlock without data change', async () => {
    seed({ exists: true, password: 'oldpw', recoveryKey: KEY_A, doc: mkDoc('d') });
    await boot();
    requestRecovery();
    await submitRecoveryKey(KEY_A);
    expect(authState.screen).toBe('recovery-step2');
    backToUnlock();
    expect(authState.screen).toBe('unlock');
    expect(authState.recoveryKey).toBeNull();
    expect((await unlockWithPassword('oldpw')).ok).toBe(true);
    expect(session.getDoc().tabs[0].lines[0].text).toBe('d');
  });

  it('step2 validates new password, resets vault, shows new key; ack enters app', async () => {
    await reachStep2();
    expect(authState.recoveryContext).toBeNull();
    // unlock_recovery did not create a session, so save_vault is still LOCKED.
    expect(session.docState.locked).toBe(true);

    expect(await submitNewPassword('', '')).toMatchObject({ ok: false, error: '请输入新主密码' });
    expect(await submitNewPassword('newpw', 'other')).toMatchObject({
      ok: false,
      error: '两次输入的主密码不一致',
    });
    const ok = await submitNewPassword('newpw', 'newpw');
    expect(ok).toEqual({ ok: true });
    expect(authState.screen).toBe('recovery-show-new');
    expect(authState.recoveryContext).toBe('recover');
    const newKey = authState.recoveryKey;
    expect(newKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(newKey).not.toBe(KEY_A);
    expect(session.docState.locked).toBe(true);

    expect((await confirmNewRecoveryShown(false)).ok).toBe(false);
    expect(authState.screen).toBe('recovery-show-new');
    expect(await confirmNewRecoveryShown(true)).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(authState.recoveryKey).toBeNull();
    expect(session.getDoc().tabs[0].lines[0].text).toBe('recovered-doc');
    expect(authState.hasRecovery).toBe(true);

    // Old password and old recovery key are invalid; new password works.
    await lockNow('manual');
    expect((await unlockWithPassword('oldpw')).ok).toBe(false);
    expect((await unlockWithPassword('newpw')).ok).toBe(true);
    await lockNow('manual');
    requestRecovery();
    expect(await submitRecoveryKey(KEY_A)).toMatchObject({ ok: false, error: '恢复密钥不正确' });
    expect(await submitRecoveryKey(newKey!)).toEqual({ ok: true });
    expect(authState.screen).toBe('recovery-step2');
  });

  it('new-key show can be skipped after confirmation and still enters app', async () => {
    await reachStep2();
    expect((await submitNewPassword('newpw', 'newpw')).ok).toBe(true);
    expect(authState.screen).toBe('recovery-show-new');
    await skipNewRecoveryShown();
    expect(authState.screen).toBe('app');
    expect(authState.recoveryKey).toBeNull();
    expect(session.getDoc().tabs[0].lines[0].text).toBe('recovered-doc');
    await lockNow('manual');
    expect((await unlockWithPassword('newpw')).ok).toBe(true);
  });

  it('if recovery slot is missing the flow cannot be entered from unlock', async () => {
    seed({ exists: true, password: 'pw', doc: mkDoc('d') });
    await boot();
    expect(authState.hasRecovery).toBe(false);
    expect(requestRecovery()).toBe('unset');
    expect(authState.screen).toBe('unlock');
  });
});

describe('auto-lock integrated with store (fake timers + activity)', () => {
  it('locks after idle timeout, suspects activity reset, saves doc and locks vault', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
    seed({ exists: true, password: 'master', doc: mkDoc('idle-doc') });
    await boot();
    await unlockWithPassword('master');
    expect(authState.screen).toBe('app');
    expect(getAutoLockTimer().getMinutes()).toBe(5);

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(authState.screen).toBe('app');

    // User activity resets the idle baseline.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(authState.screen).toBe('app');

    await vi.advanceTimersByTimeAsync(61_000);
    await flushMicrotasks();
    expect(authState.screen).toBe('unlock');
    expect(authState.lockReason).toBe('auto');
    expect(authState.lockAutoMinutes).toBe(5);
    expect(lockNoteText()).toBe('已闲置 5 分钟，自动锁定');
    expect(session.docState.locked).toBe(true);

    await unlockWithPassword('master');
    expect(authState.screen).toBe('app');
    expect(session.getDoc().tabs[0].lines[0].text).toBe('idle-doc');
  });

  it('autoLock=0 disables auto-lock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
    seed({ exists: true, password: 'master', doc: mkDoc('d'), config: { autoLock: 0 } });
    await boot();
    await unlockWithPassword('master');
    expect(getAutoLockTimer().getMinutes()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await flushMicrotasks();
    expect(authState.screen).toBe('app');
  });

  it('autoLock note translates in English', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T10:00:00Z'));
    seed({ exists: true, password: 'master', doc: mkDoc('d'), config: { lang: 'en', autoLock: 1 } });
    await boot();
    await unlockWithPassword('master');
    await vi.advanceTimersByTimeAsync(61_000);
    await flushMicrotasks();
    expect(authState.screen).toBe('unlock');
    expect(lockNoteText()).toBe('Idle for 1 min — locked automatically');
  });
});

describe('corrupt / tmp-residual backup restore (D-043)', () => {
  const backups = [
    { timestamp: '2026-12-02T10:00:00.000Z', corrupt: true, size: 100 },
    {
      timestamp: '2026-12-01T09:30:00.000Z',
      size: 2048,
      doc: mkDoc('backup-1'),
      password: 'backup-pw',
      recoveryKey: KEY_A,
      generation: 3,
      vaultId: 'vault-b',
    },
    {
      timestamp: '2026-11-30T08:00:00.000Z',
      size: 1024,
      doc: mkDoc('backup-2'),
      password: 'backup-pw2',
      generation: 2,
      vaultId: 'vault-c',
    },
  ];

  it('boot with corrupt main enters corrupt screen, lists backups and picks latest usable', async () => {
    seed({ exists: true, corrupt: true, password: 'cur', doc: mkDoc('cur'), backups });
    await boot();
    expect(authState.screen).toBe('corrupt');
    expect(authState.corruptSource).toBe('boot');
    expect(authState.corrupt).toMatchObject({ corrupt: true, tmpResidual: false, backups: 3 });
    expect(authState.backups).toHaveLength(3);
    expect(authState.backups[0].corrupt).toBe(true);
    expect(authState.backups[0].generation).toBeNull();
    expect(authState.backups[0].hasRecovery).toBeNull();
    // Default selection: latest usable (first non-corrupt), never a corrupt backup.
    expect(authState.restoreSelected).toBe(authState.backups[1].name);
    selectBackup(authState.backups[0].name);
    expect(authState.restoreSelected).toBe(authState.backups[1].name);
    selectBackup(authState.backups[2].name);
    expect(authState.restoreSelected).toBe(authState.backups[2].name);
  });

  it('tmpResidual alone also triggers corrupt/restore screen with its own flag', async () => {
    seed({ exists: true, tmpResidual: true, password: 'cur', doc: mkDoc('cur'), backups });
    await boot();
    expect(authState.screen).toBe('corrupt');
    expect(authState.corrupt?.tmpResidual).toBe(true);
    expect(authState.corrupt?.corrupt).toBe(false);
    expect(authState.restoreSelected).toBe(authState.backups[1].name);
  });

  it('restore_backup failure shows readable error and does not alter main; success returns to unlock', async () => {
    seed({ exists: true, corrupt: true, password: 'cur', doc: mkDoc('cur'), backups });
    await boot();
    const chosen = authState.restoreSelected!;
    expect(chosen).toBe(authState.backups[1].name);

    const empty = await restoreBackup(chosen, 'password', '');
    expect(empty).toMatchObject({ ok: false, error: '请输入主密码' });
    const wrong = await restoreBackup(chosen, 'password', 'nope');
    expect(wrong).toMatchObject({ ok: false, error: '主密码不正确，请重试' });
    expect(authState.screen).toBe('corrupt');
    expect(authState.backups).toHaveLength(3);

    const corruptName = authState.backups[0].name;
    const badBackup = await restoreBackup(corruptName, 'password', 'backup-pw');
    expect(badBackup).toMatchObject({ ok: false, error: '备份文件已损坏，无法恢复' });
    expect(authState.screen).toBe('corrupt');

    const ok = await restoreBackup(chosen, 'password', 'backup-pw');
    expect(ok).toEqual({ ok: true });
    expect(authState.screen).toBe('unlock');
    expect(authState.hasRecovery).toBe(true);
    expect(authState.status?.corrupt).toBe(false);
    expect(authState.status?.tmpResidual).toBe(false);
    expect(session.docState.locked).toBe(true);

    // After restore the vault uses the backup's credentials.
    expect((await unlockWithPassword('cur')).ok).toBe(false);
    expect((await unlockWithPassword('backup-pw')).ok).toBe(true);
    expect(authState.screen).toBe('app');
    expect(session.getDoc().tabs[0].lines[0].text).toBe('backup-1');
  });

  it('restore with recovery credential works and restores hasRecovery', async () => {
    seed({ exists: true, corrupt: true, password: 'cur', doc: mkDoc('cur'), backups });
    await boot();
    const chosen = authState.restoreSelected!;
    const res = await restoreBackup(chosen, 'recovery', KEY_A);
    expect(res).toEqual({ ok: true });
    expect(authState.screen).toBe('unlock');
    expect((await unlockWithPassword('backup-pw')).ok).toBe(true);
  });

  it('restore from lock-screen link can go back without restoring', async () => {
    seed({ exists: true, password: 'master', doc: mkDoc('d'), backups });
    await boot();
    expect(authState.screen).toBe('unlock');
    await openRestoreFromLock();
    expect(authState.screen).toBe('corrupt');
    expect(authState.corruptSource).toBe('lock');
    expect(authState.restoreSelected).toBe(authState.backups[1].name);
    backFromCorrupt();
    expect(authState.screen).toBe('unlock');
    expect(authState.corrupt).toBeNull();
  });

  it('no usable backups → nothing auto-selected', async () => {
    seed({
      exists: true,
      corrupt: true,
      backups: [{ timestamp: '2026-12-02T10:00:00.000Z', corrupt: true, size: 10 }],
    });
    await boot();
    expect(authState.screen).toBe('corrupt');
    expect(authState.restoreSelected).toBeNull();
    const r = await restoreBackup('', 'password', 'x');
    expect(r).toMatchObject({ ok: false, error: '请选择一个可用的备份' });
  });
});
