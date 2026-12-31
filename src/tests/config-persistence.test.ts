import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import SettingsDrawer from '../src/ui/SettingsDrawer.vue';
import { appConfigStore } from '../src/features/settings/store.ts';
import {
  CONFIG_SAVE_DELAY_MS,
  DEFAULT_CONFIG,
  DEFAULT_SHORTCUTS,
  applyConfigPatch,
  cloneConfig,
  discardPendingConfigSave,
  flushConfigSave,
  markConfigLoaded,
  resetConfigPersistenceForTests,
  resetConfigToDefaults,
  scheduleConfigSave,
  startConfigPersistence,
} from '../src/features/settings/index.ts';
import {
  getActiveBridge,
  resetMockBridge,
  type MockBackupSeed,
  type MockSeed,
} from '../src/bridge.ts';
import { createSampleDoc } from '../src/editor/doc.ts';
import { getDoc, setDoc } from '../src/editor/session.ts';
import { formatBackupSize, formatBackupTime } from '../src/features/auth/format.ts';
import {
  authState,
  boot,
  resetAuthForTests,
  unlockWithPassword,
} from '../src/features/auth/store.ts';
import { hideToast, toastState } from '../src/features/ui/toast.ts';
import { setLang } from '../src/i18n/index.ts';

const MASTER = 'master';
const KEY_A = '0123-4567-89AB-CDEF-GHJK-MNMT';

function seed(overrides: MockSeed = {}): MockSeed {
  return {
    exists: true,
    password: MASTER,
    recoveryKey: null,
    doc: createSampleDoc(),
    ...overrides,
  };
}

function resetStore(): void {
  appConfigStore.replaceConfig(cloneConfig(DEFAULT_CONFIG));
  setLang('zh');
}

async function bootUnlocked(s: MockSeed = seed()) {
  resetAuthForTests();
  resetConfigPersistenceForTests();
  resetStore();
  const b = resetMockBridge(s);
  await boot();
  await flushPromises();
  expect(authState.screen).toBe('unlock');
  const res = await unlockWithPassword(MASTER);
  expect(res).toEqual({ ok: true });
  await flushPromises();
  await nextTick();
  return b;
}

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  discardPendingConfigSave();
  resetConfigPersistenceForTests();
  resetAuthForTests();
  resetMockBridge();
  resetStore();
  hideToast();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

beforeEach(() => {
  resetConfigPersistenceForTests();
  resetAuthForTests();
  resetStore();
  hideToast();
});

/* ============================ config save chain ============================ */

