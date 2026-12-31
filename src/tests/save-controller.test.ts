import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import App from '../src/App.vue';
import StatusBar from '../src/ui/StatusBar.vue';
import SaveFailureDialog from '../src/ui/SaveFailureDialog.vue';
import BackupRestoreModal from '../src/ui/settings/BackupRestoreModal.vue';
import RecoveryModal from '../src/ui/settings/RecoveryModal.vue';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { setLang } from '../src/i18n/index.ts';
import { resetMockBridge, type BackupInfo, type MockSeed, type VaultDoc } from '../src/bridge.ts';
import * as session from '../src/editor/session.ts';
import { toastState, hideToast } from '../src/features/ui/toast.ts';
import {
  authState,
  boot,
  getAutoLockTimer,
  lockNow,
  requestRecovery,
  resetAuthForTests,
  restoreBackupFromApp,
  submitFirstRun,
  submitNewPassword,
  submitRecoveryKey,
  unlockWithPassword,
} from '../src/features/auth/store.ts';
import { notifyKdfFallback, KDF_FALLBACK_NOTICE } from '../src/features/auth/kdf.ts';
import {
  AUTOSAVE_DEBOUNCE_MS,
  cancelPendingSavesForRestore,
  formatLocalTimeHms,
  hasUnsavedChanges,
  pauseAutoSave,
  resetSaveControllerForTests,
  resumeAutoSave,
  retrySave,
  saveNow,
  saveState,
  setSaveDebounceMsForTests,
} from '../src/features/save/controller.ts';
import {
  cancelSaveGuard,
  guardAskDiscard,
  guardBackFromDiscard,
  guardConfirmDiscard,
  guardRetrySave,
  requestProtectedClose,
  resetSaveGuardForTests,
  saveGuardState,
} from '../src/features/save/guard.ts';

const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';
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

function docText(): string {
  return session.getDoc().tabs[0]?.lines?.[0]?.text ?? '';
}

let wrapper: VueWrapper | null = null;

