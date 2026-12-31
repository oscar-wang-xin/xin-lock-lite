import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import App from '../src/App.vue';
import {
  TAB_NAME_KEY,
  createVaultTab,
  displayTabName,
  isDefaultTabName,
  normalizeTabName,
} from '../src/features/tabs/model.ts';
import { createSampleDoc, normalizeVaultDoc } from '../src/editor/doc.ts';
import {
  addTab,
  deleteTab,
  getDoc,
  getTabList,
  setDoc,
} from '../src/editor/session.ts';
import { setLang, t } from '../src/i18n/index.ts';
import { alwaysOnTop, setAlwaysOnTop } from '../src/features/window/alwaysOnTop.ts';
import { toastState } from '../src/features/ui/toast.ts';
import { appConfigStore } from '../src/features/settings/store.ts';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { bridge, createMockBridge, resetMockBridge, type MockSeed } from '../src/bridge.ts';
import {
  authState,
  boot,
  resetAuthForTests,
  unlockWithPassword,
} from '../src/features/auth/store.ts';

let wrapper: VueWrapper | null = null;

async function settle(): Promise<void> {
  await nextTick();
  await nextTick();
}

function seedVault(overrides: MockSeed = {}): void {
  resetMockBridge({
    exists: true,
    password: 'master',
    recoveryKey: '0123-4567-89AB-CDEF-GHJK-MNMT',
    doc: createSampleDoc(),
    ...overrides,
  });
}

async function mountUnlocked(): Promise<VueWrapper> {
  seedVault();
  wrapper = mount(App);
  await flushPromises();
  await settle();
  expect(authState.screen).toBe('unlock');
  const res = await unlockWithPassword('master');
  expect(res).toEqual({ ok: true });
  await flushPromises();
  await settle();
  expect(authState.screen).toBe('app');
  return wrapper;
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  setAlwaysOnTop(false);
  toastState.visible = false;
  setLang('zh');
  resetAuthForTests();
  resetMockBridge();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
});

describe('D-050 默认标签名（AC-F45）', () => {
  it('TAB_NAME_KEY / isDefaultTabName / displayTabName cover the 6 preset names', () => {
    expect(TAB_NAME_KEY).toBe('我的密码');
    const presets = ['密码本', 'Password Book', '我的密码', 'My Passwords', '新页面', 'New page'];
    for (const n of presets) expect(isDefaultTabName(n), n).toBe(true);
    expect(isDefaultTabName('购物')).toBe(false);
    expect(isDefaultTabName('记事本 1')).toBe(false);

    setLang('zh');
    expect(displayTabName('密码本')).toBe('密码本');
    expect(displayTabName('Password Book')).toBe('密码本');
    expect(displayTabName('我的密码')).toBe('我的密码');
    expect(displayTabName('My Passwords')).toBe('我的密码');
    expect(displayTabName('新页面')).toBe('新页面');
    expect(displayTabName('New page')).toBe('新页面');
    expect(displayTabName('购物')).toBe('购物');

    setLang('en');
    expect(displayTabName('密码本')).toBe('Password Book');
    expect(displayTabName('Password Book')).toBe('Password Book');
    expect(displayTabName('我的密码')).toBe('My Passwords');
    expect(displayTabName('My Passwords')).toBe('My Passwords');
    expect(displayTabName('新页面')).toBe('New page');
    expect(displayTabName('New page')).toBe('New page');
    expect(displayTabName('购物')).toBe('购物'); // custom user data never translated
  });

  it('createVaultTab fallback / sample doc / normalizeVaultDoc missing name use 密码本 / 我的密码', () => {
    expect(normalizeTabName('   ')).toBeNull();
    expect(normalizeTabName('  我的密码  ')).toBe('我的密码');
    expect(createVaultTab('').name).toBe('我的密码');
    expect(createVaultTab('   ').name).toBe('我的密码');
    expect(createSampleDoc().tabs[0].name).toBe('密码本');
    const normalized = normalizeVaultDoc({
      schema: 1,
      tabs: [{ id: 'a', order: 0, lines: [] }, { id: 'b', name: '', order: 1, lines: [] }],
      activeTabId: 'a',
    });
    expect(normalized.tabs.map((tab) => tab.name)).toEqual(['密码本', '密码本']);
  });

  it('addTab uses 我的密码 in zh and My Passwords in en; delete last tab recreates 我的密码', () => {
    setDoc(createSampleDoc(), { clean: true, emit: false });
    const added = addTab();
    expect(getTabList().find((tab) => tab.id === added)?.name).toBe(t('我的密码'));
    expect(t('我的密码')).toBe('我的密码');

    setLang('en');
    const addedEn = addTab();
    expect(getTabList().find((tab) => tab.id === addedEn)?.name).toBe('My Passwords');
    setLang('zh');

    setDoc(
      {
        schema: 1,
        tabs: [{ id: 'only', name: '购物', order: 0, lines: [{ id: 'l', kind: 'text', text: 'x' }] }],
        activeTabId: 'only',
        updatedAt: '2026-01-01T00:00:00Z',
        customQuick: [],
      },
      { clean: true, emit: false },
    );
    expect(deleteTab('only')).toBe(true);
    expect(getTabList().map((tab) => tab.name)).toEqual(['我的密码']);
  });

  it('legacy 新页面 / 记事本 1 user data is not rewritten', () => {
    setDoc(
      {
        schema: 1,
        tabs: [
          { id: 'a', name: '新页面', order: 0, lines: [{ id: 'l1', kind: 'text', text: 'a' }] },
          { id: 'b', name: 'New page', order: 1, lines: [{ id: 'l2', kind: 'text', text: 'b' }] },
          { id: 'c', name: '记事本 1', order: 2, lines: [{ id: 'l3', kind: 'text', text: 'c' }] },
        ],
        activeTabId: 'a',
        updatedAt: '2026-01-01T00:00:00Z',
        customQuick: [],
      },
      { clean: true, emit: false },
    );
    expect(getDoc().tabs.map((tab) => tab.name)).toEqual(['新页面', 'New page', '记事本 1']);
  });

  it('ensureUsableDoc falls back to 密码本 / Password Book with an empty vault doc', async () => {
    resetAuthForTests();
    seedVault({
      doc: { schema: 1, tabs: [], activeTabId: null, updatedAt: '2026-01-01T00:00:00Z', customQuick: [] },
    });
    await boot();
    expect(await unlockWithPassword('master')).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(getDoc().tabs[0].name).toBe('密码本');

    resetAuthForTests();
    seedVault({
      doc: { schema: 1, tabs: [], activeTabId: null, updatedAt: '2026-01-01T00:00:00Z', customQuick: [] },
      config: { ...DEFAULT_CONFIG, lang: 'en' },
    });
    await boot();
    expect(await unlockWithPassword('master')).toEqual({ ok: true });
    expect(authState.screen).toBe('app');
    expect(getDoc().tabs[0].name).toBe('Password Book');
  });
});

