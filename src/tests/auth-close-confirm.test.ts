import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import App from '../src/App.vue';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { setLang } from '../src/i18n/index.ts';
import { getActiveBridge, resetMockBridge, type MockSeed, type VaultDoc } from '../src/bridge.ts';
import { authState, resetAuthForTests } from '../src/features/auth/store.ts';
import { resetSaveGuardForTests, saveGuardState } from '../src/features/save/guard.ts';
import { hideToast } from '../src/features/ui/toast.ts';

const KEY_A = 'Q7K3-M2P9-4X6R-8T1V-5W2Y-9Z3B-6C4D-7F2G';
const DESC_ZH = '确认已保存好密钥，关闭后将无法再次查看密钥。确认关闭？';
const DESC_EN =
  'Confirm you have saved the recovery key. Once closed, it cannot be viewed again. Close anyway?';
type RecoveryKind = 'recovery-show' | 'recovery-show-new';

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
async function enterRecoveryShow(kind: RecoveryKind = 'recovery-show', extra: Partial<MockSeed> = {}) {
  const mock = await mountApp({
    exists: true,
    password: 'master',
    doc: mkDoc('hello'),
    ...extra,
  });
  authState.screen = kind;
  authState.recoveryKey = KEY_A;
  authState.recoveryContext = kind === 'recovery-show' ? 'setup' : 'recover';
  await flushPromises();
  return mock;
}
function cleanup() {
  wrapper?.unmount();
  wrapper = null;
  hideToast();
  resetSaveGuardForTests();
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
  setLang('zh');
}
function el(id: string): HTMLElement | null {
  return document.getElementById(id);
}
function closeButton(): HTMLButtonElement {
  const btn = el('auth-btn-close') as HTMLButtonElement | null;
  expect(btn).toBeTruthy();
  expect(btn!.getAttribute('data-win')).toBe('close');
  return btn!;
}
function keydown(key: string): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}
function mousedown(node: Element): void {
  node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
}
/** Count any set_config bridge writes occurring after this call. */
function spyConfigWrites(): () => number {
  const active = getActiveBridge();
  const original = active.set_config.bind(active);
  let writes = 0;
  active.set_config = (config) => {
    writes += 1;
    return original(config);
  };
  return () => writes;
}

afterEach(cleanup);

