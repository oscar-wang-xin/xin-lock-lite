import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import { collectErrors } from './auth-helpers.ts';
import {
  openApp,
  resetEmpty,
  setLines,
  state,
  toastText,
  slashState,
  tl,
  dv,
  setConfig,
  blurEditor,
  sleep,
} from './editor-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS_DIR = path.resolve(here, '../../.tmp/v110-d067-shots');

test.use({ viewport: { width: 1100, height: 780 } });

test.beforeAll(() => {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
});

type X = { __xinlock_lite: any };

async function hook<T>(page: Page, fn: (x: X['__xinlock_lite']) => T): Promise<T> {
  return page.evaluate((src) => {
    // eslint-disable-next-line no-new-func
    const f = new Function('x', `return (${src})(x)`) as (x: X['__xinlock_lite']) => unknown;
    return f((window as unknown as X).__xinlock_lite);
  }, fn.toString()) as Promise<T>;
}

/** 点击最后一行底部以下、快捷栏以上的正文空白区域（左键）。 */
async function clickBelowLastLine(page: Page): Promise<void> {
  const pos = await page.evaluate(() => {
    const lineEls = Array.from(document.querySelectorAll('.cm-line'));
    const last = lineEls[lineEls.length - 1].getBoundingClientRect();
    const qb = document.querySelector('.quickbar')?.getBoundingClientRect();
    const x = last.left + Math.min(60, Math.max(12, last.width / 2));
    const y = last.bottom + 22;
    return { x, y, qbTop: qb ? qb.top : window.innerHeight };
  });
  expect(pos.y, 'blank area below last line must stay above quickbar').toBeLessThan(pos.qbTop - 4);
  await page.mouse.click(pos.x, pos.y);
  await page.waitForTimeout(40);
}

async function lineTexts(page: Page): Promise<string[]> {
  return (await state(page)).lines.map((l: any) => (l.kind === 'divider' ? '---' : l.text));
}

async function kinds(page: Page): Promise<string[]> {
  return (await state(page)).lines.map((l: any) => l.kind);
}

test('D-067-1 点击末行下方正文空白 → 末尾新建空文本行并可直接输入；点行 / 分隔线不误触发', async ({ page }) => {
  const errors = await openApp(page);
  await setLines(page, [tl('甲'), tl('乙')]);
  await blurEditor(page);

  await clickBelowLastLine(page);
  let s = await state(page);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect(s.cursor).toMatchObject({ line: 2, col: 0 });
  expect(s.focused).toBe(true);
  expect(s.lines[2].kind).toBe('text');
  // 无占位行：DOM 也只有真实 3 行
  await expect(page.locator('.cm-line')).toHaveCount(3);
  await sleep(page, 80);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-zh-newline-edit.png') });
  await page.keyboard.type('丙');
  expect(await lineTexts(page)).toEqual(['甲', '乙', '丙']);
  // 自动保存：状态栏变为已保存时间，VaultDoc 内包含新行
  await expect(page.locator('#save-state')).toHaveText(/^已保存 \d{2}:\d{2}:\d{2}$/, { timeout: 6000 });
  const saved = await page.evaluate(() =>
    (window as unknown as X).__xinlock_lite.getDoc().tabs[0].lines.map((l: { text?: string }) => l.text),
  );
  expect(saved).toEqual(['甲', '乙', '丙']);

  // 点击已有行（左键）不追加行
  await page.locator('.cm-line').first().click();
  await sleep(page, 30);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '丙']);

  // 点击分隔线不追加行
  await setLines(page, [tl('甲'), dv()]);
  await blurEditor(page);
  const divBox = await page.locator('.cm-divider-line').first().boundingBox();
  expect(divBox).not.toBeNull();
  await page.mouse.click(divBox!.x + divBox!.width / 2, divBox!.y + divBox!.height / 2);
  await sleep(page, 30);
  expect(await kinds(page)).toEqual(['text', 'divider']);

  // 文档以分隔线结尾时，点其下方空白仍可新建空文本行
  await clickBelowLastLine(page);
  expect(await kinds(page)).toEqual(['text', 'divider', 'text']);
  await page.keyboard.type('尾');
  expect(await lineTexts(page)).toEqual(['甲', '---', '尾']);

  // 点击加粗等按钮区域不追加行（quickbar 被排除）
  await setLines(page, [tl('甲')]);
  await blurEditor(page);
  await page.locator('.quickbtn[data-fmt="b"]').click();
  await sleep(page, 30);
  expect(await lineTexts(page)).toEqual(['甲']);

  expect(errors, 'console/page errors').toEqual([]);
});