async function startApp(text = 'hello', extra: MockSeed = {}) {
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

describe('W6 save controller', () => {
  it('does not save on load; debounces 800ms and merges edits into one latest-only request', async () => {
    vi.useFakeTimers();
    const mock = await startApp('hello');
    expect(saveState.status).toBe('saved');
    expect(saveState.lastSavedAt).toBe('');

    // Freshly unlocked (clean doc): no autosave without edits.
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS + 500);
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveState.lastSavedAt).toBe('');

    session.setDoc(mkDoc('first'), { clean: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveState.status).toBe('dirty');

    session.setDoc(mkDoc('second'), { clean: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(mock.state.saveAttempts).toBe(0);

    await vi.advanceTimersByTimeAsync(300);
    expect(mock.state.saveAttempts).toBe(1);
    expect(mock.state.saveCalls).toBe(1);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('second');
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
    expect(saveState.saveCount).toBe(1);
    expect(saveState.saving).toBe(0);
    expect(saveState.lastSavedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    const stamped = mock.state.doc!.updatedAt;
    expect(saveState.lastSavedAt).toBe(formatLocalTimeHms(stamped));

    // No duplicate save while idle after success.
    await vi.advanceTimersByTimeAsync(3000);
    expect(mock.state.saveAttempts).toBe(1);
  });

  it('keeps only one save_vault in flight; edits during flight are merged and latest saved immediately after', async () => {
    vi.useFakeTimers();
    const mock = await startApp('hello');
    const calls: VaultDoc[] = [];
    const releases: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const original = mock.save_vault.bind(mock);
    vi.spyOn(mock, 'save_vault').mockImplementation((doc) => {
      calls.push(doc);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve, reject) => {
        releases.push(() => {
          inFlight -= 1;
          original(doc).then(resolve, reject);
        });
      });
    });

    session.setDoc(mkDoc('A'), { clean: false });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    expect(calls).toHaveLength(1);
    expect(inFlight).toBe(1);
    expect(saveState.status).toBe('saving');

    session.setDoc(mkDoc('B'), { clean: false });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS + 500);
    expect(calls).toHaveLength(1); // no queued second call while in flight

    releases[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(calls[1].tabs[0].lines[0].text).toBe('B');

    releases[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(maxInFlight).toBe(1);
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
    expect(saveState.saveCount).toBe(2);
    expect(saveState.saving).toBe(0);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('B');
  });

  it('failed save sets failed + error + toast, keeps memory doc, and retry recovers', async () => {
    vi.useFakeTimers();
    const mock = await startApp('hello');
    mock.state.failSave = true;

    session.setDoc(mkDoc('precious'), { clean: false });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);

    expect(saveState.status).toBe('failed');
    expect(saveState.lastError).toContain('模拟写入失败');
    expect(session.isDirty()).toBe(true);
    expect(docText()).toBe('precious');
    expect(hasUnsavedChanges()).toBe(true);
    expect(toastState.visible).toBe(true);
    expect(toastState.text).toBe('保存失败，请重试');
    expect(saveState.lastSavedAt).toBe('');
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('hello');

    mock.state.failSave = false;
    const res = await retrySave();
    expect(res.ok).toBe(true);
    expect(saveState.status).toBe('saved');
    expect(saveState.lastError).toBe('');
    expect(saveState.lastSavedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(session.isDirty()).toBe(false);
    expect(hasUnsavedChanges()).toBe(false);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('precious');
  });

  it('pauseAutoSave stops debounce timers; explicit saveNow flushes while paused; resume re-arms dirty edits', async () => {
    vi.useFakeTimers();
    const mock = await startApp('hello');

    pauseAutoSave();
    session.setDoc(mkDoc('paused'), { clean: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveState.status).toBe('dirty');

    resumeAutoSave();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    expect(mock.state.saveAttempts).toBe(1);
    expect(saveState.status).toBe('saved');
    expect(docText()).toBe('paused');

    pauseAutoSave();
    session.setDoc(mkDoc('flush-now'), { clean: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(mock.state.saveAttempts).toBe(1);
    const res = await saveNow();
    expect(res.ok).toBe(true);
    expect(mock.state.saveAttempts).toBe(2);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('flush-now');
  });

  it('saveNow on a clean document does not call save_vault', async () => {
    const mock = await startApp('hello');
    const res = await saveNow();
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(mock.state.saveAttempts).toBe(0);
  });

  it('does not autosave after leaving the app screen', async () => {
    vi.useFakeTimers();
    const mock = await startApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('doomed'), { clean: false });
    await lockNow('manual');
    expect(saveGuardState.open).toBe(true);
    // Discard + lock: leaves app; later navigation palette changes must not save.
    guardAskDiscard();
    await guardConfirmDiscard();
    expect(authState.screen).toBe('unlock');
    const attempts = mock.state.saveAttempts;
    session.unlock();
    session.setDoc(mkDoc('outside'), { clean: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(mock.state.saveAttempts).toBe(attempts);
  });
});

describe('W6 status bar save state', () => {
  const stats = { total: 0, parts: [] };

  function mountBar(props: Record<string, unknown>) {
    return mount(StatusBar, {
      props: {
        hints: '',
        stats,
        saveStatus: 'saved',
        lastSavedAt: '',
        saveError: '',
        autoLock: 5,
        ...props,
      },
    });
  }

  it('shows 已保存 / 未保存 / 保存中… / 已保存 HH:MM:SS', () => {
    wrapper = mountBar({ saveStatus: 'saved' });
    expect(wrapper.find('#save-state').text()).toBe('已保存');
    wrapper.unmount();

    wrapper = mountBar({ saveStatus: 'dirty' });
    expect(wrapper.find('#save-state').text()).toBe('未保存');
    wrapper.unmount();

    wrapper = mountBar({ saveStatus: 'saving' });
    expect(wrapper.find('#save-state').text()).toBe('保存中…');
    wrapper.unmount();

    wrapper = mountBar({ saveStatus: 'saved', lastSavedAt: '14:05:09' });
    expect(wrapper.find('#save-state').text()).toBe('已保存 14:05:09');
  });

  it('failed state is a clickable retry button whose title/aria include the reason', async () => {
    wrapper = mountBar({ saveStatus: 'failed', saveError: '模拟写入失败' });
    const el = wrapper.find('#save-state');
    expect(el.element.tagName).toBe('BUTTON');
    expect(el.text()).toBe('保存失败 · 点击重试');
    expect(el.attributes('title')).toContain('模拟写入失败');
    expect(el.attributes('aria-label')).toContain('模拟写入失败');
    await el.trigger('click');
    expect(wrapper.emitted('retry-save')).toHaveLength(1);
  });

  it('English labels translate (Saved HH:MM:SS / Unsaved / Saving… / Save failed)', () => {
    setLang('en');
    wrapper = mountBar({ saveStatus: 'saved', lastSavedAt: '09:08:07' });
    expect(wrapper.find('#save-state').text()).toBe('Saved 09:08:07');
    wrapper.unmount();
    wrapper = mountBar({ saveStatus: 'dirty' });
    expect(wrapper.find('#save-state').text()).toBe('Unsaved');
    wrapper.unmount();
    wrapper = mountBar({ saveStatus: 'saving' });
    expect(wrapper.find('#save-state').text()).toBe('Saving…');
    wrapper.unmount();
    wrapper = mountBar({ saveStatus: 'failed', saveError: '模拟写入失败' });
    expect(wrapper.find('#save-state').text()).toBe('Save failed · click to retry');
  });
});

describe('W6 lock / close save-failure guard', () => {
  it('lockNow with a clean doc locks immediately without calling save_vault', async () => {
    const mock = await startApp('hello');
    await lockNow('manual');
    expect(authState.screen).toBe('unlock');
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveGuardState.open).toBe(false);
  });

  it('lockNow dirty + failed save opens guard (no wipe); retry success saves then locks', async () => {
    const mock = await startApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('after-edit'), { clean: false });

    await lockNow('manual');
    expect(authState.screen).toBe('app');
    expect(session.docState.locked).toBe(false);
    expect(docText()).toBe('after-edit');
    expect(saveGuardState.open).toBe(true);
    expect(saveGuardState.intent).toBe('lock');
    expect(saveGuardState.phase).toBe('prompt');
    expect(saveGuardState.errorKey).toContain('模拟写入失败');
    expect(saveGuardState.dirtyCount).toBeGreaterThanOrEqual(1);
    expect(toastState.text).toBe('保存失败，请重试');

    mock.state.failSave = false;
    await guardRetrySave();
    expect(saveGuardState.open).toBe(false);
    expect(authState.screen).toBe('unlock');
    expect(session.docState.locked).toBe(true);
    expect(session.getDoc().tabs).toEqual([]);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('after-edit');
    expect(saveState.status).toBe('saved');

    const ok = await unlockWithPassword('master');
    expect(ok).toEqual({ ok: true });
    expect(docText()).toBe('after-edit');
  });

  it('lockNow failed save + cancel stays unlocked with doc in memory and re-arms auto-lock/autosave', async () => {
    const mock = await startApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('keep-me'), { clean: false });
    await lockNow('manual');
    expect(saveGuardState.open).toBe(true);

    cancelSaveGuard();
    expect(saveGuardState.open).toBe(false);
    expect(authState.screen).toBe('app');
    expect(docText()).toBe('keep-me');
    expect(session.isDirty()).toBe(true);
    expect(saveState.paused).toBe(false);
    expect(getAutoLockTimer().isRunning()).toBe(true);

    // User can edit and lock again later.
    mock.state.failSave = false;
    session.setDoc(mkDoc('keep-me-2'), { clean: false });
    await lockNow('manual');
    expect(authState.screen).toBe('unlock');
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('keep-me-2');
  });

  it('lockNow failed save + discard requires confirmation and locks without writing', async () => {
    const mock = await startApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('lost-edit'), { clean: false });
    await lockNow('manual');
    expect(saveGuardState.open).toBe(true);

    guardAskDiscard();
    expect(saveGuardState.phase).toBe('discard');
    guardBackFromDiscard();
    expect(saveGuardState.phase).toBe('prompt');
    guardAskDiscard();
    await guardConfirmDiscard();

    expect(saveGuardState.open).toBe(false);
    expect(authState.screen).toBe('unlock');
    expect(session.docState.locked).toBe(true);
    expect(session.getDoc().tabs).toEqual([]);
    expect(mock.state.saveCalls).toBe(0);
    expect(mock.state.backups).toHaveLength(0);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('hello');
  });

  it('requestProtectedClose: clean doc closes directly; dirty + failed save blocks; retry closes', async () => {
    const mock = await startApp('hello');

    // Clean close.
    await requestProtectedClose();
    expect(mock.state.windowCloseCalls).toBe(1);
    expect(mock.state.saveAttempts).toBe(0);

    mock.state.failSave = true;
    session.setDoc(mkDoc('before-close'), { clean: false });
    await requestProtectedClose();
    expect(saveGuardState.open).toBe(true);
    expect(saveGuardState.intent).toBe('close');
    expect(saveGuardState.errorKey).toContain('模拟写入失败');
    expect(mock.state.windowCloseCalls).toBe(1); // not closed yet

    mock.state.failSave = false;
    await guardRetrySave();
    expect(saveGuardState.open).toBe(false);
    expect(mock.state.windowCloseCalls).toBe(2);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('before-close');
    expect(authState.screen).toBe('app');
  });

  it('requestProtectedClose: cancel keeps window open and doc; discard closes without saving', async () => {
    const mock = await startApp('hello');

    mock.state.failSave = true;
    session.setDoc(mkDoc('close-cancel'), { clean: false });
    await requestProtectedClose();
    expect(saveGuardState.open).toBe(true);
    cancelSaveGuard();
    expect(saveGuardState.open).toBe(false);
    expect(mock.state.windowCloseCalls).toBe(0);
    expect(authState.screen).toBe('app');
    expect(docText()).toBe('close-cancel');
    expect(saveState.paused).toBe(false);

    session.setDoc(mkDoc('close-discard'), { clean: false });
    await requestProtectedClose();
    expect(saveGuardState.open).toBe(true);
    guardAskDiscard();
    await guardConfirmDiscard();
    expect(saveGuardState.open).toBe(false);
    expect(mock.state.windowCloseCalls).toBe(1);
    expect(mock.state.saveCalls).toBe(0);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('hello');
  });

  it('SaveFailureDialog renders as a blocking dialog, focuses retry, and wires retry/cancel/discard', async () => {
    vi.useFakeTimers();
    const mock = await startApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('pending'), { clean: false });
    await lockNow('manual');
    expect(saveGuardState.open).toBe(true);

    wrapper = mount(SaveFailureDialog, { attachTo: document.body });
    await nextTick();
    await nextTick();
    const dialog = wrapper.find('#save-fail-dialog');
    expect(dialog.exists()).toBe(true);
    expect(dialog.attributes('role')).toBe('dialog');
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(wrapper.find('#save-fail-title').text()).toBe('保存失败，尚未锁定');
    expect(wrapper.find('#save-fail-reason').text()).toContain('模拟写入失败');
    expect(document.activeElement).toBe(wrapper.find('#save-fail-retry').element);

    await wrapper.find('#save-fail-discard').trigger('click');
    await nextTick();
    expect(wrapper.find('#save-fail-title').text()).toBe('确认放弃未保存改动？');
    expect(wrapper.find('#save-fail-discard-count').text()).toContain('项未保存改动');
    expect(document.activeElement).toBe(wrapper.find('#save-fail-confirm-discard').element);

    await wrapper.find('#save-fail-back').trigger('click');
    await nextTick();
    expect(wrapper.find('#save-fail-title').text()).toBe('保存失败，尚未锁定');

    mock.state.failSave = false;
    await wrapper.find('#save-fail-retry').trigger('click');
    await vi.advanceTimersByTimeAsync(0);
    await nextTick();
    expect(saveGuardState.open).toBe(false);
    expect(authState.screen).toBe('unlock');
  });

  it('close failure dialog uses close-specific copy', async () => {
    const mock = await startApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('pending-close'), { clean: false });
    await requestProtectedClose();
    expect(saveGuardState.open).toBe(true);
    expect(saveGuardState.intent).toBe('close');
    wrapper = mount(SaveFailureDialog, { attachTo: document.body });
    await nextTick();
    expect(wrapper.find('#save-fail-title').text()).toBe('保存失败，尚未关闭');
    expect(wrapper.find('#save-fail-discard').text()).toBe('放弃未保存改动并关闭');
    cancelSaveGuard();
  });
});

