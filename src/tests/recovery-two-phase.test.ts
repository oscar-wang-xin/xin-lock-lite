import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import RecoveryModal from '../src/ui/settings/RecoveryModal.vue';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { setLang } from '../src/i18n/index.ts';
import {
  BridgeError,
  createMockBridge,
  resetMockBridge,
  type MockSeed,
  type VaultDoc,
} from '../src/bridge.ts';
import * as session from '../src/editor/session.ts';
import { hideToast, toastState } from '../src/features/ui/toast.ts';
import {
  authState,
  boot,
  resetAuthForTests,
  unlockWithPassword,
} from '../src/features/auth/store.ts';
import { KDF_FALLBACK_NOTICE } from '../src/features/auth/kdf.ts';
import {
  AUTOSAVE_DEBOUNCE_MS,
  holdSavesForRotation,
  isRotationHoldActive,
  noteRotationCommitted,
  releaseSavesForRotation,
  resetSaveControllerForTests,
  retrySave,
  saveNow,
  saveState,
  setSaveDebounceMsForTests,
} from '../src/features/save/controller.ts';
import { resetSaveGuardForTests } from '../src/features/save/guard.ts';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
const KEY_A_NORM = '0123456789ABCDEFGHJKMNMT';
const ROTATION_RETRY_HINT = '账册已保存或有变化，恢复密钥尚未更换，请重新验证主密码';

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

let wrapper: VueWrapper | null = null;

async function startApp(text = 'base', extra: MockSeed = {}) {
  const mock = resetMockBridge({
    exists: true,
    password: 'master',
    recoveryKey: KEY_A,
    doc: mkDoc(text),
    ...extra,
  });
  await boot();
  expect(authState.screen).toBe('unlock');
  const res = await unlockWithPassword('master');
  expect(res).toEqual({ ok: true });
  expect(authState.screen).toBe('app');
  return mock;
}

async function mountModal(mode: 'generate' | 'regenerate' = 'regenerate') {
  wrapper = mount(RecoveryModal, { props: { mode }, attachTo: document.body });
  await nextTick();
  await nextTick();
}

async function submitPassword(pw = 'master'): Promise<void> {
  await wrapper!.find('#m-recpw').setValue(pw);
  await wrapper!.find('#m-recsubmit').trigger('click');
  await flushPromises();
  await nextTick();
  await nextTick();
}

async function acknowledgeAndCommit(): Promise<void> {
  await wrapper!.find('#m-recack').setValue(true);
  await wrapper!.find('#m-recok').trigger('click');
  await flushPromises();
  await nextTick();
  await nextTick();
}

function displayedKey(): string {
  return wrapper!.find('#m-reckey').text().trim();
}

function mockHooks(): any {
  return (window as unknown as { __xinlock_lite?: { mock?: any } }).__xinlock_lite?.mock;
}

beforeEach(() => {
  resetAuthForTests();
  resetMockBridge();
  resetSaveControllerForTests();
  resetSaveGuardForTests();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
  session.wipeSensitive();
  hideToast();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
  setSaveDebounceMsForTests(AUTOSAVE_DEBOUNCE_MS);
  resetSaveGuardForTests();
  resetSaveControllerForTests();
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
  hideToast();
});

