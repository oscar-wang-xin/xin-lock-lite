import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import App from '../src/App.vue';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { setLang } from '../src/i18n/index.ts';
import { resetMockBridge, type MockSeed, type VaultDoc } from '../src/bridge.ts';
import * as session from '../src/editor/session.ts';
import {
  authState,
  boot,
  resetAuthForTests,
  unlockWithPassword,
} from '../src/features/auth/store.ts';
import {
  AUTOSAVE_DEBOUNCE_MS,
  resetSaveControllerForTests,
  saveState,
  setSaveDebounceMsForTests,
} from '../src/features/save/controller.ts';
import {
  cancelSaveGuard,
  guardAskDiscard,
  guardConfirmDiscard,
  guardRetrySave,
  requestProtectedClose,
  resetSaveGuardForTests,
  saveGuardState,
} from '../src/features/save/guard.ts';
import { hideToast } from '../src/features/ui/toast.ts';

const KEY_A = 'Q7K3-M2P9-4X6R-8T1V-5W2Y-9Z3B-6C4D-7F2G';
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
function hooks() {
  return (window as unknown as { __xinlock_lite?: { mock?: any } }).__xinlock_lite?.mock;
}
let wrapper: VueWrapper | null = null;
async function mountApp(seed: MockSeed) {
  const mock = resetMockBridge(seed);
  wrapper = mount(App, { attachTo: document.body });
  await flushPromises();
  return mock;
}
async function mountUnlockedApp(text = 'hello') {
  const mock = await mountApp({
    exists: true,
    password: 'master',
    recoveryKey: KEY_A,
    doc: mkDoc(text),
  });
  expect(authState.screen).toBe('unlock');
  const res = await unlockWithPassword('master');
  expect(res).toEqual({ ok: true });
  expect(authState.screen).toBe('app');
  await flushPromises();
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
  resetSaveGuardForTests();
  resetSaveControllerForTests();
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
  hideToast();
  setSaveDebounceMsForTests(AUTOSAVE_DEBOUNCE_MS);
});

