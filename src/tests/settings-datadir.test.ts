import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import SettingsDrawer from '../src/ui/SettingsDrawer.vue';
import { appConfigStore } from '../src/features/settings/store.ts';
import {
  DEFAULT_CONFIG,
  cloneConfig,
  discardPendingConfigSave,
  resetConfigPersistenceForTests,
} from '../src/features/settings/index.ts';
import { getActiveBridge, resetMockBridge, type MockSeed } from '../src/bridge.ts';
import { createSampleDoc } from '../src/editor/doc.ts';
import { resetAuthForTests } from '../src/features/auth/store.ts';
import { hideToast, toastState } from '../src/features/ui/toast.ts';
import { setLang } from '../src/i18n/index.ts';

function seed(overrides: MockSeed = {}): MockSeed {
  return {
    exists: true,
    password: 'master',
    recoveryKey: null,
    doc: createSampleDoc(),
    ...overrides,
  };
}

async function mountDrawer(s: MockSeed) {
  const b = resetMockBridge(s);
  appConfigStore.replaceConfig(cloneConfig(DEFAULT_CONFIG));
  wrapper = mount(SettingsDrawer, { props: { open: true }, attachTo: document.body });
  await flushPromises();
  await nextTick();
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
  appConfigStore.replaceConfig(cloneConfig(DEFAULT_CONFIG));
  setLang('zh');
  hideToast();
  document.body.innerHTML = '';
});

beforeEach(() => {
  resetConfigPersistenceForTests();
  resetAuthForTests();
  appConfigStore.replaceConfig(cloneConfig(DEFAULT_CONFIG));
  setLang('zh');
  hideToast();
});