describe('W5 config persistence (debounced, coalesced, serialized set_config)', () => {
  it('debounces 150ms and coalesces rapid edits into one latest snapshot without `window`', async () => {
    vi.useFakeTimers();
    const win = { width: 1200, height: 800, x: 5, y: 6 };
    const b = resetMockBridge(seed({ config: { window: win } }));
    const spy = vi.spyOn(b, 'set_config');
    appConfigStore.setConfig({ window: win });
    markConfigLoaded();

    applyConfigPatch({ theme: 'ye', tone: 'dark' });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS - 1);
    expect(spy).not.toHaveBeenCalled();

    applyConfigPatch({
      theme: 'xuan',
      tone: 'light',
      size: 16,
      shortcuts: { ...DEFAULT_SHORTCUTS, bold: 'Alt+B' },
    });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS - 1);
    expect(spy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0];
    expect(payload.theme).toBe('xuan');
    expect(payload.tone).toBe('light');
    expect(payload.size).toBe(16);
    expect(payload.shortcuts.bold).toBe('Alt+B');
    expect('window' in payload).toBe(false);
    expect(b.state.config.theme).toBe('xuan');
    // Disk window geometry survives because the outbound payload never carries it.
    expect(b.state.config.window).toEqual(win);
  });

  it('serializes saves and keeps only the latest pending snapshot while one is in flight', async () => {
    vi.useFakeTimers();
    const b = resetMockBridge(seed());
    const spy = vi.spyOn(b, 'set_config');
    let resolveFirst!: (v: unknown) => void;
    const first = new Promise((r) => {
      resolveFirst = r;
    });
    spy.mockImplementationOnce(() => first as never);
    markConfigLoaded();

    applyConfigPatch({ theme: 'ye', tone: 'dark' });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].theme).toBe('ye');

    applyConfigPatch({ theme: 'xuan', tone: 'light' });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    expect(spy).toHaveBeenCalledTimes(1); // serialized: waits for in-flight save

    applyConfigPatch({ theme: 'ye', tone: 'dark', size: 15 });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    expect(spy).toHaveBeenCalledTimes(1);

    resolveFirst({ config: cloneConfig(appConfigStore.config), recovered: false });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();

    expect(spy).toHaveBeenCalledTimes(2);
    const second = spy.mock.calls[1][0];
    expect(second.theme).toBe('ye');
    expect(second.tone).toBe('dark');
    expect(second.size).toBe(15);
    expect(b.state.config.theme).toBe('ye');
  });

  it('flushConfigSave sends pending edits immediately and waits for serialized completion', async () => {
    vi.useFakeTimers();
    const b = resetMockBridge(seed());
    const spy = vi.spyOn(b, 'set_config');
    markConfigLoaded();

    applyConfigPatch({ theme: 'ye', tone: 'dark' });
    const p = flushConfigSave();
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].theme).toBe('ye');
    await p;
    expect(b.state.config.theme).toBe('ye');
  });

  it('a failed set_config shows a non-blocking toast, keeps local edits, and later saves retry', async () => {
    vi.useFakeTimers();
    const b = resetMockBridge(seed());
    const spy = vi.spyOn(b, 'set_config').mockRejectedValueOnce(new Error('io'));
    markConfigLoaded();

    applyConfigPatch({ theme: 'ye', tone: 'dark' });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    await flushPromises();
    expect(toastState.text).toBe('设置保存失败');
    expect(appConfigStore.config.theme).toBe('ye');
    expect(b.state.config.theme).toBe('xuan');

    applyConfigPatch({ theme: 'xuan', tone: 'light', size: 15 });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(b.state.config.theme).toBe('xuan');
    expect(b.state.config.size).toBe(15);
  });

  it('startConfigPersistence catches direct store mutations while unlocked (shortcut edits, collapse)', async () => {
    vi.useFakeTimers();
    const b = resetMockBridge(seed());
    const spy = vi.spyOn(b, 'set_config');
    markConfigLoaded();
    startConfigPersistence();
    appConfigStore.setConfig({ shortcuts: { ...DEFAULT_SHORTCUTS, italic: 'Alt+I' } });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].shortcuts.italic).toBe('Alt+I');
    expect(b.state.config.shortcuts.italic).toBe('Alt+I');
  });

  it('persists reordered quick commands while unlocked', async () => {
    vi.useFakeTimers();
    const b = resetMockBridge(seed());
    const spy = vi.spyOn(b, 'set_config');
    markConfigLoaded();
    startConfigPersistence();
    appConfigStore.setConfig({ quickOrder: ['token:divider', 'fmt:b', 'token:newline'] });
    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0];
    expect(payload.quickOrder.slice(0, 3)).toEqual(['token:divider', 'fmt:b', 'token:newline']);
    expect(payload.quickOrder).toHaveLength(DEFAULT_CONFIG.quickOrder.length);
    expect(b.state.config.quickOrder).toEqual(payload.quickOrder);
  });
});

/* ============================ reset defaults ============================ */

