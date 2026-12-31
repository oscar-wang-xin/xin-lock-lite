import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BridgeError,
  bridge,
  createMockBridge,
  isTauriRuntime,
  makeRealBridge,
  type VaultDoc,
} from '../src/bridge.ts';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
const KEY_B = 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB';

function mkDoc(text: string, extra: Partial<VaultDoc> = {}): VaultDoc {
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
    ...extra,
  };
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(BridgeError);
  await expect(p).rejects.toMatchObject({ code });
}

describe('bridge runtime + window commands (W7a)', () => {
  it('detects non-Tauri runtime and dispatches to the default mock', async () => {
    expect(isTauriRuntime()).toBe(false);
    const st = await bridge.vault_status();
    expect(typeof st.exists).toBe('boolean');
    expect(typeof st.backups).toBe('number');
    const dir = await bridge.get_data_dir();
    expect(dir.path).toBe('mock://xin-lock-lite');
    expect(dir.isCustom).toBe(false);
    expect(dir.defaultPath).toBe('mock://xin-lock-lite');
    expect(dir.customUnavailable).toBe(false);
    expect(dir.customPath).toBeNull();
    expect(dir.firstRun).toBe(false);
  });

  it('D-063 mock data dir switching, picker and error injection', async () => {
    const b = createMockBridge({
      dataDir: 'D:\\xin-lock-lite-DATA',
      isCustom: true,
      defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
      pickFolderResult: 'D:\\xin-lock-lite-NEW',
      existingVaultDirs: ['D:\\OTHER-VAULT'],
    });
    expect(await b.get_data_dir()).toEqual({
      path: 'D:\\xin-lock-lite-DATA',
      isCustom: true,
      defaultPath: 'D:\\xin-lock-lite-DEFAULT',
      customUnavailable: false,
      customPath: null,
      firstRun: false,
    });
    // pick_folder
    expect(await b.pick_folder()).toBe('D:\\xin-lock-lite-NEW');
    expect(b.state.pickFolderCalls).toBe(1);
    // change: same
    expect(await b.change_data_dir('D:\\xin-lock-lite-DATA')).toEqual({ mode: 'same' });
    expect(b.state.isCustom).toBe(true);
    // change: new dir → migrated, state updated
    expect(await b.change_data_dir('D:\\xin-lock-lite-NEW')).toEqual({ mode: 'migrated' });
    expect(await b.get_data_dir()).toEqual({
      path: 'D:\\xin-lock-lite-NEW',
      isCustom: true,
      defaultPath: 'D:\\xin-lock-lite-DEFAULT',
      customUnavailable: false,
      customPath: null,
      firstRun: false,
    });
    // change: existing vault dir → adopted
    expect(await b.change_data_dir('D:\\OTHER-VAULT')).toEqual({ mode: 'adopted' });
    expect(b.state.changeDataDirCalls).toEqual([
      'D:\\xin-lock-lite-DATA',
      'D:\\xin-lock-lite-NEW',
      'D:\\OTHER-VAULT',
    ]);
    // reset → default, not custom
    expect(await b.reset_data_dir()).toEqual({ mode: 'migrated' });
    expect(b.state.resetDataDirCalls).toBe(1);
    expect(await b.get_data_dir()).toEqual({
      path: 'D:\\xin-lock-lite-DEFAULT',
      isCustom: false,
      defaultPath: 'D:\\xin-lock-lite-DEFAULT',
      customUnavailable: false,
      customPath: null,
      firstRun: false,
    });
    // reset again while already default → same
    expect(await b.reset_data_dir()).toEqual({ mode: 'same' });
    // failure injection
    const failing = createMockBridge({
      failPickFolder: true,
      failChangeDataDir: true,
      failResetDataDir: true,
    });
    await expectCode(failing.pick_folder(), 'IO');
    await expectCode(failing.change_data_dir('D:\\X'), 'IO');
    await expectCode(failing.reset_data_dir(), 'IO');
    expect(failing.state.changeDataDirCalls).toEqual(['D:\\X']);
  });

  it('D-064 mock confirm_first_run_data_dir: default / custom / adopted / invalid / failure', async () => {
    const b = createMockBridge({
      firstRun: true,
      defaultDataDir: 'D:\\DOCS\\xin-lock-lite\\data\\',
      existingVaultDirs: ['D:\\OTHER-VAULT\\'],
    });
    expect((await b.get_data_dir()).firstRun).toBe(true);
    expect(b.state.firstRun).toBe(true);
    // 跳过 / 空路径 / 仅空白 → 默认
    expect(await b.confirm_first_run_data_dir(null)).toEqual({ mode: 'default' });
    expect(await b.get_data_dir()).toEqual({
      path: 'D:\\DOCS\\xin-lock-lite\\data\\',
      isCustom: false,
      defaultPath: 'D:\\DOCS\\xin-lock-lite\\data\\',
      customUnavailable: false,
      customPath: null,
      firstRun: false,
    });
    // 别名路径（斜杠 / 尾分隔符 / 大小写）也视为默认
    const b2 = createMockBridge({
      firstRun: true,
      defaultDataDir: 'D:\\DOCS\\xin-lock-lite\\data\\',
      existingVaultDirs: ['D:\\OTHER-VAULT\\'],
    });
    expect(await b2.confirm_first_run_data_dir('  d:/docs/xin-lock-lite/data  ')).toEqual({ mode: 'default' });
    expect(b2.state.isCustom).toBe(false);
    expect(b2.state.firstRun).toBe(false);
    // 自定义新目录
    const b3 = createMockBridge({
      firstRun: true,
      defaultDataDir: 'D:\\DOCS\\xin-lock-lite\\data\\',
      existingVaultDirs: ['D:\\OTHER-VAULT\\'],
    });
    expect(await b3.confirm_first_run_data_dir('D:\\xin-lock-lite-data\\')).toEqual({ mode: 'custom' });
    expect((await b3.get_data_dir())).toEqual({
      path: 'D:\\xin-lock-lite-data',
      isCustom: true,
      defaultPath: 'D:\\DOCS\\xin-lock-lite\\data\\',
      customUnavailable: false,
      customPath: null,
      firstRun: false,
    });
    // 已有账册目录 → adopted，账册存在且可解锁
    const b4 = createMockBridge({
      firstRun: true,
      defaultDataDir: 'D:\\DOCS\\xin-lock-lite\\data\\',
      existingVaultDirs: ['D:\\OTHER-VAULT\\'],
      password: 'pw-123456',
    });
    expect(await b4.confirm_first_run_data_dir('D:\\OTHER-VAULT')).toEqual({ mode: 'adopted' });
    expect(b4.state.exists).toBe(true);
    expect((await b4.vault_status()).exists).toBe(true);
    expect(b4.state.password).toBe('pw-123456');
    // 相对路径 / 无效路径 → INVALID_INPUT，状态不变
    const b5 = createMockBridge({ firstRun: true, defaultDataDir: 'D:\\DOCS\\xin-lock-lite\\data\\' });
    await expectCode(b5.confirm_first_run_data_dir('relative\\dir'), 'INVALID_INPUT');
    expect(b5.state.firstRun).toBe(true);
    expect(b5.state.isCustom).toBe(false);
    // 调用记录
    expect(b4.state.confirmFirstRunCalls).toEqual(['D:\\OTHER-VAULT']);
    // 失败注入
    const failing = createMockBridge({ firstRun: true, failConfirmFirstRunDataDir: true });
    await expectCode(failing.confirm_first_run_data_dir(null), 'IO');
    expect(failing.state.firstRun).toBe(true);
    // installMockHooks state() 暴露 firstRun / confirmFirstRunCalls / failConfirmFirstRunDataDir
    const hooked = createMockBridge({ firstRun: true });
    expect(hooked.state.firstRun).toBe(true);
    expect(hooked.state.confirmFirstRunCalls).toEqual([]);
    expect(hooked.state.failConfirmFirstRunDataDir).toBe(false);
  });

  it('window commands toggle maximize state and report window_is_maximized', async () => {
    const b = createMockBridge({ windowMaximized: true });
    expect(await b.window_is_maximized()).toBe(true);
    expect(await b.window_toggle_maximize()).toBe(false);
    expect(await b.window_is_maximized()).toBe(false);
    expect(await b.window_toggle_maximize()).toBe(true);
    expect(await b.window_minimize()).toBeUndefined();
    expect(await b.window_start_dragging()).toBeUndefined();
    expect(await b.window_close()).toBeUndefined();
  });

  it('real bridge forwards camelCase args and maps Tauri errors to BridgeError', async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === 'unlock_password') throw { code: 'WRONG_PASSWORD', message: 'bad' };
      if (cmd === 'window_toggle_maximize') return true;
      if (cmd === 'window_is_maximized') return false;
      if (cmd === 'window_set_always_on_top') return (args as { enabled?: boolean })?.enabled ?? false;
      return null;
    });
    const w = window as unknown as Record<string, unknown>;
    w.__TAURI_INTERNALS__ = { invoke };
    try {
      expect(isTauriRuntime()).toBe(true);
      const real = makeRealBridge();
      await expectCode(real.unlock_password('pw'), 'WRONG_PASSWORD');
      await real.create_vault('pw', true);
      await real.unlock_recovery(KEY_A);
      await real.reset_with_recovery(KEY_A, 'newpw');
      await real.generate_recovery_key('pw');
      await real.regenerate_recovery_key('pw');
      await real.commit_recovery_rotation('rot-1');
      await real.cancel_recovery_rotation('rot-1');
      await real.change_password('old', 'new');
      await real.save_vault(mkDoc('hi'));
      await real.restore_backup('vault-1.xinlock', { kind: 'recovery', value: KEY_B });
      await real.set_config(DEFAULT_CONFIG);
      await real.pick_folder();
      await real.change_data_dir('D:\\xin-lock-lite-data');
      await real.reset_data_dir();
      await real.confirm_first_run_data_dir(null);
      await real.confirm_first_run_data_dir('D:\\xin-lock-lite-data');
      expect(await real.window_toggle_maximize()).toBe(true);
      expect(await real.window_is_maximized()).toBe(false);
      expect(await real.window_set_always_on_top(true)).toBe(true);
      expect(await real.window_set_always_on_top(false)).toBe(false);

      const byCmd = (cmd: string) => calls.find((c) => c.cmd === cmd)?.args;
      expect(byCmd('create_vault')).toEqual({ password: 'pw', withRecovery: true });
      expect(byCmd('unlock_password')).toEqual({ password: 'pw' });
      expect(byCmd('unlock_recovery')).toEqual({ recoveryKey: KEY_A });
      expect(byCmd('reset_with_recovery')).toEqual({ recoveryKey: KEY_A, newPassword: 'newpw' });
      expect(byCmd('generate_recovery_key')).toEqual({ password: 'pw' });
      expect(byCmd('regenerate_recovery_key')).toEqual({ password: 'pw' });
      expect(byCmd('commit_recovery_rotation')).toEqual({ rotationId: 'rot-1' });
      expect(byCmd('cancel_recovery_rotation')).toEqual({ rotationId: 'rot-1' });
      expect(byCmd('change_password')).toEqual({ oldPassword: 'old', newPassword: 'new' });
      expect(byCmd('restore_backup')).toEqual({
        backupName: 'vault-1.xinlock',
        credential: { kind: 'recovery', value: KEY_B },
      });
      expect(byCmd('set_config')).toHaveProperty('config');
      expect(byCmd('pick_folder')).toEqual({});
      expect(byCmd('change_data_dir')).toEqual({ path: 'D:\\xin-lock-lite-data' });
      expect(byCmd('reset_data_dir')).toEqual({});
      expect(calls.filter((c) => c.cmd === 'confirm_first_run_data_dir').map((c) => c.args)).toEqual([
        { path: null },
        { path: 'D:\\xin-lock-lite-data' },
      ]);
      expect(byCmd('window_minimize')).toBeUndefined();
      expect(byCmd('window_set_always_on_top')).toEqual({ enabled: true }); // first call
    } finally {
      delete w.__TAURI_INTERNALS__;
    }
  });
});