test('D-067-2 Ctrl+Enter：编辑态 / 非编辑态到末尾新行；末行已空不重复；抽屉 / 模态 / 搜索栏 / / 面板不拦截', async ({
  page,
}) => {
  const errors = await openApp(page);

  // 编辑态：追加末尾新行并聚焦
  await setLines(page, [tl('甲'), tl('乙')]);
  await page.keyboard.press('Control+Enter');
  let s = await state(page);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect(s.cursor).toMatchObject({ line: 2, col: 0 });
  expect(s.focused).toBe(true);
  await page.keyboard.type('丙');
  expect(await lineTexts(page)).toEqual(['甲', '乙', '丙']);

  // 非编辑态（焦点不在编辑器 / 输入框）：同样到末尾新行
  await setLines(page, [tl('甲'), tl('乙')], false);
  await blurEditor(page);
  await page.keyboard.press('Control+Enter');
  s = await state(page);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect(s.cursor).toMatchObject({ line: 2, col: 0 });
  expect(s.focused).toBe(true);

  // 末行已是空文本行：再次 Ctrl+Enter（编辑态 / 非编辑态）不再加行
  await page.keyboard.press('Control+Enter');
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect((await state(page)).focused).toBe(true);
  await blurEditor(page);
  await page.keyboard.press('Control+Enter');
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 2, col: 0 });

  // 仅一个空行时也不重复加行
  await resetEmpty(page);
  await page.keyboard.press('Control+Enter');
  expect(await lineTexts(page)).toEqual(['']);
  expect((await state(page)).cursor).toMatchObject({ line: 0, col: 0 });

  // 设置抽屉打开时不拦截
  await setLines(page, [tl('甲'), tl('乙')]);
  await page.locator('#btn-settings').click();
  await expect(page.locator('#drawer')).toHaveClass(/open/);
  await page.keyboard.press('Control+Enter');
  expect(await lineTexts(page)).toEqual(['甲', '乙']);
  await page.locator('#drawer-close').click();
  await expect(page.locator('#drawer')).not.toHaveClass(/open/);

  // 删除标签页确认框（模态）打开时不拦截
  await page.locator('.tab[data-tab="tab-1"]').click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: '删除标签页' }).click();
  await expect(page.locator('.modal-mask')).toBeVisible();
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.modal-mask')).toBeVisible();
  expect(await lineTexts(page)).toEqual(['甲', '乙']);
  await page.locator('.modal').getByRole('button', { name: '取消' }).click();
  await expect(page.locator('.modal')).toHaveCount(0);

  // 搜索输入框（输入态）不拦截
  await page.locator('.searchbar input').focus();
  await page.keyboard.press('Control+Enter');
  expect(await lineTexts(page)).toEqual(['甲', '乙']);

  // 行首 / 面板打开时不拦截（不追加、不执行命令，面板保持打开）
  await setLines(page, [tl('甲'), tl('')]);
  await hook(page, (x) => x.typeAt(1, 0));
  await page.keyboard.type('/xh');
  await expect(page.locator('#slash-menu')).toBeVisible();
  expect(await slashState(page)).not.toBeNull();
  await page.keyboard.press('Control+Enter');
  expect(await lineTexts(page)).toEqual(['甲', '/xh']);
  await expect(page.locator('#slash-menu')).toBeVisible();
  expect(await slashState(page)).not.toBeNull();
  await page.keyboard.press('Escape');
  await expect(page.locator('#slash-menu')).toBeHidden();

  expect(errors, 'console/page errors').toEqual([]);
});

