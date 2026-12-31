import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import AuthModal from '../src/ui/auth/AuthModal.vue';
import CorruptRestoreScreen from '../src/ui/auth/CorruptRestoreScreen.vue';
import BackupRestoreModal from '../src/ui/settings/BackupRestoreModal.vue';
import RecoveryModal from '../src/ui/settings/RecoveryModal.vue';
import {
  BridgeError,
  bridge,
  getActiveBridge,
  readStoredMockLockGuard,
  resetMockBridge,
  type MockSeed,
} from '../src/bridge.ts';
import { authState, boot, resetAuthForTests } from '../src/features/auth/store.ts';
import { setLang } from '../src/i18n/index.ts';
import type { VaultDoc } from '../src/editor/doc.ts';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
const BACKUP_NAME = 'vault-20260101-000000-000.xinlock';
const T = 1_000_000;

function mkDoc(text: string): VaultDoc {
  return {
    schema: 1,
    tabs: [{ id: 't1', name: '记事本 1', order: 0, lines: [{ id: 'l1', kind: 'text', text }] }],
    activeTabId: 't1',
    updatedAt: '2026-01-01T00:00:00Z',
    customQuick: [],
  };
}

function seed(extra: Partial<MockSeed> = {}): MockSeed {
  return {
    exists: true,
    password: 'pw',
    recoveryKey: KEY_A,
    generation: 2,
    doc: mkDoc('current'),
    lockClockMs: T,
    lockGuard: { fails: 4, cooldownUntilMs: 0, cooldownSec: 0, lastFailAtMs: 0 },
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
    ...extra,
  };
}

const wrappers: VueWrapper[] = [];
function track(w: VueWrapper): VueWrapper {
  wrappers.push(w);
  return w;
}

afterEach(() => {
  while (wrappers.length) wrappers.pop()!.unmount();
  document.body.innerHTML = '';
  resetAuthForTests();
  setLang('zh');
});

describe('F-2 AuthModal confirmDisabled', () => {
  it('confirmDisabled disables only confirm; cancel/Esc/mask stay usable; busy blocks all', async () => {
    const w = track(
      mount(AuthModal, {
        props: {
          title: '确认从备份恢复？',
          confirmLabel: '确认恢复',
          cancelLabel: '取消',
          primary: true,
          confirmDisabled: true,
        },
        slots: { default: 'body' },
        attachTo: document.body,
      }),
    );
    const buttons = w.findAll('.m-actions button');
    expect(buttons[0].attributes('disabled')).toBeUndefined();
    expect(buttons[1].attributes('disabled')).toBeDefined();

    await buttons[0].trigger('click');
    expect(w.emitted('cancel')).toHaveLength(1);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(w.emitted('cancel')).toHaveLength(2);

    await w.find('.modal-mask').trigger('click');
    expect(w.emitted('cancel')).toHaveLength(3);

    await w.setProps({ confirmDisabled: false, busy: true });
    expect(w.findAll('.m-actions button').every((b) => b.attributes('disabled') !== undefined)).toBe(true);
    const before = w.emitted('cancel')!.length;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(w.emitted('cancel')).toHaveLength(before);
  });

  it('single mode also uses busy || confirmDisabled', async () => {
    const w = track(
      mount(AuthModal, {
        props: { title: 'T', single: true, confirmDisabled: true },
        attachTo: document.body,
      }),
    );
    expect(w.find('.m-actions button').attributes('disabled')).toBeDefined();
  });
});

describe('F-2 CorruptRestoreScreen cooldown interactions', () => {
  it('password cooldown: confirm disabled, countdown shown; Esc/mask/cancel close; switching to recovery hides countdown and restores successfully', async () => {
    resetMockBridge(seed({ corrupt: true }));
    resetAuthForTests();
    await boot();
    expect(authState.screen).toBe('corrupt');
    expect(authState.restoreSelected).toBe(BACKUP_NAME);

    const w = track(mount(CorruptRestoreScreen, { attachTo: document.body }));
    await nextTick();
    await w.find('#corrupt-restore').trigger('click');
    await nextTick();
    expect(w.find('.modal')).toBeTruthy();

    // 1–4 fails free; preset fails=4 → this wrong password triggers 15s cooldown.
    const pwInput = w.find('#restore-cred');
    await pwInput.setValue('wrong');
    const confirmBtn = w.find('.m-actions .btn-primary');
    expect(confirmBtn.attributes('disabled')).toBeUndefined();
    await confirmBtn.trigger('click');
    await flushPromises();
    await nextTick();

    expect(w.find('.auth-error').text()).toMatch(/秒后重试/);
    expect(w.find('#restore-cred').attributes('disabled')).toBeDefined();
    expect(w.find('.m-actions .btn-primary').attributes('disabled')).toBeDefined();
    // Cancel / Esc / mask are NOT blocked by cooldown.
    const cancelBtn = w.findAll('.m-actions button')[0];
    expect(cancelBtn.attributes('disabled')).toBeUndefined();

    // Esc closes the dialog while cooling.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await nextTick();
    expect(w.find('.modal').exists()).toBe(false);

    // Reopen: local countdown still applies to password branch.
    await w.find('#corrupt-restore').trigger('click');
    await nextTick();
    expect(w.find('.auth-error').text()).toMatch(/秒后重试/);
    expect(w.find('.m-actions .btn-primary').attributes('disabled')).toBeDefined();

    // Mask click also closes during cooldown.
    await w.find('.modal-mask').trigger('click');
    await nextTick();
    expect(w.find('.modal').exists()).toBe(false);

    // Reopen and switch to recovery: input/confirm enabled, password countdown hidden.
    await w.find('#corrupt-restore').trigger('click');
    await nextTick();
    const tabs = w.findAll('button[role="tab"]');
    expect(tabs).toHaveLength(2);
    await tabs[1].trigger('click');
    await nextTick();
    expect(w.find('#restore-cred').attributes('disabled')).toBeUndefined();
    expect(w.find('.m-actions .btn-primary').attributes('disabled')).toBeUndefined();
    expect(w.find('.auth-error').exists()).toBe(false);

    // Recovery submission is not blocked by password cooldown and clears guard on success.
    await w.find('#restore-cred').setValue(KEY_A);
    await w.find('.m-actions .btn-primary').trigger('click');
    await flushPromises();
    await nextTick();
    expect(authState.screen).toBe('unlock');
    expect(readStoredMockLockGuard()).toBeNull();
    expect(w.find('.modal').exists()).toBe(false);
  });

  it('switching recovery → password restores the pending password countdown', async () => {
    resetMockBridge(seed({ corrupt: true }));
    resetAuthForTests();
    await boot();
    const w = track(mount(CorruptRestoreScreen, { attachTo: document.body }));
    await nextTick();
    await w.find('#corrupt-restore').trigger('click');
    await nextTick();
    await w.find('#restore-cred').setValue('wrong');
    await w.find('.m-actions .btn-primary').trigger('click');
    await flushPromises();
    await nextTick();

    await w.findAll('button[role="tab"]')[1].trigger('click');
    await nextTick();
    expect(w.find('.auth-error').exists()).toBe(false);
    await w.findAll('button[role="tab"]')[0].trigger('click');
    await nextTick();
    expect(w.find('.auth-error').text()).toMatch(/秒后重试/);
    expect(w.find('.m-actions .btn-primary').attributes('disabled')).toBeDefined();
  });
});

