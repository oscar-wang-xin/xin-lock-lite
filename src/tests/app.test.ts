import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import App from '../src/App.vue';
import { appConfigStore } from '../src/features/settings/store.ts';
import { DEFAULT_CONFIG } from '../src/features/settings/index.ts';
import { getActiveModelLines } from '../src/editor/session.ts';
import { createSampleDoc } from '../src/editor/doc.ts';
import { resetMockBridge } from '../src/bridge.ts';
import {
  authState,
  resetAuthForTests,
  unlockWithPassword,
} from '../src/features/auth/store.ts';

let wrapper: VueWrapper | null = null;

async function settle(): Promise<void> {
  await nextTick();
  await nextTick();
}

/** Seed a mock vault with the /sample doc, mount App and unlock through the gate. */
async function mountUnlocked(): Promise<VueWrapper> {
  resetMockBridge({
    exists: true,
    password: 'master',
    recoveryKey: '0123-4567-89AB-CDEF-GHJK-MNMT',
    doc: createSampleDoc(),
  });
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

beforeEach(() => {
  resetAuthForTests();
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
});

afterEach(() => {
  resetAuthForTests();
  resetMockBridge();
  wrapper?.unmount();
  wrapper = null;
  appConfigStore.replaceConfig(DEFAULT_CONFIG);
});

describe('W1 shell (App.vue) — default 宣纸 · 墨松 · 浅色', () => {
  it('renders titlebar / tabbar / searchbar / paper / statusbar / quickbar', async () => {
    wrapper = await mountUnlocked();

    expect(document.documentElement.dataset.theme).toBe('xuan');
    expect(document.documentElement.dataset.tone).toBe('light');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.documentElement.style.getPropertyValue('--lh')).toBe('29.5px');
    expect(document.documentElement.style.getPropertyValue('--fs')).toBe('14.5px');

    const tb = wrapper.find('.titlebar');
    expect(tb.exists()).toBe(true);
    expect(tb.find('.seal').text()).toBe('鑫');
    expect(tb.find('.brand').text()).toBe('xin-lock-lite');
    expect(tb.find('.subtitle').text()).toBe('鑫锁.lite · 本地加密');
    expect(tb.find('.lock-pill').text()).toBe('已加密 · 仅本机');
    expect(tb.findAll('.tb-btn').map((b) => b.text())).toEqual(['配置', '锁定', '']);
    expect(tb.find('[data-win="min"]').exists()).toBe(true);
    expect(tb.find('[data-win="max"]').exists()).toBe(true);
    expect(tb.find('[data-win="close"]').exists()).toBe(true);

    expect(wrapper.find('.tab.on .tab-name').text()).toBe('密码本');
    expect(wrapper.find('.tab-add').exists()).toBe(true);
    expect(wrapper.find('.tabbar-end').text()).toBe('自由书写 · 无分类 · 无必填项');

    const input = wrapper.find('.searchbar input');
    expect(input.attributes('placeholder')).toBe('输入文字，搜索所有标签页…');
    expect(wrapper.find('.esc-key').text()).toBe('Esc');

    expect(wrapper.find('.watermark').text()).toBe('鑫');
    expect(wrapper.find('.paper').classes()).not.toContain('lnon');
    expect(wrapper.find('.paper').attributes('data-rule')).toBe('dashed');
    const host = wrapper.find('.editor-host');
    expect(host.exists()).toBe(true);
    expect(host.find('.cm-editor').exists()).toBe(true);

 // Sample body lives in the editor model (renders it via CodeMirror)
    const lines = getActiveModelLines();
    expect(lines.filter((l) => l.kind === 'text').length).toBe(13);
    expect(lines.some((l) => l.kind === 'divider')).toBe(true);
    expect(lines.find((l) => l.old)?.text).toBe('账号：xiaoman_88');
    const boldLine = lines.find((l) => l.text.includes('重点内容'));
    expect(boldLine?.styles?.some((sp) => sp.k === 'b')).toBe(true);
    expect(lines.find((l) => l.text.startsWith('2026-12-28'))?.text).toContain('京东 · 家用日常');
    expect(lines.find((l) => l.text.startsWith('网址：'))?.text).toBe('网址：https://www.jd.com');

    expect(wrapper.find('.status-left').text()).toBe('Ctrl+F 搜索 ｜ Ctrl+Shift+X 划掉续行 ｜ Ctrl+Shift+L 分隔线 ｜ Ctrl+Enter 新行 ｜ 双击标签改名');
    const mid = wrapper.find('.status-mid');
    expect(mid.text()).toContain('密码 2');
    expect(mid.text()).toContain('字母+数字+符号 1');
    expect(mid.text()).toContain('字母+数字 1');
    expect(wrapper.find('.status-right').text()).toContain('已保存');
    expect(wrapper.find('.lockstate').text()).toBe('5 分钟锁定');
    expect(wrapper.find('.lockstate .dot').exists()).toBe(true);

    expect(wrapper.find('.quickbar').exists()).toBe(true);
    expect(wrapper.find('.quick-label').text()).toBe('快捷输入');
    expect(wrapper.findAll('.quickbtn').length).toBe(11); // 7 tokens + 1 template + 3 formats
    expect(wrapper.findAll('.quickbtn[data-tok]').map((b) => b.text())).toEqual(['新行', '日期', '网址：', '账号：', '密码：', '备注：', '分隔线']);
    expect(wrapper.find('.quickbtn[data-tok="newline"]').attributes('title')).toBe('插入 新行');
    expect(wrapper.find('.quickbtn[data-tok="divider"]').attributes('title')).toBe('插入 分隔线');
    expect(wrapper.find('.quickbtn[data-tok="newline"]').attributes('data-quick')).toBe('newline');
    expect(wrapper.find('.quickbtn[data-tok="divider"]').attributes('data-quick')).toBe('divider');
    expect(wrapper.findAll('.quickbtn[data-fmt]').map((b) => b.text())).toEqual(['B加粗', 'I斜体', 'S删除线']);
    expect(wrapper.find('.quickcollapse').text()).toBe('收起');
  });

  it('placeholder clicks do not throw and leave the shell intact', async () => {
    wrapper = await mountUnlocked();
    await wrapper.find('#btn-settings').trigger('click');
    await wrapper.find('[data-win="close"]').trigger('click');
    await wrapper.find('.lockstate').trigger('click');
    expect(wrapper.find('.titlebar').exists()).toBe(true);
  });
});