test('D-067-2b 首次数据目录模态（#firstrun-datadir）打开时 Ctrl+Enter 不拦截、不关闭模态', async ({ page }) => {
  const errors = collectErrors(page);
  await page.addInitScript((s) => {
    (window as unknown as Record<string, unknown>).__XINLOCK_LITE_MOCK_SEED__ = s;
  }, { exists: false, firstRun: true, defaultDataDir: 'D:\\DOCS\\xin-lock-lite\\data\\' });
  await page.goto('/');
  await page.waitForSelector('#firstrun-datadir');
  await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
  // 首次模态下编辑器尚不存在；Ctrl+Enter 沿用模态自身 Enter 确认（不被末尾新行逻辑拦截）
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
  await expect(page.locator('#setup-form')).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  expect(errors, 'console/page errors').toEqual([]);
});

test('D-067-3 快捷输入栏「新行」首位 /「分隔线」末位：title、点击行为（当前行 / 空行替换 / 无当前行追加）', async ({
  page,
}) => {
  const errors = await openApp(page);

  // 顺序、data 属性、title
  expect(await page.locator('.quickbtn[data-tok]').allTextContents()).toEqual([
    '新行',
    '日期',
    '网址：',
    '账号：',
    '密码：',
    '备注：',
    '分隔线',
  ]);
  expect(await page.locator('.quickbtn[data-tok]').first().getAttribute('data-quick')).toBe('newline');
  expect(await page.locator('.quickbtn[data-tok]').last().getAttribute('data-quick')).toBe('divider');
  await expect(page.locator('.quickbtn[data-tok="newline"]')).toHaveAttribute('title', '插入 新行');
  await expect(page.locator('.quickbtn[data-tok="divider"]')).toHaveAttribute('title', '插入 分隔线');
  await expect(page.locator('.quickbtn[data-tok="date"]')).toHaveAttribute('title', '插入 今天日期');

  // 点击「新行」→ 末尾新空行并聚焦
  await setLines(page, [tl('甲'), tl('乙')]);
  await page.locator('.quickbtn[data-tok="newline"]').click();
  let s = await state(page);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect(s.cursor).toMatchObject({ line: 2, col: 0 });
  expect(s.focused).toBe(true);
  await page.keyboard.type('丙');
  expect(await lineTexts(page)).toEqual(['甲', '乙', '丙']);

  // 当前行有内容 → 在其后插入分隔线 + 新空行
  await setLines(page, [tl('甲'), tl('乙'), tl('丙')]);
  await page.locator('.cm-line').nth(1).click();
  await page.locator('.quickbtn[data-tok="divider"]').click();
  expect(await kinds(page)).toEqual(['text', 'text', 'divider', 'text', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '---', '', '丙']);
  s = await state(page);
  expect(s.cursor).toMatchObject({ line: 3, col: 0 });
  expect(s.focused).toBe(true);
  expect(await toastText(page)).toBe('已插入分隔线');
  await sleep(page, 80);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-zh-divider-inserted.png') });

  // 当前行是空行 → 空行被替换为「分隔线 + 新空行」
  await setLines(page, [tl('甲'), tl('')]);
  await hook(page, (x) => x.typeAt(1, 0));
  await page.locator('.quickbtn[data-tok="divider"]').click();
  expect(await kinds(page)).toEqual(['text', 'divider', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '---', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 2, col: 0 });
  expect(await toastText(page)).toBe('已插入分隔线');

  // 刚解锁 / 无当前行（失焦且未触碰）→ 追加到末尾
  await setLines(page, [tl('甲'), tl('乙')], false);
  await blurEditor(page);
  await page.locator('.quickbtn[data-tok="divider"]').click();
  expect(await kinds(page)).toEqual(['text', 'text', 'divider', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '---', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 3, col: 0 });
  expect(await toastText(page)).toBe('已插入分隔线');

  expect(errors, 'console/page errors').toEqual([]);
});