describe('MockBridge — create / unlock / lock / save (W9 contract)', () => {
  it('creates a vault with recovery key, camelCase result fields', async () => {
    const b = createMockBridge();
    expect((await b.vault_status()).exists).toBe(false);
    await expectCode(b.unlock_password('pw'), 'NOT_FOUND');
    await expectCode(b.create_vault('', true), 'INVALID_INPUT');

    const created = await b.create_vault('secret', true);
    expect(created.doc.tabs).toEqual([]);
    expect(created.recoveryKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(created.kdf).toEqual({ alg: 'argon2id', mKib: 131072, t: 3, p: 1, inRange: true });
    expect((await b.vault_status()).exists).toBe(true);
    expect((await b.vault_status()).hasRecovery).toBe(true);
    expect((await b.vault_status()).corrupt).toBe(false);
    await expectCode(b.create_vault('x', true), 'VAULT_EXISTS');

    const unlocked = await b.unlock_password('secret');
    expect(unlocked.doc.tabs).toEqual([]);
    expect(unlocked.hasRecovery).toBe(true);
    expect(unlocked.generation).toBe(1);
    expect(unlocked.vaultId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('create_vault(withRecovery=false) returns null key and hasRecovery false', async () => {
    const b = createMockBridge();
    const created = await b.create_vault('secret', false);
    expect(created.recoveryKey).toBeNull();
    expect((await b.vault_status()).hasRecovery).toBe(false);
    const unlocked = await b.unlock_password('secret');
    expect(unlocked.hasRecovery).toBe(false);
    await expectCode(b.unlock_recovery(''), 'RECOVERY_KEY_MISSING');
  });

  it('unlock_password wrong password → WRONG_PASSWORD; corrupt header → CORRUPT_FILE', async () => {
    const good = createMockBridge({ exists: true, password: 'secret' });
    await expectCode(good.unlock_password('wrong'), 'WRONG_PASSWORD');
    expect((await good.unlock_password('secret')).hasRecovery).toBe(false);

    const corrupt = createMockBridge({ exists: true, password: 'secret', corrupt: true });
    const st = await corrupt.vault_status();
    expect(st.corrupt).toBe(true);
    expect(st.hasRecovery).toBeNull();
    await expectCode(corrupt.unlock_password('secret'), 'CORRUPT_FILE');
    await expectCode(corrupt.unlock_password('wrong'), 'CORRUPT_FILE');
  });

  it('save_vault requires an unlocked vault, keeps generation, backs up old main, stamps updatedAt', async () => {
    const b = createMockBridge({ exists: true, password: 'secret', doc: mkDoc('v1') });
    await expectCode(b.save_vault(mkDoc('nope')), 'LOCKED');
    await b.unlock_password('secret');
    const res = await b.save_vault(mkDoc('v2'));
    expect(res.generation).toBe(1);
    expect(res.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const st = await b.vault_status();
    expect(st.backups).toBe(1);
    const unlocked = await b.lock_vault().then(() => b.unlock_password('secret'));
    expect(unlocked.doc.tabs[0].lines[0].text).toBe('v2');
    expect(unlocked.doc.updatedAt).toBe(res.updatedAt);
    const backups = await b.list_backups();
    expect(backups).toHaveLength(1);
    expect(backups[0].corrupt).toBe(false);
  });

  it('keeps at most 2 rolling backups', async () => {
    const b = createMockBridge({ exists: true, password: 'secret', doc: mkDoc('v0') });
    await b.unlock_password('secret');
    for (let i = 1; i <= 12; i++) await b.save_vault(mkDoc(`v${i}`));
    expect((await b.list_backups())).toHaveLength(2);
  });
});

describe('MockBridge — recovery key errors and rotation', () => {
  it('unlock_recovery verifies only (no session) and maps errors in contract priority', async () => {
    const b = createMockBridge({ exists: true, password: 'secret', recoveryKey: KEY_A, doc: mkDoc('d') });
    const step = await b.unlock_recovery(KEY_A.toLowerCase());
    expect(step.doc.tabs[0].lines[0].text).toBe('d');
    expect(step.hasRecovery).toBe(true);
    expect(step.generation).toBe(1);
    // No session was created by unlock_recovery.
    await expectCode(b.save_vault(mkDoc('x')), 'LOCKED');

    await expectCode(b.unlock_recovery(''), 'RECOVERY_KEY_EMPTY');
    await expectCode(b.unlock_recovery('   '), 'RECOVERY_KEY_EMPTY');
    await expectCode(b.unlock_recovery('not-a-key'), 'RECOVERY_KEY_INVALID');
    await expectCode(b.unlock_recovery(KEY_B), 'RECOVERY_KEY_INCORRECT');
  });

  it('missing recovery slot wins over empty/bad input', async () => {
    const b = createMockBridge({ exists: true, password: 'secret' });
    await expectCode(b.unlock_recovery(''), 'RECOVERY_KEY_MISSING');
    await expectCode(b.unlock_recovery('garbage'), 'RECOVERY_KEY_MISSING');
    await expectCode(b.reset_with_recovery(KEY_A, 'new'), 'RECOVERY_KEY_MISSING');
  });

  it('new-password empty → INVALID_INPUT before reading file; corrupt header otherwise → CORRUPT_FILE', async () => {
    const missing = createMockBridge();
    await expectCode(missing.reset_with_recovery(KEY_A, ''), 'INVALID_INPUT');
    expect((await missing.vault_status()).exists).toBe(false);

    const corrupt = createMockBridge({ exists: true, password: 'secret', recoveryKey: KEY_A, corrupt: true });
    await expectCode(corrupt.reset_with_recovery(KEY_A, ''), 'INVALID_INPUT');
    await expectCode(corrupt.reset_with_recovery(KEY_A, 'new'), 'CORRUPT_FILE');
    await expectCode(corrupt.change_password('secret', ''), 'INVALID_INPUT');
    await expectCode(corrupt.change_password('secret', 'new'), 'CORRUPT_FILE');
  });

  it('reset_with_recovery rotates key/generation, invalidates old password & key, backs up old main', async () => {
    const b = createMockBridge({ exists: true, password: 'oldpw', recoveryKey: KEY_A, doc: mkDoc('d') });
    const res = await b.reset_with_recovery(KEY_A, 'newpw');
    expect(res.generation).toBe(2);
    expect(res.newRecoveryKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(res.newRecoveryKey).not.toBe(KEY_A);
    expect(res.kdf.inRange).toBe(true);
    const oldKeyWord = '0123456789ABCDEFGHJKMNMT';
    expect(res.newRecoveryKey.replace(/-/g, '')).not.toBe(oldKeyWord);
    expect((await b.list_backups())).toHaveLength(1);

    await b.lock_vault();
    await expectCode(b.unlock_password('oldpw'), 'WRONG_PASSWORD');
    await expectCode(b.unlock_recovery(KEY_A), 'RECOVERY_KEY_INCORRECT');
    expect((await b.unlock_recovery(res.newRecoveryKey)).hasRecovery).toBe(true);
    expect((await b.unlock_password('newpw')).generation).toBe(2);
  });

  it('regenerate/generate prepare is two-phase; change_password stays one-step and keeps invariants', async () => {
    const b = createMockBridge({ exists: true, password: 'pw', recoveryKey: KEY_A });
    await expectCode(b.change_password('pw', ''), 'INVALID_INPUT');
    await expectCode(b.change_password('bad', 'new'), 'WRONG_PASSWORD');
    const r1 = await b.change_password('pw', 'pw2');
    expect(r1.generation).toBe(2);
    await b.lock_vault();
    await expectCode(b.unlock_password('pw'), 'WRONG_PASSWORD');
    expect((await b.unlock_password('pw2')).generation).toBe(2);

    await expectCode(b.regenerate_recovery_key('bad'), 'WRONG_PASSWORD');
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.generation).toBe(2);
    const p2 = await b.regenerate_recovery_key('pw2');
    expect(p2.hasRecovery).toBe(true);
    expect(p2.rotationId).toMatch(/^[0-9a-f]{32}$/);
    expect(p2.newRecoveryKey).not.toBe(r1.newRecoveryKey);
    expect(b.state.generation).toBe(2);
    expect(b.state.rotationPending).toBe(true);
    expect((await b.unlock_recovery(r1.newRecoveryKey)).hasRecovery).toBe(true);
    // prepare alone does not invalidate the old key.
    const c2 = await b.commit_recovery_rotation(p2.rotationId);
    expect(c2).toEqual({ generation: 3, hasRecovery: true });
    await expectCode(b.unlock_recovery(r1.newRecoveryKey), 'RECOVERY_KEY_INCORRECT');
    expect((await b.unlock_recovery(p2.newRecoveryKey)).generation).toBe(3);

    const p3 = await b.generate_recovery_key('pw2');
    expect(b.state.generation).toBe(3);
    expect((await b.commit_recovery_rotation(p3.rotationId)).generation).toBe(4);
    await expectCode(b.generate_recovery_key('bad'), 'WRONG_PASSWORD');
    expect(b.state.rotationPending).toBe(false);
  });
});

describe('MockBridge — corrupt / tmpResidual / backup restore (D-043)', () => {
  const backupDoc = mkDoc('from-backup');
  const backupSeed = {
    timestamp: '2026-12-01T10:00:00.000Z',
    size: 2048,
    doc: backupDoc,
    password: 'backup-pw',
    recoveryKey: KEY_B,
    generation: 3,
    vaultId: 'vault-backup',
  };

  it('vault_status seeds tmpResidual and corrupt independently', async () => {
    const c = createMockBridge({ exists: true, corrupt: true, tmpResidual: true, backups: [backupSeed] });
    const st = await c.vault_status();
    expect(st.exists).toBe(true);
    expect(st.corrupt).toBe(true);
    expect(st.tmpResidual).toBe(true);
    expect(st.backups).toBe(1);
    expect(st.hasRecovery).toBeNull();
    expect(st.path).toContain('vault.xinlock');

    const t = createMockBridge({ exists: true, tmpResidual: true, password: 'pw' });
    expect((await t.vault_status()).tmpResidual).toBe(true);
    expect((await t.vault_status()).corrupt).toBe(false);
  });

  it('restore_backup verifies the backup credential, rejects wrong credentials without touching main', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'current-pw',
      doc: mkDoc('current'),
      corrupt: true,
      backups: [backupSeed],
    });
    await expectCode(b.restore_backup('', { kind: 'password', value: 'backup-pw' }), 'NOT_FOUND');
    await expectCode(b.restore_backup('../vault.xinlock', { kind: 'password', value: 'backup-pw' }), 'NOT_FOUND');
    await expectCode(b.restore_backup('missing.xinlock', { kind: 'password', value: 'backup-pw' }), 'NOT_FOUND');

    const name = (await b.list_backups())[0].name;
    await expectCode(
      b.restore_backup(name, { kind: 'nope' as 'password', value: 'x' }),
      'INVALID_INPUT',
    );
    await expectCode(b.restore_backup(name, { kind: 'password', value: 'wrong' }), 'WRONG_PASSWORD');
    await expectCode(b.restore_backup(name, { kind: 'recovery', value: KEY_A }), 'RECOVERY_KEY_INCORRECT');
    // Main state untouched after failed attempts.
    expect(b.state.corrupt).toBe(true);
    expect(b.state.doc?.tabs[0].lines[0].text).toBe('current');
    expect(b.state.backups).toHaveLength(1);
  });

  it('restore_backup with backup password leaves current main in backups and restores backup doc/creds', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'current-pw',
      doc: mkDoc('current'),
      corrupt: true,
      tmpResidual: true,
      backups: [backupSeed],
    });
    const name = (await b.list_backups())[0].name;
    const res = await b.restore_backup(name, { kind: 'password', value: 'backup-pw' });
    expect(res.doc.tabs[0].lines[0].text).toBe('from-backup');
    expect(res.hasRecovery).toBe(true);
    expect(res.generation).toBe(3);
    expect(res.vaultId).toBe('vault-backup');
    const st = await b.vault_status();
    expect(st.corrupt).toBe(false);
    expect(st.tmpResidual).toBe(false);
    expect(st.exists).toBe(true);
    // Source backup kept; current old main added.
    expect(st.backups).toBe(2);
    const list = await b.list_backups();
    expect(list.some((x) => x.corrupt)).toBe(true);
    expect(list.some((x) => !x.corrupt && x.name === name)).toBe(true);
    // Old current password no longer opens vault; backup password does.
    await expectCode(b.unlock_password('current-pw'), 'WRONG_PASSWORD');
    expect((await b.unlock_password('backup-pw')).generation).toBe(3);
  });

  it('restore_backup accepts a recovery-key credential; corrupt backup → CORRUPT_FILE', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'current-pw',
      doc: mkDoc('current'),
      corrupt: true,
      backups: [
        { timestamp: '2026-12-02T10:00:00.000Z', corrupt: true, size: 10 },
        { ...backupSeed, timestamp: '2026-12-01T10:00:00.000Z' },
      ],
    });
    const list = await b.list_backups();
    expect(list).toHaveLength(2);
    expect(list[0].corrupt).toBe(true);
    expect(list[0].generation).toBeNull();
    expect(list[0].hasRecovery).toBeNull();
    await expectCode(b.restore_backup(list[0].name, { kind: 'password', value: 'x' }), 'CORRUPT_FILE');

    const ok = await b.restore_backup(list[1].name, { kind: 'recovery', value: KEY_B });
    expect(ok.doc.tabs[0].lines[0].text).toBe('from-backup');
    expect(b.state.recoveryKey).toBe('ZZZZZZZZZZZZZZZZZZZZZZWB');
    expect(b.state.password).toBe('backup-pw');
  });

  it('get_config returns defaults/recovered; set_config normalizes and keeps disk window state', async () => {
    const b = createMockBridge({
      exists: true,
      config: { theme: 'ye', tone: 'dark', autoLock: 15, window: { x: 1, y: 2, width: 800, height: 600 } },
      configRecovered: true,
    });
    const got = await b.get_config();
    expect(got.config.theme).toBe('ye');
    expect(got.recovered).toBe(true);
    const saved = await b.set_config({ ...got.config, theme: 'xuan', tone: 'light', window: { x: 99, y: 99, width: 1, height: 1 } });
    expect(saved.config.theme).toBe('xuan');
    expect(saved.config.tone).toBe('light');
    expect(saved.config.window).toEqual({ x: 1, y: 2, width: 800, height: 600 });
    expect(saved.recovered).toBe(false);
    expect((await b.get_config()).recovered).toBe(false);
  });
});