describe('W7b native close protection (App close-requested listener)', () => {
  it('subscribes to xin://close-requested and signals guard-ready on mount; unsubscribes on unmount', async () => {
    await mountApp({ exists: true, password: 'master', doc: mkDoc('hello') });
    const h = hooks();
    expect(h.getCloseRequestedListenerCount()).toBe(1);
    expect(h.getCloseGuardReadyCalls()).toBe(1);
    wrapper!.unmount();
    wrapper = null;
    expect(h.getCloseRequestedListenerCount()).toBe(0);
  });

  it('table 1: app screen + clean → close request calls window_close once, no save, no guard', async () => {
    const mock = await mountUnlockedApp('hello');
    hooks().emitCloseRequested();
    await flushPromises();
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(mock.state.windowCloseCalls).toBe(1);
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveGuardState.open).toBe(false);
  });

  it('table 2: app screen + dirty + save succeeds → saves then closes', async () => {
    const mock = await mountUnlockedApp('hello');
    session.setDoc(mkDoc('edited'), { clean: false });
    expect(session.isDirty()).toBe(true);
    hooks().emitCloseRequested();
    await flushPromises();
    expect(mock.state.saveCalls).toBe(1);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('edited');
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(saveGuardState.open).toBe(false);
    expect(session.isDirty()).toBe(false);
  });

  it('table 3a: dirty + save fails → window not closed, SaveFailureDialog opens; retry success closes', async () => {
    const mock = await mountUnlockedApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('unsaved'), { clean: false });
    hooks().emitCloseRequested();
    await flushPromises();
    expect(hooks().getWindowCloseCalls()).toBe(0);
    expect(saveGuardState.open).toBe(true);
    expect(saveGuardState.intent).toBe('close');
    expect(saveGuardState.phase).toBe('prompt');
    expect(docText()).toBe('unsaved');
    // Retry with save fixed → saves and closes.
    mock.state.failSave = false;
    await guardRetrySave();
    expect(saveGuardState.open).toBe(false);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('unsaved');
    expect(hooks().getWindowCloseCalls()).toBe(1);
  });

  it('table 3b: cancel keeps window open, keeps doc, resumes autosave, allows a later close', async () => {
    const mock = await mountUnlockedApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('keep-me'), { clean: false });
    hooks().emitCloseRequested();
    await flushPromises();
    expect(saveGuardState.open).toBe(true);
    cancelSaveGuard();
    expect(saveGuardState.open).toBe(false);
    expect(hooks().getWindowCloseCalls()).toBe(0);
    expect(docText()).toBe('keep-me');
    expect(session.isDirty()).toBe(true);
    expect(saveState.paused).toBe(false);
    // A second close request is handled again (closing flag was reset by cancel).
    mock.state.failSave = false;
    hooks().emitCloseRequested();
    await flushPromises();
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(docText()).toBe('keep-me');
  });

  it('table 3c: explicit discard closes without saving the unsaved edit', async () => {
    const mock = await mountUnlockedApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('throw-away'), { clean: false });
    hooks().emitCloseRequested();
    await flushPromises();
    expect(saveGuardState.open).toBe(true);
    const attemptsBefore = mock.state.saveAttempts;
    guardAskDiscard();
    await guardConfirmDiscard();
    expect(saveGuardState.open).toBe(false);
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(mock.state.saveAttempts).toBe(attemptsBefore);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('hello');
  });

  it('table 4: non-app screens (unlock / first-run) close directly without the save guard', async () => {
    const mock = await mountApp({ exists: true, password: 'master', doc: mkDoc('hello') });
    expect(authState.screen).toBe('unlock');
    hooks().emitCloseRequested();
    await flushPromises();
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(saveGuardState.open).toBe(false);
    expect(mock.state.saveAttempts).toBe(0);
    wrapper!.unmount();
    wrapper = null;
    resetAuthForTests();

    const fresh = await mountApp({ exists: false });
    expect(authState.screen).toBe('first-run');
    hooks().emitCloseRequested();
    await flushPromises();
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(fresh.state.windowCloseCalls).toBe(1);
    expect(saveGuardState.open).toBe(false);
  });

  it('table 6: repeated close requests while handling only trigger one save flow, guard does not stack', async () => {
    const mock = await mountUnlockedApp('hello');
    mock.state.failSave = true;
    session.setDoc(mkDoc('burst'), { clean: false });
    hooks().emitCloseRequested();
    hooks().emitCloseRequested();
    hooks().emitCloseRequested();
    await flushPromises();
    expect(saveGuardState.open).toBe(true);
    expect(mock.state.saveAttempts).toBe(1);
    expect(hooks().getWindowCloseCalls()).toBe(0);
    // Even a direct duplicate call while the guard is open is ignored.
    await requestProtectedClose();
    expect(mock.state.saveAttempts).toBe(1);
    mock.state.failSave = false;
    await guardRetrySave();
    expect(hooks().getWindowCloseCalls()).toBe(1);
  });

  it('table 7: title-bar × keeps using requestProtectedClose and does not double-close with the native path', async () => {
    const mock = await mountUnlockedApp('hello');
    const closeBtn = wrapper!.find('[data-win="close"]');
    expect(closeBtn.exists()).toBe(true);
    await closeBtn.trigger('click');
    await flushPromises();
    expect(hooks().getWindowCloseCalls()).toBe(1);
    expect(mock.state.saveAttempts).toBe(0);
    // Dirty + failed save via title-bar × → same guard; retry closes once.
    mock.state.failSave = true;
    session.setDoc(mkDoc('from-titlebar'), { clean: false });
    await closeBtn.trigger('click');
    await flushPromises();
    expect(saveGuardState.open).toBe(true);
    expect(hooks().getWindowCloseCalls()).toBe(1);
    mock.state.failSave = false;
    await guardRetrySave();
    expect(hooks().getWindowCloseCalls()).toBe(2);
    expect(mock.state.doc?.tabs[0].lines[0].text).toBe('from-titlebar');
  });
});