describe('W1 shell — reactive theme / tone / lang / typography switches', () => {
  it('applies 夜墨 + dark tone + English + 楷体/16px/紧凑 + solid rules + line numbers', async () => {
    wrapper = await mountUnlocked();

    appConfigStore.setConfig({
      theme: 'ye',
      tone: 'dark',
      lang: 'en',
      font: 'kai',
      size: 16,
      leading: 1.65,
      ink: 3,
      rule: 'solid',
      lineNumbers: true,
    });
    await settle();

    const root = document.documentElement;
    expect(root.dataset.theme).toBe('ye');
    expect(root.dataset.tone).toBe('dark');
    expect(root.lang).toBe('en');
    expect(root.style.getPropertyValue('--fs')).toBe('16px');
    expect(root.style.getPropertyValue('--lh')).toBe('26.5px');
    expect(root.style.getPropertyValue('--ff-body')).toContain('KaiTi');
    expect(root.style.getPropertyValue('--body-ink')).toBe('#E08575');
    expect(root.style.colorScheme).toBe('dark');

    expect(wrapper.find('.subtitle').text()).toBe('Local encryption');
    expect(wrapper.findAll('.tb-btn').map((b) => b.text())).toEqual(['Settings', 'Lock', '']);
    expect(wrapper.find('.lock-pill').text()).toBe('Encrypted · This device only');
    expect(wrapper.find('.searchbar input').attributes('placeholder')).toBe('Type to search all tabs…');
    expect(wrapper.find('.tab-name').text()).toBe('Password Book'); // preset name follows UI language
    expect(wrapper.find('.tabbar-end').text()).toBe('Free writing · no categories · no required fields');
    expect(wrapper.find('.status-left').text()).toBe('Ctrl+F Search | Ctrl+Shift+X Strike | Ctrl+Shift+L Divider | Ctrl+Enter New line | dbl-click tab: rename');
    expect(wrapper.find('.lockstate').text()).toBe('Lock in 5 min');
    expect(wrapper.find('.status-right').text()).toContain('Saved');
    expect(wrapper.find('.status-mid').text()).toContain('Passwords 2');
    expect(wrapper.find('.quick-label').text()).toBe('Quick input');
    expect(wrapper.find('.quickcollapse').text()).toBe('Hide');
    expect(wrapper.findAll('.quickbtn[data-fmt]').map((b) => b.text())).toEqual(['BBold', 'IItalic', 'SStrikethrough']);

    expect(wrapper.find('.paper').classes()).toContain('lnon');
    expect(wrapper.find('.paper').attributes('data-rule')).toBe('solid');

    // Back to Chinese
    appConfigStore.setConfig({ lang: 'zh' });
    await settle();
    expect(root.lang).toBe('zh-CN');
    expect(wrapper.find('.subtitle').text()).toBe('鑫锁.lite · 本地加密');
    expect(wrapper.find('.lockstate').text()).toBe('5 分钟锁定');
  });

  it('rule none hides the rules layer; showQuickbar false hides quickbar; autoLock 0 shows off', async () => {
    wrapper = await mountUnlocked();
    appConfigStore.setConfig({ theme: 'xuan', tone: 'light', rule: 'none', showQuickbar: false, autoLock: 0 });
    await settle();
    expect(document.documentElement.dataset.theme).toBe('xuan');
    expect(document.documentElement.dataset.tone).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--lh')).toBe('29.5px');
    expect(wrapper.find('.paper').attributes('data-rule')).toBe('none');
    expect(wrapper.find('.quickbar').exists()).toBe(false);
    expect(wrapper.find('.lockstate').classes()).toContain('off');
    expect(wrapper.find('.lockstate').text()).toBe('自动锁定已关');
    expect(wrapper.find('.editor-host .cm-editor').exists()).toBe(true);
  });
});