test('D-067-4 行首 + 菜单与 / 命令：新行 / 分隔线的提示、匹配、执行与 toast', async ({ page }) => {
  const errors = await openApp(page);

  // + 菜单「新行」：提示 末尾；执行 → 末尾新行
  await setLines(page, [tl('甲'), tl('乙')]);
  await page.locator('.cm-line').first().hover();
  const plusFirst = page.locator('.cm-line').first().locator('.cm-plus');
  await expect(plusFirst).toBeVisible();
  await plusFirst.click();
  await expect(page.locator('#plus-menu')).toBeVisible();
  const plusNew = page.locator('#plus-menu .qmenu-item', { hasText: '新行' });
  await expect(plusNew.locator('.qn')).toHaveText('新行');
  await expect(plusNew.locator('.qh')).toHaveText('末尾');
  await sleep(page, 100);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-zh-plus-menu.png') });
  await plusNew.click();
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 2, col: 0 });
  await page.keyboard.type('丙');

  // + 菜单「分隔线」：提示 整行；点击某行 + → 该行后插分隔线 + 新空行
  await setLines(page, [tl('甲'), tl('乙')]);
  await page.locator('.cm-line').nth(1).hover();
  const plusSecond = page.locator('.cm-line').nth(1).locator('.cm-plus');
  await expect(plusSecond).toBeVisible();
  await plusSecond.click();
  const plusDiv = page.locator('#plus-menu .qmenu-item', { hasText: '分隔线' });
  await expect(plusDiv.locator('.qn')).toHaveText('分隔线');
  await expect(plusDiv.locator('.qh')).toHaveText('整行');
  await plusDiv.click();
  expect(await kinds(page)).toEqual(['text', 'text', 'divider', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '---', '']);
  expect(await toastText(page)).toBe('已插入分隔线');

  // /xh（行首）→ 只匹配「新行 · 末尾」；行上只有 /xh 且非唯一行 → 删除该行后追加末尾新行
  await setLines(page, [tl('甲'), tl('乙'), tl('')]);
  await hook(page, (x) => x.typeAt(2, 0));
  await page.keyboard.type('/xh');
  await expect(page.locator('#slash-menu')).toBeVisible();
  expect(await page.locator('#slash-menu .qn').allTextContents()).toEqual(['新行']);
  expect(await page.locator('#slash-menu .qh').allTextContents()).toEqual(['末尾']);
  await sleep(page, 100);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-zh-slash-xh.png') });
  await page.keyboard.press('Enter');
  expect(await lineTexts(page)).toEqual(['甲', '乙', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 2, col: 0 });
  expect((await state(page)).focused).toBe(true);

  // /xh 行首后另有文字（前面有空白）→ 只清掉命令文本、保留原文字，再到末尾新行
  await setLines(page, [tl('甲'), tl('乙')]);
  await hook(page, (x) => x.typeAt(1, 1));
  await page.keyboard.type(' /xh');
  await expect(page.locator('#slash-menu')).toBeVisible();
  await page.keyboard.press('Enter');
  expect(await lineTexts(page)).toEqual(['甲', '乙 ', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 2, col: 0 });

  // /xh 是唯一空行 → 清掉命令文本，保持一个空行
  await resetEmpty(page);
  await page.keyboard.type('/xh');
  await page.keyboard.press('Enter');
  expect(await lineTexts(page)).toEqual(['']);
  expect((await state(page)).cursor).toMatchObject({ line: 0, col: 0 });

  // /fgx（行首）→ 匹配「分隔线 · 整行」；所在空行替换为分隔线 + 新空行 + toast
  await setLines(page, [tl('甲'), tl('乙'), tl('')]);
  await hook(page, (x) => x.typeAt(2, 0));
  await page.keyboard.type('/fgx');
  await expect(page.locator('#slash-menu')).toBeVisible();
  expect(await page.locator('#slash-menu .qn').allTextContents()).toEqual(['分隔线']);
  expect(await page.locator('#slash-menu .qh').allTextContents()).toEqual(['整行']);
  await page.keyboard.press('Enter');
  await expect(page.locator('#slash-menu')).toBeHidden();
  expect(await kinds(page)).toEqual(['text', 'text', 'divider', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '乙', '---', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 3, col: 0 });
  expect(await toastText(page)).toBe('已插入分隔线');

  // /fgx 在有内容行（空白后命令）→ 清掉命令文本，再在该行后插分隔线
  await setLines(page, [tl('甲'), tl('乙')]);
  await hook(page, (x) => x.typeAt(1, 1));
  await page.keyboard.type(' /fgx');
  await page.keyboard.press('Enter');
  expect(await kinds(page)).toEqual(['text', 'text', 'divider', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '乙 ', '---', '']);
  expect(await toastText(page)).toBe('已插入分隔线');

  // 英文别名 /nl、/hr 也可匹配
  await setLines(page, [tl('')]);
  await page.keyboard.type('/nl');
  expect(await page.locator('#slash-menu .qn').allTextContents()).toEqual(['新行']);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('/hr');
  expect(await page.locator('#slash-menu .qn').allTextContents()).toEqual(['分隔线']);
  await page.keyboard.press('Escape');

  expect(errors, 'console/page errors').toEqual([]);
});