describe('D-048 MockBridge two-phase recovery-key rotation', () => {
  it('prepare returns rotation metadata without mutating old key/generation; commit switches atomically', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'pw',
      recoveryKey: KEY_A,
      doc: mkDoc('base'),
    });
    await expect(b.generate_recovery_key('pw')).rejects.toMatchObject({ code: 'LOCKED' });
    await b.unlock_password('pw');
    const gen0 = b.state.generation;
    const backups0 = b.state.backups.length;

    const p = await b.regenerate_recovery_key('pw');
    expect(p.rotationId).toMatch(/^[0-9a-f]{32}$/);
    expect(p.newRecoveryKey).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(p.hasRecovery).toBe(true);
    expect(p.kdf).toEqual({ alg: 'argon2id', mKib: 131072, t: 3, p: 1, inRange: true });
    expect(b.state.generation).toBe(gen0);
    expect(b.state.backups).toHaveLength(backups0);
    expect(b.state.recoveryKey).toBe(KEY_A_NORM);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(p.newRecoveryKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });

    // A newer prepare discards the old pending; a mismatched commit clears pending too.
    const p2 = await b.regenerate_recovery_key('pw');
    expect(p2.newRecoveryKey).not.toBe(p.newRecoveryKey);
    await expect(b.commit_recovery_rotation(p.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_NOT_FOUND',
    });
    expect(b.state.rotationPending).toBe(false);
    await expect(b.commit_recovery_rotation(p2.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_NOT_FOUND',
    });

    const p3 = await b.generate_recovery_key('pw');
    const committed = await b.commit_recovery_rotation(p3.rotationId);
    expect(committed).toEqual({ generation: gen0 + 1, hasRecovery: true });
    expect(b.state.generation).toBe(gen0 + 1);
    expect(b.state.rotationPending).toBe(false);
    expect((await b.vault_status()).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(KEY_A)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });
    expect((await b.unlock_recovery(p3.newRecoveryKey)).generation).toBe(gen0 + 1);
  });

  it('cancel is idempotent, writes nothing, and keeps the old key valid', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'pw',
      recoveryKey: KEY_A,
      doc: mkDoc('base'),
    });
    await b.unlock_password('pw');
    const gen0 = b.state.generation;
    const backups0 = b.state.backups.length;
    const p = await b.regenerate_recovery_key('pw');

    await b.cancel_recovery_rotation(p.rotationId);
    await b.cancel_recovery_rotation('unknown-id');
    await b.cancel_recovery_rotation(p.rotationId);

    expect(b.state.rotationCancelCalls).toBe(3);
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.generation).toBe(gen0);
    expect(b.state.backups).toHaveLength(backups0);
    expect(b.state.recoveryKey).toBe(KEY_A_NORM);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(p.newRecoveryKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });
    await expect(b.commit_recovery_rotation(p.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_NOT_FOUND',
    });
  });

  it('generate on an unset vault: prepare/cancel keeps hasRecovery false; commit sets it true', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'pw',
      recoveryKey: null,
      doc: mkDoc('base'),
    });
    await b.unlock_password('pw');
    expect((await b.vault_status()).hasRecovery).toBe(false);
    const gen0 = b.state.generation;

    const p = await b.generate_recovery_key('pw');
    expect(p.hasRecovery).toBe(true);
    expect(b.state.recoveryKey).toBeNull();
    expect(b.state.generation).toBe(gen0);
    expect((await b.vault_status()).hasRecovery).toBe(false);
    await expect(b.unlock_recovery(p.newRecoveryKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_MISSING',
    });
    await b.cancel_recovery_rotation(p.rotationId);
    expect(b.state.recoveryKey).toBeNull();
    expect((await b.vault_status()).hasRecovery).toBe(false);
    expect(b.state.generation).toBe(gen0);

    const p2 = await b.generate_recovery_key('pw');
    const committed = await b.commit_recovery_rotation(p2.rotationId);
    expect(committed).toEqual({ generation: gen0 + 1, hasRecovery: true });
    expect(b.state.recoveryKey).not.toBeNull();
    expect((await b.vault_status()).hasRecovery).toBe(true);
    expect((await b.unlock_recovery(p2.newRecoveryKey)).hasRecovery).toBe(true);
  });

  it('wrong password creates no pending and keeps the old key; save/lock/change_password invalidate pending', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'pw',
      recoveryKey: KEY_A,
      doc: mkDoc('base'),
    });
    await b.unlock_password('pw');
    const gen0 = b.state.generation;
    await expect(b.generate_recovery_key('bad')).rejects.toMatchObject({ code: 'WRONG_PASSWORD' });
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.rotationCancelCalls).toBe(0);
    expect(b.state.recoveryKey).toBe(KEY_A_NORM);
    expect(b.state.generation).toBe(gen0);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);

    const p1 = await b.regenerate_recovery_key('pw');
    await b.save_vault(mkDoc('saved'));
    expect(b.state.rotationPending).toBe(false);
    await expect(b.commit_recovery_rotation(p1.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_NOT_FOUND',
    });
    expect(b.state.generation).toBe(gen0);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);

    const p2 = await b.regenerate_recovery_key('pw');
    await b.lock_vault();
    expect(b.state.rotationPending).toBe(false);
    await expect(b.commit_recovery_rotation(p2.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_NOT_FOUND',
    });

    await b.unlock_password('pw');
    const p3 = await b.regenerate_recovery_key('pw');
    await b.change_password('pw', 'pw2');
    expect(b.state.rotationPending).toBe(false);
    await expect(b.commit_recovery_rotation(p3.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_NOT_FOUND',
    });
  });

  it('commit returns ROTATION_INVALID when the document changed or the 10-minute TTL elapsed', async () => {
    const b = createMockBridge({
      exists: true,
      password: 'pw',
      recoveryKey: KEY_A,
      doc: mkDoc('base'),
    });
    await b.unlock_password('pw');
    const p = await b.regenerate_recovery_key('pw');
    b.state.doc!.tabs[0].lines![0]!.text = 'changed outside';
    await expect(b.commit_recovery_rotation(p.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_INVALID',
    });
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.generation).toBe(1);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const b2 = createMockBridge({
      exists: true,
      password: 'pw',
      recoveryKey: KEY_A,
      doc: mkDoc('base'),
    });
    await b2.unlock_password('pw');
    const p2 = await b2.regenerate_recovery_key('pw');
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await expect(b2.commit_recovery_rotation(p2.rotationId)).rejects.toMatchObject({
      code: 'ROTATION_INVALID',
    });
    expect(b2.state.rotationPending).toBe(false);
    expect((await b2.vault_status()).hasRecovery).toBe(true);
    expect((await b2.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
  });
});