describe('F-2 BackupRestoreModal cooldown interactions', () => {
  it('cancel stays enabled; switching to recovery hides countdown and restores immediately; guard cleared', async () => {
    resetMockBridge(seed());
    resetAuthForTests();
    await boot();
    authState.screen = 'app';
    const backups = await bridge.list_backups();
    expect(backups).toHaveLength(1);
    const w = track(mount(BackupRestoreModal, { props: { backup: backups[0] }, attachTo: document.body }));
    await w.find('#bk-restore-next').trigger('click');
    await nextTick();

    await w.find('#bk-cred').setValue('wrong');
    await w.find('#bk-cred-submit').trigger('click');
    await flushPromises();
    await nextTick();

    expect(w.find('#bk-cred-error').text()).toMatch(/秒后重试/);
    expect(w.find('#bk-cred').attributes('disabled')).toBeDefined();
    expect(w.find('#bk-cred-submit').attributes('disabled')).toBeDefined();
    expect(w.find('#bk-cred-cancel').attributes('disabled')).toBeUndefined();
    expect(w.find('#bk-cred-kind-recovery').attributes('disabled')).toBeUndefined();

    await w.find('#bk-cred-kind-recovery').setValue(true);
    await nextTick();
    expect(w.find('#bk-cred').attributes('disabled')).toBeUndefined();
    expect(w.find('#bk-cred-submit').attributes('disabled')).toBeUndefined();
    expect(w.find('#bk-cred-error').exists()).toBe(false);

    // Recovery credential succeeds even while password cooldown is active.
    await w.find('#bk-cred').setValue(KEY_A);
    await w.find('#bk-cred-submit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(w.emitted('restored')).toHaveLength(1);
    expect(readStoredMockLockGuard()).toBeNull();

    // Cancel while cooling closes the modal (separate mount).
    resetMockBridge(seed());
    resetAuthForTests();
    await boot();
    authState.screen = 'app';
    const backup = (await bridge.list_backups())[0];
    const w2 = track(mount(BackupRestoreModal, { props: { backup }, attachTo: document.body }));
    await w2.find('#bk-restore-next').trigger('click');
    await nextTick();
    await w2.find('#bk-cred').setValue('wrong');
    await w2.find('#bk-cred-submit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(w2.find('#bk-cred-cancel').attributes('disabled')).toBeUndefined();
    await w2.find('#bk-cred-cancel').trigger('click');
    expect(w2.emitted('close')).toHaveLength(1);
  });
});

describe('F-2 RecoveryModal cancel during password cooldown', () => {
  it('cancel button and Esc/mask stay usable while password prepare is cooling', async () => {
    resetMockBridge(seed());
    resetAuthForTests();
    await boot();
    await bridge.unlock_password('pw');
    authState.screen = 'app';
    // Mock prepare 不接 guard；注入真实后端的 TOO_MANY_ATTEMPTS 响应以锁定组件冷却交互。
    (getActiveBridge() as unknown as { generate_recovery_key: () => Promise<never> }).generate_recovery_key =
      async () => {
        throw new BridgeError('TOO_MANY_ATTEMPTS', '主密码不正确，请 15 秒后重试', { retryAfterSec: 15 });
      };
    const w = track(mount(RecoveryModal, { props: { mode: 'generate' }, attachTo: document.body }));
    await w.find('#m-recpw').setValue('wrong');
    await w.find('#m-recsubmit').trigger('click');
    await flushPromises();
    await nextTick();

    expect(w.find('#m-recerr').text()).toMatch(/秒后重试/);
    expect(w.find('#m-recpw').attributes('disabled')).toBeDefined();
    expect(w.find('#m-recsubmit').attributes('disabled')).toBeDefined();
    expect(w.find('#btn-recovery-cancel').attributes('disabled')).toBeUndefined();

    await w.find('#btn-recovery-cancel').trigger('click');
    expect(w.emitted('close')).toHaveLength(1);
  });
});
