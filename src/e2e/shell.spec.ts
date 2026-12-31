import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { gotoSeededApp } from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/w1-shots');

test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(120);
}

async function setConfig(page: Page, patch: Record<string, unknown>): Promise<void> {
  await page.evaluate((p) => {
    const w = window as unknown as { __xinlock_lite?: { setConfig: (x: Record<string, unknown>) => unknown } };
    if (!w.__xinlock_lite) throw new Error('window.__xinlock_lite hook missing');
    w.__xinlock_lite.setConfig(p);
  }, patch);
  await page.waitForTimeout(60);
}

async function cssVar(page: Page, name: string): Promise<string> {
  return page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
}

test('01 default theme (宣纸 · 墨松, light window) renders and matches the baseline', async ({ page }) => {
  await gotoSeededApp(page);
  await settle(page);

  // key elements visible
  for (const sel of ['.titlebar', '.tabbar', '.searchbar', '.paper-wrap', '.status', '.quickbar']) {
    await expect(page.locator(sel).first()).toBeVisible();
  }
  await expect(page.locator('.titlebar .seal')).toHaveText('鑫');
  await expect(page.locator('.titlebar .brand')).toHaveText('xin-lock-lite');
  await expect(page.locator('.titlebar .subtitle')).toHaveText('鑫锁.lite · 本地加密');
  await expect(page.locator('.lock-pill')).toHaveText('已加密 · 仅本机');
  await expect(page.locator('.tab.on .tab-name')).toHaveText('密码本');
  await expect(page.locator('.paper-wrap .watermark')).toHaveText('鑫');
  await expect(page.locator('.cm-div-diamond')).toBeVisible();
  await expect(page.locator('.cm-line.cm-old')).toHaveCount(1);
  await expect(page.locator('.cm-fm-b')).toHaveText('重点内容');
  await expect(page.locator('.cm-fm-i')).toHaveText('Italic text');
  await expect(page.locator('.cm-fm-s')).toHaveText('已作废条目');

  // no horizontal scroll
  const overflow = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    docClient: document.documentElement.clientWidth,
    bodyScroll: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.docScroll).toBeLessThanOrEqual(overflow.innerWidth);
  expect(overflow.bodyScroll).toBeLessThanOrEqual(overflow.innerWidth);

  // dataset + CSS variables
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('xuan');
  expect(await page.evaluate(() => document.documentElement.dataset.tone)).toBe('light');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');
  expect(await cssVar(page, '--paper')).toBe('#F5F0E5');
  expect(await cssVar(page, '--paper2')).toBe('#ECE4D4');
  expect(await cssVar(page, '--bar1')).toBe('#E8F0EC');
  expect(await cssVar(page, '--bar2')).toBe('#D6E3DD');
  expect(await cssVar(page, '--bar-on')).toBe('#24211C');
  expect(await cssVar(page, '--ink')).toBe('#24211C');
  expect(await cssVar(page, '--seal')).toBe('#A33A2B');
  expect(await cssVar(page, '--fs')).toBe('14.5px');
  expect(await cssVar(page, '--lh')).toBe('29.5px');
  expect(await cssVar(page, '--ff-body')).toContain('Songti SC');
  expect(await cssVar(page, '--body-ink')).toBe('#24211C');

  // computed colors / geometry
  expect(await page.locator('.paper-wrap').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(245, 240, 229)');
  expect(await page.locator('.paper').getAttribute('data-rule')).toBe('dashed');
  expect(await page.locator('.cm-scroller').evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('data:image/svg+xml');
  expect(await page.locator('.cm-line').first().evaluate((el) => getComputedStyle(el).lineHeight)).toBe('29.5px');
  expect(await page.locator('.paper').evaluate((el) => getComputedStyle(el).position)).toBe('relative');

  const boxes = await page.evaluate(() => {
    const rect = (s: string) => {
      const r = document.querySelector(s)!.getBoundingClientRect();
      return { w: r.width, h: r.height, top: r.top, left: r.left };
    };
    return { win: rect('.window'), tb: rect('.titlebar'), tabs: rect('.tabbar'), search: rect('.searchbar'), status: rect('.status') };
  });
  expect(boxes.win.w).toBeCloseTo(1260, 0);
  expect(boxes.win.h).toBeCloseTo(860, 0);
  expect(boxes.tb.h).toBeCloseTo(44, 0);
  expect(boxes.tabs.h).toBeCloseTo(40, 0);
  expect(boxes.search.h).toBeCloseTo(40, 0);
  expect(boxes.status.h).toBeGreaterThanOrEqual(30);

  await page.screenshot({ path: path.join(shotsDir, '01-default-light.png') });
});

test('02 dark template (夜墨 + dark tone) and light template (宣纸 + light tone) switch CSS tokens', async ({ page }) => {
  await gotoSeededApp(page);
  await settle(page);
  await setConfig(page, { theme: 'ye', tone: 'dark' });
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('ye');
  expect(await page.evaluate(() => document.documentElement.dataset.tone)).toBe('dark');
  expect(await cssVar(page, '--paper')).toBe('#1D2521');
  expect(await cssVar(page, '--bar1')).toBe('#161F1B');
  expect(await cssVar(page, '--bar2')).toBe('#101714');
  expect(await cssVar(page, '--seal')).toBe('#BE4234');
  expect(await cssVar(page, '--seal-deep')).toBe('#D77664');
  expect(await cssVar(page, '--body-ink')).toBe('#E8DFCB');
  expect(await page.locator('.paper-wrap').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(29, 37, 33)');
  expect(await page.locator('.titlebar').evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('rgb(22, 31, 27)');
  await settle(page);
  await page.screenshot({ path: path.join(shotsDir, '02-dark-ye.png') });
  await setConfig(page, { theme: 'xuan', tone: 'light' });
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('xuan');
  expect(await page.evaluate(() => document.documentElement.dataset.tone)).toBe('light');
  expect(await cssVar(page, '--paper')).toBe('#F5F0E5');
  expect(await cssVar(page, '--bar1')).toBe('#E8F0EC');
  expect(await cssVar(page, '--bar2')).toBe('#D6E3DD');
  expect(await cssVar(page, '--seal')).toBe('#A33A2B');
  expect(await cssVar(page, '--body-ink')).toBe('#24211C');
  expect(await page.locator('.paper-wrap').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(245, 240, 229)');
  await settle(page);
  await page.screenshot({ path: path.join(shotsDir, '03-light-xuan.png') });
});

test('03 language switch zh ↔ en updates chrome, preserves user data', async ({ page }) => {
  await gotoSeededApp(page);
  await settle(page);

  await expect(page.locator('.titlebar .subtitle')).toHaveText('鑫锁.lite · 本地加密');
  await expect(page.locator('.searchbar input')).toHaveAttribute('placeholder', '输入文字，搜索所有标签页…');
  await expect(page.locator('.tb-btn').first()).toHaveText('配置');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');

  await setConfig(page, { lang: 'en' });
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
  await expect(page.locator('.titlebar .subtitle')).toHaveText('Local encryption');
  await expect(page.locator('.lock-pill')).toHaveText('Encrypted · This device only');
  await expect(page.locator('.tb-btn').first()).toHaveText('Settings');
  await expect(page.locator('.tb-btn').nth(1)).toHaveText('Lock');
  await expect(page.locator('#btn-pin')).toHaveAttribute('title', 'Always on top');
  await expect(page.locator('.searchbar input')).toHaveAttribute('placeholder', 'Type to search all tabs…');
  await expect(page.locator('.status-left')).toHaveText('Ctrl+F Search | Ctrl+Shift+X Strike | Ctrl+Shift+L Divider | Ctrl+Enter New line | dbl-click tab: rename');
  await expect(page.locator('.status-right')).toContainText('Saved');
  await expect(page.locator('.lockstate')).toHaveText('Lock in 5 min');
  await expect(page.locator('.quick-label')).toHaveText('Quick input');
  await expect(page.locator('.quickcollapse')).toHaveText('Hide');
  await expect(page.locator('.tab-name')).toHaveText('Password Book'); // preset name follows UI language
  await expect(page.locator('.cm-etitle').first()).toHaveText('京东 · 家用日常');
  await settle(page);
  await page.screenshot({ path: path.join(shotsDir, '04-english.png') });

  await setConfig(page, { lang: 'zh' });
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('zh-CN');
  await expect(page.locator('.titlebar .subtitle')).toHaveText('鑫锁.lite · 本地加密');
  await expect(page.locator('.tb-btn').first()).toHaveText('配置');
  await expect(page.locator('.searchbar input')).toHaveAttribute('placeholder', '输入文字，搜索所有标签页…');
  await expect(page.locator('.lockstate')).toHaveText('5 分钟锁定');
});

test('04 font / size / leading changes update --ff-body and computed --lh', async ({ page }) => {
  await gotoSeededApp(page);
  await settle(page);

  expect(await cssVar(page, '--lh')).toBe('29.5px');

  await setConfig(page, { font: 'kai' });
  expect(await cssVar(page, '--ff-body')).toContain('KaiTi');
  expect(await page.locator('.cm-line').first().evaluate((el) => getComputedStyle(el).fontFamily)).toContain('KaiTi');

  await setConfig(page, { font: 'f:Georgia' }); // legacy f: value normalized → georgia
  expect(await cssVar(page, '--ff-body')).toContain('Georgia');
  expect(await page.evaluate(() => (window as any).__xinlock_lite.getConfig().font)).toBe('georgia');

  await setConfig(page, { size: 16, leading: 1.65 });
  expect(await cssVar(page, '--fs')).toBe('16px');
  expect(await cssVar(page, '--lh')).toBe('26.5px'); // round(16 * 1.65 * 2) / 2 = 26.5
  expect(await page.locator('.cm-line').first().evaluate((el) => getComputedStyle(el).lineHeight)).toBe('26.5px');
  expect(await page.locator('.cm-line').first().evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(26.5, 1);

  await setConfig(page, { size: 15.5, leading: 2.45 });
  expect(await cssVar(page, '--lh')).toBe('38px'); // round(15.5 * 2.45 * 2) / 2 = 38

  await setConfig(page, { size: 14.5, leading: 2.05, font: 'serif' });
  expect(await cssVar(page, '--lh')).toBe('29.5px');
  expect(await cssVar(page, '--ff-body')).toContain('Songti SC');

  // rules / line numbers / body ink via demo hook
  await setConfig(page, { rule: 'solid', lineNumbers: true, ink: 3 });
  expect(await page.locator('.paper').getAttribute('data-rule')).toBe('solid');
  expect(await page.locator('.paper').evaluate((el) => el.classList.contains('lnon'))).toBe(true);
  expect(await page.locator('.cm-scroller').evaluate((el) => getComputedStyle(el).backgroundImage)).toContain('linear-gradient');
  expect(await cssVar(page, '--body-ink')).toBe('#8B3023');
  const lnBox = await page.evaluate(() => {
    const paper = document.querySelector('.paper') as HTMLElement;
    const line = document.querySelector('.cm-line') as HTMLElement;
    return {
      lineLeft: line.getBoundingClientRect().left - paper.getBoundingClientRect().left,
      beforeLeft: parseFloat(getComputedStyle(paper, '::before').left),
      lnum: document.querySelectorAll('.cm-lnum-gutter .cm-gutterElement').length,
    };
  });
  expect(lnBox.lineLeft).toBeCloseTo(80, 0);
  expect(lnBox.beforeLeft).toBeCloseTo(60, 0);
  expect(lnBox.lnum).toBeGreaterThan(0);

  await setConfig(page, { rule: 'none' });
  expect(await page.locator('.paper').getAttribute('data-rule')).toBe('none');
  expect(await page.locator('.cm-scroller').evaluate((el) => getComputedStyle(el).backgroundImage)).toBe('none');
});

test('05 demo query params pre-apply theme/tone/lang/typography before first paint', async ({ page }) => {
  await gotoSeededApp(page, '/?theme=ye&tone=dark&lang=en&font=kai&size=16&leading=1.65&rule=solid&lineNumbers=1');
  await settle(page);
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('ye');
  expect(await page.evaluate(() => document.documentElement.dataset.tone)).toBe('dark');
  expect(await page.evaluate(() => document.documentElement.lang)).toBe('en');
  expect(await cssVar(page, '--lh')).toBe('26.5px');
  expect(await cssVar(page, '--ff-body')).toContain('KaiTi');
  await expect(page.locator('.titlebar .subtitle')).toHaveText('Local encryption');
  expect(await page.locator('.paper').evaluate((el) => el.classList.contains('lnon'))).toBe(true);
  expect(await page.locator('.paper').getAttribute('data-rule')).toBe('solid');
});