describe('D-050 window_set_always_on_top Mock + TitleBar 置顶钉子', () => {
  it('mock records alwaysOnTopCalls and returns the effective state', async () => {
    const b = createMockBridge();
    expect(b.state.alwaysOnTop).toBe(false);
    expect(b.state.alwaysOnTopCalls).toEqual([]);
    expect(await b.window_set_always_on_top(true)).toBe(true);
    expect(b.state.alwaysOnTop).toBe(true);
    expect(await b.window_set_always_on_top(false)).toBe(false);
    expect(b.state.alwaysOnTop).toBe(false);
    expect(b.state.alwaysOnTopCalls).toEqual([true, false]);
  });

  it('#btn-pin toggles aria-pressed / title / aria-label, no toast, no config/save, survives lock → unlock', async () => {
    const w = await mountUnlocked();
    const st = (bridge as unknown as { state: MockSeed & { config: unknown; saveCalls: number } }).state;
    const cfgBefore = JSON.stringify(st.config);
    const savesBefore = st.saveCalls;
    const pin = w.find('#btn-pin');
    expect(pin.exists()).toBe(true);
    expect(pin.classes()).toContain('tb-btn');
    expect(pin.attributes('aria-pressed')).toBe('false');
    expect(pin.attributes('title')).toBe('窗口始终在最上方');
    expect(pin.attributes('aria-label')).toBe('窗口始终在最上方');

    await pin.trigger('click');
    await flushPromises();
    expect((bridge as unknown as { state: { alwaysOnTopCalls: boolean[] } }).state.alwaysOnTopCalls).toEqual([
      true,
    ]);
    expect(w.find('#btn-pin').attributes('aria-pressed')).toBe('true');
    expect(w.find('#btn-pin').attributes('title')).toBe('取消窗口置顶');
    expect(w.find('#btn-pin').attributes('aria-label')).toBe('取消窗口置顶');
    expect(toastState.visible).toBe(false);
    expect(JSON.stringify((bridge as unknown as { state: { config: unknown } }).state.config)).toBe(cfgBefore);
    expect((bridge as unknown as { state: { saveCalls: number } }).state.saveCalls).toBe(savesBefore);
    expect(alwaysOnTop.value).toBe(true);

    // EN copy follows the dictionary
    appConfigStore.setConfig({ ...appConfigStore.config, lang: 'en' });
    await settle();
    expect(w.find('#btn-pin').attributes('title')).toBe('Turn off always on top');
    expect(w.find('#btn-pin').attributes('aria-label')).toBe('Turn off always on top');
    appConfigStore.setConfig({ ...appConfigStore.config, lang: 'zh' });
    await settle();
    expect(w.find('#btn-pin').attributes('title')).toBe('取消窗口置顶');

    // lock → unlock keeps the module-level pin state (TitleBar remounts)
    await w.find('#btn-lock').trigger('click');
    await flushPromises();
    await settle();
    expect(authState.screen).toBe('unlock');
    expect(alwaysOnTop.value).toBe(true);
    expect(await unlockWithPassword('master')).toEqual({ ok: true });
    await flushPromises();
    await settle();
    expect(authState.screen).toBe('app');
    expect(w.find('#btn-pin').attributes('aria-pressed')).toBe('true');
    expect(w.find('#btn-pin').attributes('title')).toBe('取消窗口置顶');

    // toggle back off
    await w.find('#btn-pin').trigger('click');
    await flushPromises();
    expect((bridge as unknown as { state: { alwaysOnTopCalls: boolean[] } }).state.alwaysOnTopCalls).toEqual([
      true,
      false,
    ]);
    expect(w.find('#btn-pin').attributes('aria-pressed')).toBe('false');
    expect(w.find('#btn-pin').attributes('title')).toBe('窗口始终在最上方');
    expect(toastState.visible).toBe(false);
  });
});