describe('W6 Ctrl+S via App', () => {
  it('prevents browser default and flushes pending edits immediately', async () => {
    resetAuthForTests();
    const mock = resetMockBridge({
      exists: true,
      password: 'master',
      recoveryKey: KEY_A,
      doc: mkDoc('hello'),
    });
    wrapper = mount(App, { attachTo: document.body });
    await flushPromises();
    await nextTick();
    expect(authState.screen).toBe('unlock');
    expect(await unlockWithPassword('master')).toEqual({ ok: true });
    await flushPromises();
    await nextTick();
    expect(authState.screen).toBe('app');

    session.setDoc(mkDoc('ctrl-s'), { clean: false });
    expect(saveState.status).toBe('dirty');
    const ev = new KeyboardEvent('keydown', {
      key: 's',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    await flushPromises();
    await nextTick();
    expect(mock.state.saveAttempts).toBe(1);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('ctrl-s');
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
    expect(saveState.lastSavedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });
});

describe('W6 backup restore from the app', () => {
  function backupSeed() {
    return {
      timestamp: '2026-12-27T10:00:00Z',
      doc: mkDoc('from-backup'),
      password: 'oldpw',
      recoveryKey: KEY_B,
      generation: 2,
    };
  }

  it('wrong credentials keep main/app intact; correct recovery restores, locks, wipes and returns to unlock', async () => {
    const mock = await startApp('current', { backups: [backupSeed()] });
    const name = mock.state.backups[0].name;

    const badPw = await restoreBackupFromApp(name, { kind: 'password', value: 'nope' });
    expect(badPw).toEqual({ ok: false, error: '主密码不正确，请重试' });
    expect(authState.screen).toBe('app');
    expect(docText()).toBe('current');
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('current');

    const badKey = await restoreBackupFromApp(name, { kind: 'recovery', value: 'garbage' });
    expect(badKey).toEqual({ ok: false, error: '恢复密钥无效，请检查抄写' });
    expect(authState.screen).toBe('app');

    const missing = await restoreBackupFromApp('nope.xinlock', { kind: 'password', value: 'oldpw' });
    expect(missing).toEqual({ ok: false, error: '未找到备份文件' });

    const ok = await restoreBackupFromApp(name, { kind: 'recovery', value: KEY_B });
    expect(ok).toEqual({ ok: true });
    expect(authState.screen).toBe('unlock');
    expect(session.docState.locked).toBe(true);
    expect(session.getDoc().tabs).toEqual([]);
    expect(toastState.text).toBe('已从备份恢复，请重新解锁');
    expect(authState.hasRecovery).toBe(true);
    expect(mock.state.unlocked).toBe(false);

    // The backup's own credentials now open the vault; the old master password fails.
    expect((await unlockWithPassword('master')).ok).toBe(false);
    expect((await unlockWithPassword('oldpw')).ok).toBe(true);
    expect(docText()).toBe('from-backup');
  });

  it('password credential path restores the backup document', async () => {
    const mock = await startApp('current', { backups: [backupSeed()] });
    const name = mock.state.backups[0].name;
    const ok = await restoreBackupFromApp(name, { kind: 'password', value: 'oldpw' });
    expect(ok).toEqual({ ok: true });
    expect(authState.screen).toBe('unlock');
    expect((await unlockWithPassword('oldpw')).ok).toBe(true);
    expect(docText()).toBe('from-backup');
  });

  it('BackupRestoreModal: confirm copy → credential validation inline errors → recovery success', async () => {
    const mock = await startApp('current', { backups: [backupSeed()] });
    const rec = mock.state.backups[0];
    const info: BackupInfo = {
      name: rec.name,
      timestamp: rec.timestamp,
      size: rec.size,
      generation: rec.generation,
      hasRecovery: rec.hasRecovery,
      corrupt: rec.corrupt,
    };
    wrapper = mount(BackupRestoreModal, { props: { backup: info }, attachTo: document.body });
    await nextTick();

    expect(wrapper.find('#bk-restore-title').text()).toBe('从备份恢复？');
    expect(wrapper.find('#bk-restore-warning').text()).toContain('将替换当前文件，旧文件会先留底。');
    await wrapper.find('#bk-restore-next').trigger('click');
    await nextTick();
    expect(wrapper.find('#bk-restore-dialog').attributes('data-stage')).toBe('credential');
    expect(wrapper.find('#bk-cred-kind-password').element).toHaveProperty('checked', true);
    expect(wrapper.find('#bk-cred').attributes('placeholder')).toBe('输入备份的主密码');

    // Empty password inline validation (no backend call).
    await wrapper.find('#bk-cred-submit').trigger('click');
    await nextTick();
    expect(wrapper.find('#bk-cred-error').text()).toBe('请输入主密码');

    // Recovery kind: invalid format caught locally.
    await wrapper.find('#bk-cred-kind-recovery').trigger('change');
    await nextTick();
    expect(wrapper.find('#bk-cred').attributes('placeholder')).toBe('输入备份的恢复密钥');
    await wrapper.find('#bk-cred').setValue('not-a-key');
    await wrapper.find('#bk-cred-submit').trigger('click');
    await nextTick();
    expect(wrapper.find('#bk-cred-error').text()).toBe('恢复密钥无效，请检查抄写');
    expect(authState.screen).toBe('app');

    // Valid-format wrong key → backend error inline, main untouched.
    await wrapper.find('#bk-cred').setValue(KEY_A);
    await wrapper.find('#bk-cred-submit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.find('#bk-cred-error').text()).toBe('恢复密钥不正确');
    expect(authState.screen).toBe('app');

    // Right recovery key restores and closes on unlock screen.
    await wrapper.find('#bk-cred').setValue(KEY_B);
    await wrapper.find('#bk-cred-submit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.emitted('restored')).toHaveLength(1);
    expect(authState.screen).toBe('unlock');
    expect(toastState.text).toBe('已从备份恢复，请重新解锁');
  });

  it('BackupRestoreModal: wrong password stays inline and main file unchanged', async () => {
    const mock = await startApp('current', { backups: [backupSeed()] });
    const rec = mock.state.backups[0];
    const info: BackupInfo = {
      name: rec.name,
      timestamp: rec.timestamp,
      size: rec.size,
      generation: rec.generation,
      hasRecovery: rec.hasRecovery,
      corrupt: rec.corrupt,
    };
    wrapper = mount(BackupRestoreModal, { props: { backup: info }, attachTo: document.body });
    await nextTick();
    await wrapper.find('#bk-restore-next').trigger('click');
    await nextTick();
    await wrapper.find('#bk-cred').setValue('wrong-pw');
    await wrapper.find('#bk-cred-submit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.find('#bk-cred-error').text()).toBe('主密码不正确，请重试');
    expect(authState.screen).toBe('app');
    expect(docText()).toBe('current');
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('current');
  });
});

describe('W6 KdfInfo.inRange=false notice', () => {
  it('notifyKdfFallback only fires for inRange === false (true / null ignored)', () => {
    expect(notifyKdfFallback(null)).toBe(false);
    expect(notifyKdfFallback({ alg: 'argon2id', mKib: 131072, t: 3, p: 1, inRange: true })).toBe(false);
    expect(notifyKdfFallback({ alg: 'argon2id', mKib: 131072, t: 3, p: 1, inRange: null })).toBe(false);
    expect(toastState.visible).toBe(false);

    expect(notifyKdfFallback({ alg: 'argon2id', mKib: 65536, t: 2, p: 1, inRange: false })).toBe(true);
    expect(toastState.visible).toBe(true);
    expect(toastState.text).toBe(KDF_FALLBACK_NOTICE);
  });

  it('create_vault with kdfInRange=false shows the fallback toast; default true does not', async () => {
    resetMockBridge({ exists: false, kdfInRange: false });
    await boot();
    expect(authState.screen).toBe('first-run');
    const res = await submitFirstRun('master', 'master', true);
    expect(res).toEqual({ ok: true });
    expect(authState.screen).toBe('recovery-show');
    expect(toastState.text).toBe(KDF_FALLBACK_NOTICE);

    resetAuthForTests();
    resetMockBridge({ exists: false });
    hideToast();
    await boot();
    const res2 = await submitFirstRun('master', 'master', true);
    expect(res2).toEqual({ ok: true });
    expect(toastState.visible && toastState.text === KDF_FALLBACK_NOTICE).toBe(false);
  });

  it('reset_with_recovery with kdfInRange=false shows the fallback toast', async () => {
    resetMockBridge({
      exists: true,
      password: 'old',
      recoveryKey: KEY_A,
      doc: mkDoc('d'),
      kdfInRange: false,
    });
    await boot();
    expect(requestRecovery()).toBe('entered');
    expect(await submitRecoveryKey(KEY_A)).toEqual({ ok: true });
    hideToast();
    const res = await submitNewPassword('newpw', 'newpw');
    expect(res).toEqual({ ok: true });
    expect(authState.screen).toBe('recovery-show-new');
    expect(toastState.text).toBe(KDF_FALLBACK_NOTICE);
  });

  it('RecoveryModal generate_recovery_key with kdfInRange=false shows the fallback toast', async () => {
    const b = resetMockBridge({
      exists: true,
      password: 'master',
      recoveryKey: KEY_A,
      doc: mkDoc('d'),
      kdfInRange: false,
    });
    await b.unlock_password('master');
    wrapper = mount(RecoveryModal, { props: { mode: 'regenerate' }, attachTo: document.body });
    await nextTick();
    await wrapper.find('#m-recpw').setValue('master');
    await wrapper.find('#m-recsubmit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.find('#m-reckey').exists()).toBe(true);
    expect(toastState.text).toBe(KDF_FALLBACK_NOTICE);
  });
});

describe('W6 MockBridge additions', () => {
  it('failSave throws IO without growing backups or changing the doc; disable + save grows backups', async () => {
    const mock = await startApp('original');
    mock.state.failSave = true;
    await expect(mock.save_vault(mkDoc('blocked'))).rejects.toMatchObject({ code: 'IO' });
    expect(mock.state.backups).toHaveLength(0);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('original');
    expect(mock.state.saveCalls).toBe(0);
    expect(mock.state.saveAttempts).toBe(1);

    mock.state.failSave = false;
    await mock.save_vault(mkDoc('written'));
    expect(mock.state.saveCalls).toBe(1);
    expect(mock.state.backups).toHaveLength(1);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('written');
  });

  it('save_vault keeps at most 2 backups, newest first, and window_close increments call count', async () => {
    const mock = await startApp('seed');
    for (let i = 1; i <= 12; i += 1) {
      await mock.save_vault(mkDoc(`v${i}`));
    }
    expect(mock.state.backups).toHaveLength(2);
    const list = await mock.list_backups();
    expect(list).toHaveLength(2);
    expect(list[0].timestamp >= list[list.length - 1].timestamp).toBe(true);
    await mock.window_close();
    await mock.window_close();
    expect(mock.state.windowCloseCalls).toBe(2);
  });

  it('FE-14: cancelPendingSavesForRestore invalidates an in-flight save and reschedules when released', async () => {
    vi.useFakeTimers();
    const mock = await startApp('orig');
    mock.state.saveDelayMs = 500;
    session.setDoc(mkDoc('edit-before-restore'), { clean: false });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS + 10);
    expect(mock.state.saveAttempts).toBe(1);
    expect(saveState.status).toBe('saving');
    // Same sequence restoreBackupFromApp runs before bridge.restore_backup.
    pauseAutoSave();
    cancelPendingSavesForRestore();
    await vi.advanceTimersByTimeAsync(600);
    // Old flight returned skipped: must not mark the edited document saved.
    expect(session.isDirty()).toBe(true);
    expect(saveState.status).not.toBe('saved');
    resumeAutoSave();
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS + 600);
    expect(mock.state.saveAttempts).toBeGreaterThanOrEqual(2);
    expect(session.isDirty()).toBe(false);
    expect(saveState.status).toBe('saved');
  });
});