describe('W5 resetConfigToDefaults', () => {
  it('restores defaults, keeps current language, window geometry and VaultDoc.customQuick, and strips window on save', async () => {
    vi.useFakeTimers();
    const win = { width: 900, height: 600, x: 9, y: 8 };
    const b = resetMockBridge(seed({ config: { window: win } }));
    const spy = vi.spyOn(b, 'set_config');
    appConfigStore.replaceConfig({
      ...cloneConfig(DEFAULT_CONFIG),
      lang: 'en',
      theme: 'ye',
      tone: 'dark',
      leading: 1.65,
      font: 'kai',
      size: 16,
      ink: 2,
      rule: 'solid',
      autoLock: 30,
      lineNumbers: true,
      showQuickbar: false,
      quickOrder: ['fmt:b', 'token:date'],
      shortcuts: { ...DEFAULT_SHORTCUTS, bold: 'Alt+B' },
      window: win,
    });
    setLang('en');
    setDoc(
      {
        ...createSampleDoc(),
        customQuick: [{ id: 'q1', name: '邮箱', insert: '邮箱：' }],
      },
      { clean: true, emit: false },
    );
    markConfigLoaded();

    const cfg = resetConfigToDefaults();
    expect(cfg.lang).toBe('en');
    expect(cfg.theme).toBe('xuan');
    expect(cfg.tone).toBe('light');
    expect(cfg.leading).toBe(2.05);
    expect(cfg.font).toBe('serif');
    expect(cfg.size).toBe(14.5);
    expect(cfg.ink).toBe(0);
    expect(cfg.rule).toBe('dashed');
    expect(cfg.autoLock).toBe(5);
    expect('undoSteps' in cfg).toBe(false);
    expect(cfg.lineNumbers).toBe(false);
    expect(cfg.showQuickbar).toBe(true);
    expect(cfg.quickOrder).toEqual(DEFAULT_CONFIG.quickOrder);
    expect(cfg.shortcuts).toEqual(DEFAULT_SHORTCUTS);
    expect(cfg.window).toEqual(win);
    expect('customQuick' in cfg).toBe(false);
    expect(getDoc().customQuick).toEqual([{ id: 'q1', name: '邮箱', insert: '邮箱：' }]);
    expect(toastState.text).toBe('Settings and theme restored to defaults');

    await vi.advanceTimersByTimeAsync(CONFIG_SAVE_DELAY_MS);
    await flushPromises();
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = spy.mock.calls[0][0];
    expect('window' in payload).toBe(false);
    expect(payload.theme).toBe('xuan');
    expect(payload.lang).toBe('en');
    expect(payload.quickOrder).toEqual(DEFAULT_CONFIG.quickOrder);
    // Mock backend keeps its on-disk window geometry when payload has no window.
    expect(b.state.config.window).toEqual(win);
    expect(b.state.config.theme).toBe('xuan');
  });
});

/* ============================ backup formatting ============================ */

describe('W5 backup list formatting helpers', () => {
  it('formatBackupSize renders B / KB / MB and guards invalid values', () => {
    expect(formatBackupSize(0)).toBe('0 B');
    expect(formatBackupSize(512)).toBe('512 B');
    expect(formatBackupSize(1023)).toBe('1023 B');
    expect(formatBackupSize(1024)).toBe('1.0 KB');
    expect(formatBackupSize(1536)).toBe('1.5 KB');
    expect(formatBackupSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatBackupSize(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBackupSize(-1)).toBe('—');
    expect(formatBackupSize(Number.NaN)).toBe('—');
  });

  it('formatBackupTime converts UTC timestamps to local YYYY-MM-DD HH:mm:ss and returns invalid input as-is', () => {
    const iso = '2026-01-02T03:04:05Z';
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, '0');
    const expected = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    expect(formatBackupTime(iso)).toBe(expected);
    expect(formatBackupTime('not-a-date')).toBe('not-a-date');
  });
});

/* ============================ drawer recovery section ============================ */