describe('D-048 RecoveryModal two-phase flow', () => {
  it('regenerate: shows new key with old-still-valid warning; cancel keeps old key and does not emit completed', async () => {
    const b = await startApp('base');
    const gen0 = b.state.generation;
    const backups0 = b.state.backups.length;
    await mountModal('regenerate');
    await submitPassword();

    expect(wrapper!.find('.recovery-key-modal').exists()).toBe(true);
    expect(wrapper!.find('.recovery-key-modal h2').text()).toBe('新的恢复密钥');
    const text = wrapper!.find('.recovery-key-modal').text();
    expect(text).toContain('新恢复密钥尚未生效，旧恢复密钥仍然有效');
    expect(text).toContain('旧密钥立即失效');
    expect(text).toContain('只显示这一次');
    const newKey = displayedKey();
    expect(newKey).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(saveState.paused).toBe(true);
    expect(isRotationHoldActive()).toBe(true);
    expect(b.state.rotationPending).toBe(true);
    expect(b.state.generation).toBe(gen0);
    expect(b.state.backups).toHaveLength(backups0);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(newKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });

    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();
    expect(wrapper!.emitted('completed')).toBeUndefined();
    expect(wrapper!.emitted('close')).toHaveLength(1);
    expect(b.state.rotationCancelCalls).toBe(1);
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.generation).toBe(gen0);
    expect(b.state.backups).toHaveLength(backups0);
    expect(authState.hasRecovery).toBe(true);
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(newKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });
  });

  it('regenerate: commit invalidates the old key, increments generation, emits completed, and resets save status', async () => {
    const b = await startApp('base');
    const gen0 = b.state.generation;
    const saves0 = b.state.saveCalls;
    await mountModal('regenerate');
    await submitPassword();
    const newKey = displayedKey();
    await acknowledgeAndCommit();

    expect(wrapper!.emitted('completed')).toEqual([['regenerate']]);
    expect(b.state.rotationCommitCalls).toBe(1);
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.rotationCancelCalls).toBe(0);
    expect(b.state.generation).toBe(gen0 + 1);
    expect(b.state.saveCalls).toBe(saves0);
    expect(authState.hasRecovery).toBe(true);
    expect(saveState.status).toBe('saved');
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect(saveState.lastSavedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(saveState.unsavedCount).toBe(0);
    expect(saveState.lastError).toBe('');
    expect(session.isDirty()).toBe(false);
    await expect(b.unlock_recovery(KEY_A)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });
    expect((await b.unlock_recovery(newKey)).generation).toBe(gen0 + 1);
  });

  it('unset vault: cancel keeps hasRecovery false; a second generate + commit sets it true', async () => {
    const b = await startApp('base', { recoveryKey: null });
    const gen0 = b.state.generation;
    expect(authState.hasRecovery).toBe(false);
    await mountModal('generate');
    await submitPassword();

    expect(wrapper!.find('.recovery-key-modal h2').text()).toBe('恢复密钥已生成');
    expect(wrapper!.find('.recovery-key-modal').text()).toContain('新恢复密钥尚未生效');
    expect(authState.hasRecovery).toBe(false);
    expect(b.state.recoveryKey).toBeNull();
    expect((await b.vault_status()).hasRecovery).toBe(false);
    expect(b.state.generation).toBe(gen0);

    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();
    expect(wrapper!.emitted('completed')).toBeUndefined();
    expect(wrapper!.emitted('close')).toHaveLength(1);
    expect(authState.hasRecovery).toBe(false);
    expect(b.state.recoveryKey).toBeNull();
    expect((await b.vault_status()).hasRecovery).toBe(false);
    expect(b.state.generation).toBe(gen0);
    expect(b.state.rotationPending).toBe(false);

    wrapper!.unmount();
    wrapper = null;
    await mountModal('generate');
    await submitPassword();
    const newKey = displayedKey();
    await acknowledgeAndCommit();
    expect(wrapper!.emitted('completed')).toEqual([['generate']]);
    expect(authState.hasRecovery).toBe(true);
    expect(b.state.recoveryKey).not.toBeNull();
    expect((await b.vault_status()).hasRecovery).toBe(true);
    expect(b.state.generation).toBe(gen0 + 1);
    expect((await b.unlock_recovery(newKey)).generation).toBe(gen0 + 1);
  });

  it('flush before prepare, pause saves while displaying, block saveNow/retry, and resume autosave on cancel', async () => {
    vi.useFakeTimers();
    const b = await startApp('base');
    session.setDoc(mkDoc('dirty-before-prepare'), { clean: false });
    expect(session.isDirty()).toBe(true);
    expect(saveState.status).toBe('dirty');
    await mountModal('regenerate');
    await submitPassword();

    expect(b.state.saveCalls).toBe(1);
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
    expect(saveState.paused).toBe(true);
    expect(isRotationHoldActive()).toBe(true);
    expect(wrapper!.find('.recovery-key-modal').exists()).toBe(true);

    // Edits / timers / explicit non-forced saves while the new key is displayed do nothing.
    session.setDoc(mkDoc('dirty-during-display'), { clean: false });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS + 100);
    await flushPromises();
    expect(b.state.saveCalls).toBe(1);
    await expect(saveNow()).resolves.toEqual({ ok: true, skipped: true });
    await expect(retrySave()).resolves.toEqual({ ok: true, skipped: true });
    expect(b.state.saveCalls).toBe(1);

    // Cancel releases the hold and resumes autosave for the dirty document.
    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS + 100);
    await flushPromises();
    expect(b.state.saveCalls).toBe(2);
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
  });

  it('noteRotationCommitted resets to saved without saving again', async () => {
    const b = await startApp('base');
    session.setDoc(mkDoc('dirty'), { clean: false });
    await mountModal('regenerate');
    await submitPassword();
    expect(b.state.saveCalls).toBe(1);
    expect(saveState.paused).toBe(true);
    await acknowledgeAndCommit();
    expect(wrapper!.emitted('completed')).toEqual([['regenerate']]);
    expect(b.state.saveCalls).toBe(1);
    expect(saveState.status).toBe('saved');
    expect(saveState.lastSavedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect(session.isDirty()).toBe(false);

    // edits made while the key was displayed are NOT marked saved by commit;
    // the hold keeps them dirty, and releasing the hold schedules a fresh save.
    holdSavesForRotation();
    session.setDoc(mkDoc('changed-after-display'), { clean: false });
    noteRotationCommitted();
    expect(saveState.status).toBe('dirty');
    expect(session.isDirty()).toBe(true);
    expect(saveState.unsavedCount).toBeGreaterThan(0);
    expect(b.state.saveCalls).toBe(1);
    releaseSavesForRotation();
    await new Promise((resolve) => setTimeout(resolve, AUTOSAVE_DEBOUNCE_MS + 150));
    await flushPromises();
    expect(b.state.saveCalls).toBe(2);
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
    expect(saveState.unsavedCount).toBe(0);
  });

  it('commit ROTATION_NOT_FOUND after save_vault shows retry hint, returns to password, old key valid, re-verify succeeds', async () => {
    const b = await startApp('base');
    const gen0 = b.state.generation;
    await mountModal('regenerate');
    await submitPassword();
    const firstKey = displayedKey();
    expect(b.state.rotationPending).toBe(true);

    // A save_vault between prepare and commit invalidates the pending rotation.
    await b.save_vault(session.getDoc());
    expect(b.state.rotationPending).toBe(false);

    await acknowledgeAndCommit();
    expect(wrapper!.emitted('completed')).toBeUndefined();
    expect(wrapper!.find('.recovery-password-modal').exists()).toBe(true);
    expect(wrapper!.find('#m-recerr').text()).toBe(ROTATION_RETRY_HINT);
    expect((wrapper!.find('#m-recpw').element as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(wrapper!.find('#m-recpw').element);
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect(b.state.rotationCommitCalls).toBe(1);
    expect(b.state.generation).toBe(gen0);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(firstKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });

    // Re-verify with the master password: a fresh prepare gets a new rotation id/key.
    await submitPassword();
    expect(wrapper!.find('.recovery-key-modal').exists()).toBe(true);
    const secondKey = displayedKey();
    expect(secondKey).not.toBe(firstKey);
    await acknowledgeAndCommit();
    expect(wrapper!.emitted('completed')).toEqual([['regenerate']]);
    expect(b.state.rotationCommitCalls).toBe(2);
    expect(b.state.generation).toBe(gen0 + 1);
    await expect(b.unlock_recovery(KEY_A)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });
    expect((await b.unlock_recovery(secondKey)).generation).toBe(gen0 + 1);
  });

  it('commit ROTATION_INVALID (mock tamper hook) returns to password with retry hint and keeps old key valid', async () => {
    const b = await startApp('base');
    const gen0 = b.state.generation;
    await mountModal('regenerate');
    await submitPassword();
    const newKey = displayedKey();
    expect(mockHooks().tamperRotation()).toBe(true);

    await acknowledgeAndCommit();
    expect(wrapper!.find('.recovery-password-modal').exists()).toBe(true);
    expect(wrapper!.find('#m-recerr').text()).toBe(ROTATION_RETRY_HINT);
    expect(document.activeElement).toBe(wrapper!.find('#m-recpw').element);
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.generation).toBe(gen0);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(newKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });

    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();
    expect(wrapper!.emitted('close')).toHaveLength(1);
    expect(b.state.rotationCancelCalls).toBe(0);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
  });

  it('wrong master password stays on the password step, creates no pending, and does not cancel', async () => {
    const b = await startApp('base');
    const gen0 = b.state.generation;
    await mountModal('regenerate');
    await submitPassword('bad');

    expect(wrapper!.find('.recovery-password-modal').exists()).toBe(true);
    expect(wrapper!.find('#m-recerr').text()).toBe('主密码不正确');
    expect((wrapper!.find('#m-recpw').element as HTMLInputElement).value).toBe('bad');
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.rotationCancelCalls).toBe(0);
    expect(b.state.generation).toBe(gen0);
    expect(b.state.recoveryKey).toBe(KEY_A_NORM);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    expect(authState.hasRecovery).toBe(true);

    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();
    expect(wrapper!.emitted('close')).toHaveLength(1);
    expect(b.state.rotationCancelCalls).toBe(0);
  });

  it('kdf.inRange=false shows the W6 fallback toast on prepare while the old key stays valid', async () => {
    const b = await startApp('base', { kdfInRange: false });
    await mountModal('regenerate');
    await submitPassword();
    expect(wrapper!.find('.recovery-key-modal').exists()).toBe(true);
    expect(wrapper!.find('.recovery-key-modal').text()).toContain('旧恢复密钥仍然有效');
    expect(toastState.text).toBe(KDF_FALLBACK_NOTICE);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);

    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();
    expect(b.state.rotationPending).toBe(false);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
  });

  it('commit LOCKED/IO errors also return to the password step and release the hold', async () => {
    const b = await startApp('base');
    await mountModal('regenerate');
    await submitPassword();
    expect(wrapper!.find('.recovery-key-modal').exists()).toBe(true);
    vi.spyOn(b, 'commit_recovery_rotation').mockRejectedValueOnce(new BridgeError('LOCKED'));
    await acknowledgeAndCommit();

    expect(wrapper!.find('.recovery-password-modal').exists()).toBe(true);
    expect(wrapper!.find('#m-recerr').text()).toBe('账册尚未解锁');
    expect(document.activeElement).toBe(wrapper!.find('#m-recpw').element);
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect(authState.hasRecovery).toBe(true);
  });

  it('unmount during the key step best-effort cancels pending and releases the hold', async () => {
    const b = await startApp('base');
    const gen0 = b.state.generation;
    await mountModal('regenerate');
    await submitPassword();
    const newKey = displayedKey();
    expect(saveState.paused).toBe(true);

    wrapper!.unmount();
    wrapper = null;
    await flushPromises();

    expect(b.state.rotationCancelCalls).toBe(1);
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.generation).toBe(gen0);
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(newKey)).rejects.toMatchObject({
      code: 'RECOVERY_KEY_INCORRECT',
    });
  });

  it('cancel_recovery_rotation failure does not block closing or releasing the hold', async () => {
    const b = await startApp('base');
    await mountModal('regenerate');
    await submitPassword();
    expect(wrapper!.find('.recovery-key-modal').exists()).toBe(true);
    vi.spyOn(b, 'cancel_recovery_rotation').mockRejectedValueOnce(new BridgeError('IO'));
    await wrapper!.find('#btn-recovery-cancel').trigger('click');
    await flushPromises();

    expect(wrapper!.emitted('close')).toHaveLength(1);
    expect(wrapper!.emitted('completed')).toBeUndefined();
    expect(saveState.paused).toBe(false);
    expect(isRotationHoldActive()).toBe(false);
  });
});