test('D-067-5 状态栏 1100 默认窗口 zh/EN 完整显示不截断；EN 快捷栏 / 菜单 / toast；双主题截图', async ({
  page,
}) => {
  const errors = await openApp(page);

  const measure = async () =>
    page.evaluate(() => {
      const l = document.querySelector('.status-left') as HTMLElement;
      const r = document.querySelector('.status-right') as HTMLElement;
      const lb = l.getBoundingClientRect();
      const rb = r.getBoundingClientRect();
      const cs = getComputedStyle(l);
      return {
        leftText: l.textContent,
        leftScroll: l.scrollWidth,
        leftClient: l.clientWidth,
        rightScroll: r.scrollWidth,
        rightClient: r.clientWidth,
        leftRight: lb.right,
        rightLeft: rb.left,
        flexLeft: cs.flex,
        overflow: cs.overflow,
        textOverflow: cs.textOverflow,
      };
    });

  // 中文默认（宣纸 · 浅色）
  await setConfig(page, { theme: 'xuan', tone: 'light', lang: 'zh' });
  await setLines(page, [tl('甲'), tl('乙'), dv(), tl('丙')]);
  await blurEditor(page);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await sleep(page, 220);
  let m = await measure();
  expect(m.leftText).toBe('Ctrl+F 搜索 ｜ Ctrl+Shift+X 划掉续行 ｜ Ctrl+Shift+L 分隔线 ｜ Ctrl+Enter 新行 ｜ 双击标签改名');
  expect(m.leftScroll, 'zh status-left truncated').toBeLessThanOrEqual(m.leftClient + 1);
  expect(m.rightScroll, 'zh status-right truncated').toBeLessThanOrEqual(m.rightClient + 1);
  expect(m.leftRight).toBeLessThanOrEqual(m.rightLeft + 1);
  expect(m.flexLeft).toContain('1 1 auto');
  expect(m.overflow).toBe('hidden');
  expect(m.textOverflow).toBe('ellipsis');
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-zh-xuan-light.png') });

  // 中文夜墨 · 深色
  await setConfig(page, { theme: 'ye', tone: 'dark', lang: 'zh' });
  await sleep(page, 220);
  m = await measure();
  expect(m.leftScroll).toBeLessThanOrEqual(m.leftClient + 1);
  expect(m.rightScroll).toBeLessThanOrEqual(m.rightClient + 1);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-zh-ye-dark.png') });

  // English 宣纸 · 浅色
  await setConfig(page, { theme: 'xuan', tone: 'light', lang: 'en' });
  await sleep(page, 220);
  m = await measure();
  expect(m.leftText).toBe(
    'Ctrl+F Search | Ctrl+Shift+X Strike | Ctrl+Shift+L Divider | Ctrl+Enter New line | dbl-click tab: rename',
  );
  expect(m.leftScroll, 'en status-left truncated').toBeLessThanOrEqual(m.leftClient + 1);
  expect(m.rightScroll, 'en status-right truncated').toBeLessThanOrEqual(m.rightClient + 1);
  expect(m.leftRight).toBeLessThanOrEqual(m.rightLeft + 1);
  expect(await page.locator('.quickbtn[data-tok]').allTextContents()).toEqual([
    'New line',
    'Date',
    'URL: ',
    'User: ',
    'Password: ',
    'Note: ',
    'Divider',
  ]);
  await expect(page.locator('.quickbtn[data-tok="newline"]')).toHaveAttribute('title', 'Insert new line');
  await expect(page.locator('.quickbtn[data-tok="divider"]')).toHaveAttribute('title', 'Insert Divider');
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-en-xuan-light.png') });

  // English 夜墨 · 深色
  await setConfig(page, { theme: 'ye', tone: 'dark', lang: 'en' });
  await sleep(page, 220);
  m = await measure();
  expect(m.leftScroll).toBeLessThanOrEqual(m.leftClient + 1);
  expect(m.rightScroll).toBeLessThanOrEqual(m.rightClient + 1);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-en-ye-dark.png') });

  // EN：分隔线 toast、/xh 提示、+ 菜单提示
  await setConfig(page, { theme: 'xuan', tone: 'light', lang: 'en' });
  await setLines(page, [tl('甲'), tl('乙')]);
  await page.locator('.cm-line').nth(1).click();
  await page.locator('.quickbtn[data-tok="divider"]').click();
  expect(await toastText(page)).toBe('Divider inserted');
  expect(await kinds(page)).toEqual(['text', 'text', 'divider', 'text']);

  await setLines(page, [tl(''), tl('')]);
  await hook(page, (x) => x.typeAt(0, 0));
  await page.keyboard.type('/xh');
  await expect(page.locator('#slash-menu .qn')).toHaveText('New line');
  await expect(page.locator('#slash-menu .qh')).toHaveText('At end');
  await page.keyboard.press('Escape');

  await page.locator('.cm-line').first().hover();
  const plusEn = page.locator('.cm-line').first().locator('.cm-plus');
  await expect(plusEn).toBeVisible();
  await plusEn.click();
  await expect(page.locator('#plus-menu .qmenu-item', { hasText: 'New line' }).locator('.qh')).toHaveText('At end');
  await expect(page.locator('#plus-menu .qmenu-item', { hasText: 'Divider' }).locator('.qh')).toHaveText('Line');
  await page.keyboard.press('Escape');

  // EN 设置抽屉固定行
  await page.locator('#btn-settings').click();
  await expect(page.locator('#drawer')).toHaveClass(/open/);
  await expect(page.locator('#sclist #sc-fixed-newline')).toHaveText('New lineCtrl+Enter');
  await sleep(page, 220);
  await page.screenshot({ path: path.join(SHOTS_DIR, 'd067-1100-en-drawer-shortcuts.png') });
  await page.locator('#drawer-close').click();

  expect(errors, 'console/page errors').toEqual([]);
});