describe('W5 SettingsDrawer recovery section', () => {
  it('shows unset state, validates password without clearing/locking, shows one-time key, requires ack', async () => {
    const b = await bootUnlocked(seed({ recoveryKey: null }));
    const genSpy = vi.spyOn(b, 'generate_recovery_key');
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();

    expect(wrapper.find('#rec-status').text()).toBe('未设置 · 忘记主密码将无法找回');
    expect(wrapper.find('#btn-recovery').text()).toBe('生成恢复密钥');
    expect(wrapper.find('#btn-recovery').attributes('data-action')).toBe('generate');
    expect(wrapper.find('#rec-hint').text()).toContain('与主密码同权');

    await wrapper.find('#btn-recovery').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.find('.recovery-password-modal').exists()).toBe(true);
    expect(wrapper.find('.recovery-password-modal h2').text()).toBe('生成恢复密钥');
    expect(document.activeElement).toBe(wrapper.find('#m-recpw').element);

    // Empty submit shows inline error.
    await wrapper.find('#m-recsubmit').trigger('click');
    await flushPromises();
    expect(wrapper.find('#m-recerr').text()).toContain('请输入主密码');
    expect(genSpy).not.toHaveBeenCalled();

    // Wrong password: inline error, typed value preserved, still on app screen.
    await wrapper.find('#m-recpw').setValue('wrong');
    await wrapper.find('#m-recsubmit').trigger('click');
    await flushPromises();
    await nextTick();
    expect(genSpy).toHaveBeenCalledWith('wrong');
    expect(wrapper.find('#m-recerr').text()).toBe('主密码不正确');
    expect((wrapper.find('#m-recpw').element as HTMLInputElement).value).toBe('wrong');
    expect(wrapper.find('.recovery-password-modal').exists()).toBe(true);
    expect(authState.screen).toBe('app');
    expect(wrapper.find('.cm-editor').exists()).toBe(false);

    // Correct password → prepare only; key is shown but not active until commit.
    const genBefore = b.state.generation;
    await wrapper.find('#m-recpw').setValue(MASTER);
    await wrapper.find('#m-recsubmit').trigger('click');
    await flushPromises();
    await nextTick();
    const keyModal = wrapper.find('.recovery-key-modal');
    expect(keyModal.exists()).toBe(true);
    expect(keyModal.find('h2').text()).toBe('恢复密钥已生成');
    expect(keyModal.text()).toContain('只显示这一次');
    expect(keyModal.text()).toContain('不要和备份放在一起');
    expect(keyModal.text()).toContain('新恢复密钥尚未生效');
    expect(keyModal.text()).toContain('勾选并确认完成后生效');
    const key = wrapper.find('#m-reckey').text().trim();
    expect(key).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(authState.hasRecovery).toBe(false);
    expect(b.state.generation).toBe(genBefore);
    expect(b.state.rotationPending).toBe(true);
    expect(b.state.backups).toHaveLength(0);
    expect(document.activeElement).toBe(wrapper.find('#m-reccopy').element);
    expect((wrapper.find('#m-recack').element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.find('#m-recok').attributes('disabled')).toBeDefined();

    await wrapper.find('#m-recack').setValue(true);
    expect(wrapper.find('#m-recok').attributes('disabled')).toBeUndefined();
    await wrapper.find('#m-recok').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper.find('.recovery-key-modal').exists()).toBe(false);
    expect(authState.hasRecovery).toBe(true);
    expect(b.state.generation).toBe(genBefore + 1);
    expect(b.state.rotationPending).toBe(false);
    expect(b.state.backups).toHaveLength(1);
    expect(wrapper.find('#rec-status').text()).toBe('已设置 · 可用于重置主密码');
    expect(wrapper.find('#btn-recovery').text()).toBe('重新生成恢复密钥');
    expect(toastState.text).toBe('恢复密钥已生成');
    // The one-time key is never written into config.
    expect(JSON.stringify(appConfigStore.snapshot())).not.toContain(key.replace(/-/g, ''));
  });

  it('regenerate is two-phase: cancel leaves old key valid; commit invalidates old key', async () => {
    const b = await bootUnlocked(seed({ recoveryKey: KEY_A }));
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();
    expect(wrapper.find('#rec-status').text()).toBe('已设置 · 可用于重置主密码');
    expect(wrapper.find('#rec-hint').text()).toContain('确认完成后旧恢复密钥立即失效');
    expect(wrapper.find('#btn-recovery').text()).toBe('重新生成恢复密钥');

    // Cancel leaves hasRecovery unchanged and does not call backend.
    await wrapper.find('#btn-recovery').trigger('click');
    await flushPromises();
    expect(wrapper.find('.recovery-password-modal h2').text()).toBe('重新生成恢复密钥');
    expect(wrapper.find('.recovery-password-modal').text()).toContain('确认完成后旧恢复密钥才会失效');
    const buttons = wrapper.findAll('.recovery-password-modal .m-actions button');
    await buttons[0].trigger('click');
    await flushPromises();
    expect(wrapper.find('.recovery-password-modal').exists()).toBe(false);
    expect(authState.hasRecovery).toBe(true);

    // Wrong password keeps input, stays unlocked/app on screen, creates no pending.
    await wrapper.find('#btn-recovery').trigger('click');
    await flushPromises();
    await wrapper.find('#m-recpw').setValue('bad');
    await wrapper.find('#m-recsubmit').trigger('click');
    await flushPromises();
    expect(wrapper.find('#m-recerr').text()).toBe('主密码不正确');
    expect((wrapper.find('#m-recpw').element as HTMLInputElement).value).toBe('bad');
    expect(authState.screen).toBe('app');
    expect(wrapper.find('.recovery-password-modal').exists()).toBe(true);
    expect(b.state.rotationPending).toBe(false);

    // Correct password prepares a new key, but the old key is still valid.
    const genBefore = b.state.generation;
    await wrapper.find('#m-recpw').setValue(MASTER);
    await wrapper.find('#m-recsubmit').trigger('click');
    await flushPromises();
    await nextTick();
    const modal = wrapper.find('.recovery-key-modal');
    expect(modal.find('h2').text()).toBe('新的恢复密钥');
    expect(modal.text()).toContain('新恢复密钥尚未生效，旧恢复密钥仍然有效');
    expect(modal.text()).toContain('旧密钥立即失效');
    const newKey = wrapper.find('#m-reckey').text().trim();
    expect(newKey).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(newKey).not.toBe(KEY_A);
    expect(b.state.generation).toBe(genBefore);
    expect((await b.unlock_recovery(KEY_A)).hasRecovery).toBe(true);
    await expect(b.unlock_recovery(newKey)).rejects.toMatchObject({ code: 'RECOVERY_KEY_INCORRECT' });

    // Not acknowledged → still disabled; commit applies the rotation.
    expect(wrapper.find('#m-recok').attributes('disabled')).toBeDefined();
    await wrapper.find('#m-recack').setValue(true);
    await wrapper.find('#m-recok').trigger('click');
    await flushPromises();
    expect(wrapper.find('.recovery-key-modal').exists()).toBe(false);
    expect(toastState.text).toBe('恢复密钥已重新生成，旧密钥已失效');
    expect(authState.hasRecovery).toBe(true);
    expect(b.state.generation).toBe(genBefore + 1);
    await expect(b.unlock_recovery(KEY_A)).rejects.toMatchObject({ code: 'RECOVERY_KEY_INCORRECT' });
    expect((await b.unlock_recovery(newKey)).generation).toBe(genBefore + 1);
  });
});