describe('D-050 认证屏窗口三键 + 语言切换入窗', () => {
  it('unlock screen renders auth-winbtns + lang-switch inside .window in order (controls, lang, screen)', async () => {
    resetAuthForTests();
    seedVault();
    wrapper = mount(App);
    await flushPromises();
    await settle();
    expect(authState.screen).toBe('unlock');
    const win = wrapper.find('.window');
    expect(win.exists()).toBe(true);
    expect(wrapper.find('.app > #lang-switch').exists()).toBe(false);
    expect(win.find(':scope > .winbtns.auth-winbtns').exists()).toBe(true);
    const children = win.element.children;
    expect(children[0].classList.contains('auth-winbtns')).toBe(true);
    expect(children[1].id).toBe('lang-switch');
    expect(children[2].classList.contains('auth')).toBe(true);
    const btns = win.findAll('.auth-winbtns .winbtn');
    expect(btns.map((b) => b.attributes('data-win'))).toEqual(['min', 'max', 'close']);

    // maximize toggles the icon/title and the mock window state
    expect(win.find('[data-win="max"]').attributes('title')).toBe('最大化');
    await win.find('[data-win="max"]').trigger('click');
    await flushPromises();
    expect(win.find('[data-win="max"]').attributes('title')).toBe('还原');
    expect(await bridge.window_is_maximized()).toBe(true);
    await win.find('[data-win="max"]').trigger('click');
    await flushPromises();
    expect(win.find('[data-win="max"]').attributes('title')).toBe('最大化');
    expect(await bridge.window_is_maximized()).toBe(false);

    // close calls window_close directly (mock counter)
    expect((bridge as unknown as { state: { windowCloseCalls: number } }).state.windowCloseCalls).toBe(0);
    await win.find('[data-win="close"]').trigger('click');
    await flushPromises();
    expect((bridge as unknown as { state: { windowCloseCalls: number } }).state.windowCloseCalls).toBe(1);
    // minimize stays usable (no throw, unlock screen intact)
    await win.find('[data-win="min"]').trigger('click');
    await flushPromises();
    expect(authState.screen).toBe('unlock');
  });

  it('auth drag starts only on blank area from restored state; dblclick toggles maximize', async () => {
    resetAuthForTests();
    seedVault();
    wrapper = mount(App);
    await flushPromises();
    await settle();
    const win = wrapper.find('.window');
    const state = (bridge as unknown as { state: { windowStartDraggingCalls: number } }).state;
    expect(state.windowStartDraggingCalls).toBe(0);

    // interactive target does not start dragging
    await wrapper.find('.auth-winbtns [data-win="min"]').trigger('mousedown', { button: 0, detail: 1 });
    await wrapper.find('#lang-switch').trigger('mousedown', { button: 0, detail: 1 });
    expect(state.windowStartDraggingCalls).toBe(0);

    // blank area mousedown starts drag
    await win.trigger('mousedown', { button: 0, detail: 1 });
    await flushPromises();
    expect(state.windowStartDraggingCalls).toBe(1);

    // dblclick blank area toggles maximize
    await win.trigger('dblclick');
    await flushPromises();
    expect(await bridge.window_is_maximized()).toBe(true);
 // while maximized, mousedown does not start a drag (rule)
    await win.trigger('mousedown', { button: 0, detail: 1 });
    await flushPromises();
    expect(state.windowStartDraggingCalls).toBe(1);
  });
});