describe('D-063 data folder settings', () => {
  it('default state: default mode, change/open buttons, reset hidden, texts', async () => {
    await mountDrawer(seed());
    expect(wrapper!.find('.data-dir').text()).toBe('mock://xin-lock-lite');
    const text = wrapper!.find('#drawer').text();
    expect(text).toContain('默认目录');
    expect(text).not.toContain('自定义目录');
    expect(wrapper!.find('#btn-change-data').exists()).toBe(true);
    expect(wrapper!.find('#btn-open-data').exists()).toBe(true);
    expect(wrapper!.find('#btn-reset-data').exists()).toBe(false);
    expect(text).toContain('更改目录…');
    expect(text).toContain('打开目录');
    expect(text).toContain('滚动备份 · 保留最近 2 份');
    expect(text).toContain('整库加密 · 复制目录即备份');
  });

  it('change: cancelled picker does nothing; pick failure shows toast', async () => {
    const b = await mountDrawer(seed({ pickFolderResult: null }));
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    expect(b.state.pickFolderCalls).toBe(1);
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(toastState.text).toBe('');

    vi.spyOn(getActiveBridge(), 'pick_folder').mockRejectedValueOnce(new Error('io'));
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    expect(toastState.text).toBe('更改数据目录失败');
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
  });

  it('change: picking the current folder shows toast and no modal', async () => {
    const b = await mountDrawer(
      seed({ dataDir: 'D:\\CURRENT', pickFolderResult: 'D:\\CURRENT\\' }),
    );
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    expect(toastState.text).toBe('已是当前数据目录');
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(b.state.changeDataDirCalls).toEqual([]);
  });

  it('change: new folder modal copy, focus, cancel, confirm, toast and state', async () => {
    const b = await mountDrawer(seed({ pickFolderResult: 'D:\\xin-lock-lite-New\\' }));
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    await nextTick();
    const dialog = wrapper!.find('#change-data-dir-dialog');
    expect(dialog.exists()).toBe(true);
    expect(dialog.attributes('role')).toBe('dialog');
    expect(dialog.attributes('aria-modal')).toBe('true');
    const text = dialog.text();
    expect(text).toContain('更改数据目录');
    expect(text).toContain('· 所选目录没有账册 → 把当前账册、设置与备份复制过去并切换');
    expect(text).toContain('· 所选目录已有账册 → 直接使用该目录的账册，不复制当前数据');
    expect(text).toContain('原目录都会保留不动；切换后重启应用生效。');
    expect(text).not.toContain('正式版先打开系统文件夹选择框');
    expect(text).toContain('选中目录');
    expect(dialog.find('.mdir code').text()).toBe('D:\\xin-lock-lite-New\\');
    expect(dialog.find('#change-data-dir-cancel').text()).toBe('取消');
    expect(dialog.find('#change-data-dir-confirm').text()).toBe('确认更改');
    expect(document.activeElement).toBe(dialog.find('#change-data-dir-confirm').element);

    // cancel → no bridge call, modal closed
    await dialog.find('#change-data-dir-cancel').trigger('click');
    await nextTick();
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(b.state.changeDataDirCalls).toEqual([]);

    // open again and confirm
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    await nextTick();
    await wrapper!.find('#change-data-dir-confirm').trigger('click');
    await flushPromises();
    await nextTick();
    expect(b.state.changeDataDirCalls).toEqual(['D:\\xin-lock-lite-New\\']);
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(toastState.text).toBe('已切换数据目录（重启后生效）');
    expect(b.state.dataDir).toBe('D:\\xin-lock-lite-New\\');
    await flushPromises();
    await nextTick();
    expect(wrapper!.find('.data-dir').text()).toBe('D:\\xin-lock-lite-New\\');
    expect(wrapper!.find('#drawer').text()).toContain('自定义目录');
    expect(wrapper!.find('#btn-reset-data').exists()).toBe(true);
  });

  it('change: bridge rejection shows failure toast and reloads current dir', async () => {
    const b = await mountDrawer(
      seed({ pickFolderResult: 'D:\\xin-lock-lite-New', failChangeDataDir: true }),
    );
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    await nextTick();
    await wrapper!.find('#change-data-dir-confirm').trigger('click');
    await flushPromises();
    await nextTick();
    expect(b.state.changeDataDirCalls).toEqual(['D:\\xin-lock-lite-New']);
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(toastState.text).toBe('更改数据目录失败');
    expect(wrapper!.find('.data-dir').text()).toBe('mock://xin-lock-lite');
    expect(wrapper!.find('#drawer').text()).toContain('默认目录');
  });

  it('restore default: modal copy, focus, cancel, confirm, toast and state', async () => {
    const b = await mountDrawer(
      seed({
        dataDir: 'D:\\xin-lock-lite-DATA',
        isCustom: true,
        defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
      }),
    );
    expect(wrapper!.find('.data-dir').text()).toBe('D:\\xin-lock-lite-DATA');
    expect(wrapper!.find('#btn-reset-data').exists()).toBe(true);

    await wrapper!.find('#btn-reset-data').trigger('click');
    await flushPromises();
    await nextTick();
    const dialog = wrapper!.find('#reset-data-dir-dialog');
    expect(dialog.exists()).toBe(true);
    expect(dialog.attributes('aria-modal')).toBe('true');
    const text = dialog.text();
    expect(text).toContain('恢复默认数据目录');
    expect(text).toContain(
      '将把数据目录恢复为默认的「D:\\xin-lock-lite-DEFAULT」。若默认目录没有账册，会把当前账册、设置与备份复制过去；原目录保留不动。切换后重启应用生效。',
    );
    expect(dialog.find('#reset-data-dir-cancel').text()).toBe('取消');
    expect(dialog.find('#reset-data-dir-confirm').text()).toBe('恢复默认目录');
    expect(document.activeElement).toBe(dialog.find('#reset-data-dir-confirm').element);

    await dialog.find('#reset-data-dir-cancel').trigger('click');
    await nextTick();
    expect(wrapper!.find('#reset-data-dir-dialog').exists()).toBe(false);
    expect(b.state.resetDataDirCalls).toBe(0);
    expect(wrapper!.find('.data-dir').text()).toBe('D:\\xin-lock-lite-DATA');

    await wrapper!.find('#btn-reset-data').trigger('click');
    await flushPromises();
    await nextTick();
    await wrapper!.find('#reset-data-dir-confirm').trigger('click');
    await flushPromises();
    await nextTick();
    expect(b.state.resetDataDirCalls).toBe(1);
    expect(wrapper!.find('#reset-data-dir-dialog').exists()).toBe(false);
    expect(toastState.text).toBe('已恢复默认数据目录（重启后生效）');
    expect(b.state.dataDir).toBe('D:\\xin-lock-lite-DEFAULT');
    await flushPromises();
    await nextTick();
    expect(wrapper!.find('.data-dir').text()).toBe('D:\\xin-lock-lite-DEFAULT');
    expect(wrapper!.find('#drawer').text()).toContain('默认目录');
    expect(wrapper!.find('#btn-reset-data').exists()).toBe(false);
  });

  it('restore default: bridge rejection shows failure toast and stays custom', async () => {
    const b = await mountDrawer(
      seed({
        dataDir: 'D:\\xin-lock-lite-DATA',
        isCustom: true,
        defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
        failResetDataDir: true,
      }),
    );
    await wrapper!.find('#btn-reset-data').trigger('click');
    await flushPromises();
    await nextTick();
    await wrapper!.find('#reset-data-dir-confirm').trigger('click');
    await flushPromises();
    await nextTick();
    expect(b.state.resetDataDirCalls).toBe(1);
    expect(wrapper!.find('#reset-data-dir-dialog').exists()).toBe(false);
    expect(toastState.text).toBe('恢复默认数据目录失败');
    expect(wrapper!.find('.data-dir').text()).toBe('D:\\xin-lock-lite-DATA');
    expect(wrapper!.find('#drawer').text()).toContain('自定义目录');
    expect(wrapper!.find('#btn-reset-data').exists()).toBe(true);
  });

  it('shows customUnavailable alert with fallback default dir', async () => {
    await mountDrawer(
      seed({
        dataDir: 'D:\\FALLBACK',
        defaultDataDir: 'D:\\FALLBACK',
        isCustom: false,
        customUnavailable: true,
        customPath: 'Z:\\GONE',
      }),
    );
    const alert = wrapper!.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toBe('自定义目录不可用，已回退默认目录');
    expect(alert.attributes('title')).toBe('Z:\\GONE');
    expect(wrapper!.find('.data-dir').text()).toBe('D:\\FALLBACK');
    expect(wrapper!.find('#btn-reset-data').exists()).toBe(false);
  });

  it('English copy for change / restore default flow', async () => {
    setLang('en');
    const b = await mountDrawer(
      seed({
        dataDir: 'D:\\xin-lock-lite-DATA',
        isCustom: true,
        defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
        pickFolderResult: 'D:\\xin-lock-lite-New',
      }),
    );
    const text = wrapper!.find('#drawer').text();
    expect(text).toContain('Custom folder');
    expect(text).toContain('Change folder…');
    expect(text).toContain('Restore default folder');
    expect(text).toContain('Open folder');

    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    await nextTick();
    const dialog = wrapper!.find('#change-data-dir-dialog');
    expect(dialog.text()).toContain('Change data folder');
    expect(dialog.text()).toContain('Selected folder');
    expect(dialog.find('#change-data-dir-confirm').text()).toBe('Confirm change');
    expect(dialog.find('#change-data-dir-cancel').text()).toBe('Cancel');
    await dialog.find('#change-data-dir-confirm').trigger('click');
    await flushPromises();
    await nextTick();
    expect(toastState.text).toBe('Data folder changed (takes effect after restart)');
    expect(b.state.dataDir).toBe('D:\\xin-lock-lite-New');

    // reset modal in English
    await flushPromises();
    await nextTick();
    await wrapper!.find('#btn-reset-data').trigger('click');
    await flushPromises();
    await nextTick();
    const resetDialog = wrapper!.find('#reset-data-dir-dialog');
    expect(resetDialog.text()).toContain('Restore default data folder');
    expect(resetDialog.text()).toContain(
      'Restore the data folder to the default “D:\\xin-lock-lite-DEFAULT”. If the default folder has no vault, the current vault, settings and backups are copied there; the original folder is kept untouched. The app restarts to apply.',
    );
    expect(resetDialog.find('#reset-data-dir-confirm').text()).toBe('Restore default folder');
  });

  it('Esc / mask closes only the modal, not the drawer', async () => {
    const closeSpy = vi.fn();
    const b = resetMockBridge(
      seed({
        dataDir: 'D:\\xin-lock-lite-DATA',
        isCustom: true,
        defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
        pickFolderResult: 'D:\\xin-lock-lite-New',
      }),
    );
    appConfigStore.replaceConfig(cloneConfig(DEFAULT_CONFIG));
    wrapper = mount(SettingsDrawer, {
      props: { open: true },
      attachTo: document.body,
      attrs: { onClose: closeSpy },
    });
    await flushPromises();
    await nextTick();
    await nextTick();

    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(wrapper!.find('#drawer').classes()).toContain('open');
    expect(closeSpy).not.toHaveBeenCalled();
    expect(b.state.changeDataDirCalls).toEqual([]);

    // mask mousedown.self closes change modal only
    await wrapper!.find('#btn-change-data').trigger('click');
    await flushPromises();
    await nextTick();
    const mask = wrapper!.find('#change-data-dir-dialog').element.parentElement as HTMLElement;
    expect(mask.classList.contains('modal-mask')).toBe(true);
    mask.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await nextTick();
    expect(wrapper!.find('#change-data-dir-dialog').exists()).toBe(false);
    expect(wrapper!.find('#drawer').classes()).toContain('open');
    expect(closeSpy).not.toHaveBeenCalled();

    // Esc closes reset modal only as well
    await wrapper!.find('#btn-reset-data').trigger('click');
    await flushPromises();
    await nextTick();
    expect(wrapper!.find('#reset-data-dir-dialog').exists()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    expect(wrapper!.find('#reset-data-dir-dialog').exists()).toBe(false);
    expect(wrapper!.find('#drawer').classes()).toContain('open');
    expect(closeSpy).not.toHaveBeenCalled();
    expect(b.state.resetDataDirCalls).toBe(0);
  });
});