test('D-067-6 回归：Enter 拆行、Ctrl+Shift+L、--- + Enter 行为不变', async ({ page }) => {
  const errors = await openApp(page);

  // Enter 拆行
  await setLines(page, [tl('abcd')]);
  await hook(page, (x) => x.typeAt(0, 2));
  await page.keyboard.press('Enter');
  expect(await lineTexts(page)).toEqual(['ab', 'cd']);
  expect((await state(page)).cursor).toMatchObject({ line: 1, col: 0 });

  // Ctrl+Shift+L 插入分隔线
  await setLines(page, [tl('甲'), tl('乙')]);
  await hook(page, (x) => x.typeAt(0, 1));
  await page.keyboard.press('Control+Shift+L');
  expect(await kinds(page)).toEqual(['text', 'divider', 'text', 'text']);
  expect(await lineTexts(page)).toEqual(['甲', '---', '', '乙']);
  expect(await toastText(page)).toBe('已插入分隔线');

  // --- + Enter 转为分隔线 + 新空行
  await setLines(page, [tl('---')]);
  await hook(page, (x) => x.typeAt(0, 3));
  await page.keyboard.press('Enter');
  expect(await kinds(page)).toEqual(['divider', 'text']);
  expect(await lineTexts(page)).toEqual(['---', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 1, col: 0 });

  // 末尾已是空行 → 点其下方空白不重复加行，直接编辑该空行
  await setLines(page, [tl('甲'), dv(), tl('')]);
  await blurEditor(page);
  await clickBelowLastLine(page);
  expect(await lineTexts(page)).toEqual(['甲', '---', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 2, col: 0 });
  expect((await state(page)).focused).toBe(true);
  await page.keyboard.type('尾');
  await blurEditor(page);
  await clickBelowLastLine(page);
  expect(await lineTexts(page)).toEqual(['甲', '---', '尾', '']);
  expect((await state(page)).cursor).toMatchObject({ line: 3, col: 0 });

  expect(errors, 'console/page errors').toEqual([]);
});