/* ============================ shortcuts recording ============================ */

describe('W5 SettingsDrawer shortcut recording', () => {
  it('records valid combos, rejects fixed/conflict/invalid, cancels on Esc/blur/click elsewhere, restores defaults', async () => {
    await bootUnlocked();
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();
    await nextTick();

    const bold = () => wrapper!.find('.sc-btn[data-sc="bold"]');
    expect(wrapper.findAll('.sc-btn')).toHaveLength(8);
    expect(bold().text()).toBe('Ctrl+B');

    await bold().trigger('click');
    expect(bold().classes()).toContain('listening');
    expect(bold().text()).toBe('请按组合键…');

    // Fixed shortcut is rejected and keeps listening.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(toastState.text).toContain('固定');
    expect(bold().classes()).toContain('listening');

    // Duplicate of another action is rejected.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(toastState.text).toContain('冲突');
    expect(bold().classes()).toContain('listening');

    // Bare key is rejected.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    await nextTick();
    expect(toastState.text).toBe('快捷键需包含 Ctrl 或 Alt，或使用 F1–F12');
    expect(bold().classes()).toContain('listening');

    // Esc cancels recording without changing the combo.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await nextTick();
    expect(bold().classes()).not.toContain('listening');
    expect(bold().text()).toBe('Ctrl+B');

    // Valid combo is stored.
    await bold().trigger('click');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(bold().classes()).not.toContain('listening');
    expect(bold().text()).toBe('Ctrl+Alt+B');
    expect(appConfigStore.config.shortcuts.bold).toBe('Ctrl+Alt+B');
    expect(toastState.text).toContain('快捷键已更新');

    // Click elsewhere (inside drawer or outside) cancels recording.
    const italic = () => wrapper!.find('.sc-btn[data-sc="italic"]');
    await italic().trigger('click');
    expect(italic().classes()).toContain('listening');
    wrapper.find('.drawer-title').element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await nextTick();
    expect(italic().classes()).not.toContain('listening');
    expect(italic().text()).toBe('Ctrl+I');

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await italic().trigger('click');
    expect(italic().classes()).toContain('listening');
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await nextTick();
    expect(italic().classes()).not.toContain('listening');

    // Plain click elsewhere (no mousedown) also cancels recording.
    await italic().trigger('click');
    expect(italic().classes()).toContain('listening');
    await wrapper.find('.drawer-title').trigger('click');
    await nextTick();
    expect(italic().classes()).not.toContain('listening');
    expect(italic().text()).toBe('Ctrl+I');

    // Window blur cancels recording.
    await italic().trigger('click');
    expect(italic().classes()).toContain('listening');
    window.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(italic().classes()).not.toContain('listening');

    // Restore defaults.
    await wrapper.find('#btn-reset-shortcuts').trigger('click');
    await nextTick();
    expect(bold().text()).toBe('Ctrl+B');
    expect(appConfigStore.config.shortcuts).toEqual(DEFAULT_SHORTCUTS);
    expect(toastState.text).toBe('快捷键已恢复默认');
  });
});