describe('D-052 auth close confirm dialog (recovery-show screens only)', () => {
  it('1. recovery-show: × opens dialog with a11y attributes, new copy and default focus on cancel; nothing saved', async () => {
    const mock = await enterRecoveryShow('recovery-show');
    const configWrites = spyConfigWrites();
    const close = closeButton();
    expect(close.getAttribute('title')).toBe('关闭');
    close.click();
    await flushPromises();

    const dialog = el('auth-close-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog!.getAttribute('role')).toBe('dialog');
    expect(dialog!.getAttribute('aria-modal')).toBe('true');
    expect(dialog!.getAttribute('aria-labelledby')).toBe('auth-close-title');
    expect(dialog!.getAttribute('aria-describedby')).toBe('auth-close-desc');
    expect(el('auth-close-title')!.textContent).toBe('关闭鑫锁.lite？');
    expect(el('auth-close-desc')!.textContent).toBe(DESC_ZH);
    expect(el('auth-close-cancel')!.textContent!.trim()).toBe('取消');
    expect(el('auth-close-confirm')!.textContent!.trim()).toBe('确认关闭');
    expect(document.querySelector('.cc-emblem')!.textContent).toBe('鑫');
    expect(document.activeElement).toBe(el('auth-close-cancel'));
    expect(mock.state.windowCloseCalls).toBe(0);
    expect(mock.state.saveAttempts).toBe(0);
    expect(mock.state.saveCalls).toBe(0);
    expect(configWrites()).toBe(0);
    expect(authState.screen).toBe('recovery-show');
    expect(el('recshow-key')!.textContent).toContain('Q7K3');
  });

  it('2. recovery-show-new: × opens the same dialog; confirm closes the window exactly once', async () => {
    const mock = await enterRecoveryShow('recovery-show-new');
    const configWrites = spyConfigWrites();
    closeButton().click();
    await flushPromises();
    expect(el('auth-close-dialog')).toBeTruthy();
    expect(el('auth-close-title')!.textContent).toBe('关闭鑫锁.lite？');
    expect(el('auth-close-desc')!.textContent).toBe(DESC_ZH);
    expect(el('auth-close-cancel')!.textContent!.trim()).toBe('取消');
    expect(el('auth-close-confirm')!.textContent!.trim()).toBe('确认关闭');
    expect(document.activeElement).toBe(el('auth-close-cancel'));
    expect(mock.state.windowCloseCalls).toBe(0);

    const confirm = el('auth-close-confirm') as HTMLButtonElement;
    confirm.click();
    confirm.click();
    await flushPromises();
    expect(mock.state.windowCloseCalls).toBe(1);
    expect(el('auth-close-dialog')).toBeNull();
    expect(authState.screen).toBe('recovery-show-new');
    expect(mock.state.saveAttempts).toBe(0);
    expect(mock.state.saveCalls).toBe(0);
    expect(saveGuardState.open).toBe(false);
    expect(el('save-fail-dialog')).toBeNull();
    expect(configWrites()).toBe(0);
  });

  it('3. Esc / mask / cancel button / focused Cancel activation all cancel; card mousedown does not', async () => {
    const mock = await enterRecoveryShow('recovery-show');
    const close = closeButton();

    close.click();
    await flushPromises();
    expect(el('auth-close-dialog')).toBeTruthy();
    keydown('Escape');
    await flushPromises();
    expect(el('auth-close-dialog')).toBeNull();
    expect(authState.screen).toBe('recovery-show');
    expect(document.activeElement).toBe(close);
    expect(mock.state.windowCloseCalls).toBe(0);
    expect(mock.state.saveAttempts).toBe(0);

    // Mousedown inside the card does NOT cancel.
    close.click();
    await flushPromises();
    mousedown(el('auth-close-dialog')!);
    await flushPromises();
    expect(el('auth-close-dialog')).toBeTruthy();

    // Mousedown on the mask itself cancels.
    mousedown(el('auth-close-mask')!);
    await flushPromises();
    expect(el('auth-close-dialog')).toBeNull();
    expect(authState.screen).toBe('recovery-show');
    expect(document.activeElement).toBe(close);
    expect(mock.state.windowCloseCalls).toBe(0);

    // Cancel button.
    close.click();
    await flushPromises();
    (el('auth-close-cancel') as HTMLButtonElement).click();
    await flushPromises();
    expect(el('auth-close-dialog')).toBeNull();
    expect(authState.screen).toBe('recovery-show');
    expect(document.activeElement).toBe(close);
    expect(mock.state.windowCloseCalls).toBe(0);

    // Default focus is Cancel; activating it (Enter's button activation) cancels.
    close.click();
    await flushPromises();
    const cancel = el('auth-close-cancel') as HTMLButtonElement;
    expect(document.activeElement).toBe(cancel);
    cancel.click();
    await flushPromises();
    expect(el('auth-close-dialog')).toBeNull();
    expect(mock.state.windowCloseCalls).toBe(0);
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveGuardState.open).toBe(false);
  });

  it('4. confirm closes once, never calls save_vault / save guard; repeated native requests do not stack', async () => {
    const mock = await enterRecoveryShow('recovery-show');
    hooks().emitCloseRequested();
    hooks().emitCloseRequested();
    await flushPromises();
    expect(document.querySelectorAll('#auth-close-dialog').length).toBe(1);
    expect(document.querySelectorAll('.confirm-mask').length).toBe(1);
    expect(mock.state.windowCloseCalls).toBe(0);

    const confirm = el('auth-close-confirm') as HTMLButtonElement;
    confirm.click();
    confirm.click();
    await flushPromises();
    expect(mock.state.windowCloseCalls).toBe(1);
    expect(el('auth-close-dialog')).toBeNull();
    expect(mock.state.saveAttempts).toBe(0);
    expect(mock.state.saveCalls).toBe(0);
    expect(saveGuardState.open).toBe(false);
    expect(el('save-fail-dialog')).toBeNull();
  });

  it('5. emitCloseRequested on both recovery-show screens opens the dialog; cancel stays, confirm closes once', async () => {
    for (const kind of ['recovery-show', 'recovery-show-new'] as RecoveryKind[]) {
      cleanup();
      const mock = await enterRecoveryShow(kind);
      // Even if another control had focus, native close → cancel returns focus to ×.
      (el('recshow-ack') as HTMLInputElement | null)?.focus();
      hooks().emitCloseRequested();
      await flushPromises();
      expect(el('auth-close-dialog')).toBeTruthy();
      expect(mock.state.windowCloseCalls).toBe(0);
      expect(authState.screen).toBe(kind);

      (el('auth-close-cancel') as HTMLButtonElement).click();
      await flushPromises();
      expect(el('auth-close-dialog')).toBeNull();
      expect(authState.screen).toBe(kind);
      expect(document.activeElement).toBe(el('auth-btn-close'));
      expect(mock.state.windowCloseCalls).toBe(0);

      hooks().emitCloseRequested();
      await flushPromises();
      expect(el('auth-close-dialog')).toBeTruthy();
      (el('auth-close-confirm') as HTMLButtonElement).click();
      await flushPromises();
      expect(mock.state.windowCloseCalls).toBe(1);
      expect(el('auth-close-dialog')).toBeNull();
      expect(mock.state.saveAttempts).toBe(0);
      expect(saveGuardState.open).toBe(false);
    }
  });

  it('6. other auth screens close directly on × and on native close request (no dialog, no save guard)', async () => {
    const unlockSeed: MockSeed = { exists: true, password: 'master', doc: mkDoc('hello') };
    const cases: Array<{ kind: 'first-run' | 'unlock' | 'recovery-step1' | 'recovery-step2' | 'corrupt'; seed: MockSeed }> = [
      { kind: 'first-run', seed: { exists: false } },
      { kind: 'unlock', seed: unlockSeed },
      { kind: 'recovery-step1', seed: unlockSeed },
      { kind: 'recovery-step2', seed: unlockSeed },
      {
        kind: 'corrupt',
        seed: { exists: true, corrupt: true, password: 'master', recoveryKey: KEY_A },
      },
    ];
    for (const { kind, seed } of cases) {
      cleanup();
      const mock = await mountApp(seed);
      if (authState.screen !== kind) {
        authState.screen = kind;
        if (kind === 'recovery-step1' || kind === 'recovery-step2') {
          authState.recoveryContext = 'recover';
        }
        await flushPromises();
      }
      expect(authState.screen).toBe(kind);

      closeButton().click();
      await flushPromises();
      expect(el('auth-close-dialog')).toBeNull();
      expect(mock.state.windowCloseCalls).toBe(1);
      expect(saveGuardState.open).toBe(false);
      expect(mock.state.saveAttempts).toBe(0);

      hooks().emitCloseRequested();
      await flushPromises();
      expect(el('auth-close-dialog')).toBeNull();
      expect(mock.state.windowCloseCalls).toBe(2);
      expect(saveGuardState.open).toBe(false);
      expect(mock.state.saveAttempts).toBe(0);
      expect(authState.screen).toBe(kind);
    }
  });

  it('7. screen change auto-closes the dialog without window_close or save', async () => {
    const mock = await enterRecoveryShow('recovery-show');
    closeButton().click();
    await flushPromises();
    expect(el('auth-close-dialog')).toBeTruthy();

    authState.screen = 'unlock';
    await flushPromises();
    expect(el('auth-close-dialog')).toBeNull();
    expect(mock.state.windowCloseCalls).toBe(0);
    expect(mock.state.saveAttempts).toBe(0);
    expect(saveGuardState.open).toBe(false);

    authState.screen = 'recovery-show';
    await flushPromises();
    closeButton().click();
    await flushPromises();
    expect(el('auth-close-dialog')).toBeTruthy();
    authState.screen = 'recovery-show-new';
    await flushPromises();
    expect(el('auth-close-dialog')).toBeNull();
    expect(mock.state.windowCloseCalls).toBe(0);
  });

  it('8. EN copy (new description), and zh↔EN switching updates the open dialog immediately', async () => {
    const mock = await enterRecoveryShow('recovery-show', {
      config: { ...DEFAULT_CONFIG, lang: 'en' },
    });
    closeButton().click();
    await flushPromises();
    expect(el('auth-close-title')!.textContent).toBe('Close xin-lock-lite?');
    expect(el('auth-close-desc')!.textContent).toBe(DESC_EN);
    expect(el('auth-close-cancel')!.textContent!.trim()).toBe('Cancel');
    expect(el('auth-close-confirm')!.textContent!.trim()).toBe('Close xin-lock-lite');

    // Switch language through the real auth-screen control while the dialog stays open.
    (el('lang-switch') as HTMLButtonElement).click();
    await flushPromises();
    expect(el('auth-close-title')!.textContent).toBe('关闭鑫锁.lite？');
    expect(el('auth-close-desc')!.textContent).toBe(DESC_ZH);
    expect(el('auth-close-cancel')!.textContent!.trim()).toBe('取消');
    expect(el('auth-close-confirm')!.textContent!.trim()).toBe('确认关闭');

    (el('lang-switch') as HTMLButtonElement).click();
    await flushPromises();
    expect(el('auth-close-desc')!.textContent).toBe(DESC_EN);
    expect(mock.state.windowCloseCalls).toBe(0);
  });
});