/* ============================ data & backups section ============================ */

describe('W5 SettingsDrawer data & backups', () => {
  const backups: MockBackupSeed[] = Array.from({ length: 12 }, (_, i) => ({
    name: `backup-${i}.vault`,
    timestamp: `2026-01-${String(20 - i).padStart(2, '0')}T03:04:05Z`,
    size: i === 0 ? 12 * 1024 : i === 1 ? 5 * 1024 * 1024 : 512 + i,
    generation: 20 - i,
    hasRecovery: true,
    corrupt: i === 1,
  }));

  it('shows custom data dir, latest 2 backups with local time / size / corrupt tag, opens dir', async () => {
    const b = resetMockBridge(
      seed({
        dataDir: 'D:\\xin-lock-lite-DATA',
        isCustom: true,
        defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
        backups,
      }),
    );
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();

    expect(wrapper.find('.data-dir').text()).toBe('D:\\xin-lock-lite-DATA');
    const text = wrapper.find('#drawer').text();
    expect(text).toContain('自定义目录');
    expect(wrapper.find('#btn-reset-data').exists()).toBe(true);
    expect(wrapper.find('#btn-change-data').exists()).toBe(true);
    expect(wrapper.find('#btn-open-data').exists()).toBe(true);
    expect(text).not.toContain('便携模式');
    expect(text).toContain('滚动备份 · 保留最近 2 份');
    const rows = wrapper.findAll('.bk-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].find('.bk-time').text()).toBe(formatBackupTime(backups[0].timestamp));
    expect(rows[0].find('.bk-size').text()).toBe('12.0 KB');
    expect(rows[1].find('.bk-tag.bad').text()).toBe('不可用');
    expect(rows[1].find('.bk-size').text()).toBe('5.0 MB');
 // Backup file names are never displayed ().
    expect(text).not.toContain('backup-0.vault');

    expect(b.state.openDataDirCalls).toBe(0);
    await wrapper.find('#btn-open-data').trigger('click');
    await flushPromises();
    expect(b.state.openDataDirCalls).toBe(1);
  });

  it('shows empty copy when there are no backups', async () => {
    resetMockBridge(seed({ backups: [] }));
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();
    expect(wrapper.findAll('.bk-row')).toHaveLength(0);
    expect(wrapper.find('#drawer').text()).toContain('暂无备份');
  });

  it('shows non-blocking error copy and failure toast when bridge calls fail', async () => {
    const b = resetMockBridge(seed());
    vi.spyOn(b, 'get_data_dir').mockRejectedValue(new Error('disk'));
    vi.spyOn(b, 'list_backups').mockRejectedValue(new Error('disk'));
    vi.spyOn(b, 'open_data_dir').mockRejectedValue(new Error('no-shell'));
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();
    expect(wrapper.find('#drawer').text()).toContain('无法读取数据目录');
    expect(wrapper.find('#drawer').text()).toContain('无法读取备份列表');
    await wrapper.find('#btn-open-data').trigger('click');
    await flushPromises();
    expect(toastState.text).toBe('无法打开数据目录');
    expect(getActiveBridge()).toBe(b);
  });
});

/* ============================ drawer shell/a11y ============================ */

describe('W5 SettingsDrawer shell', () => {
  it('mounts with the prototype IDs, focus on close button, available controls and about copy', async () => {
    resetMockBridge(seed());
    const prev = document.createElement('button');
    document.body.appendChild(prev);
    prev.focus();
    wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
    await flushPromises();
    await nextTick();
    await nextTick();
    expect(wrapper.find('#drawer').exists()).toBe(true);
    expect(wrapper.find('#drawer-mask').exists()).toBe(true);
    expect(wrapper.find('#rec-status').text()).toBe('未设置 · 忘记主密码将无法找回');
    expect(document.activeElement).toBe(wrapper.find('#drawer-close').element);

    // Drawer closes via Escape when no inner modal is open.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await nextTick();
    expect(wrapper.emitted('close')).toBeTruthy();

    // About: name and version only.
    const text = wrapper.find('#drawer').text();
    expect(wrapper.find('.about-name').text()).toContain('xin-lock-lite · 鑫锁.lite');
    expect(wrapper.find('.about-ver').text()).toBe('v0.1.2');
    expect(wrapper.find('.about-mail').exists()).toBe(false);
    expect(text).not.toContain('技术栈');
    expect(text).not.toContain('未加密原型');
  });
});
