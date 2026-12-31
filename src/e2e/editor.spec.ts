import fs from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import {
  SHOTS,
  openApp,
  resetEmpty,
  setLines,
  state,
  toastText,
  slashState,
  tl,
  dv,
  setConfig,
  todayYmd,
  sleep,
  blurEditor,
  lineGeometry,
} from './editor-helpers';

test.beforeAll(() => {
  fs.mkdirSync(SHOTS, { recursive: true });
});

const AI_LINES = ['AI 供应商：', '接口地址：', 'API Key：', `购买时间：${todayYmd()}`, '到期时间：'];

async function menuItems(page: Page, sel: string): Promise<string[]> {
  return page.locator(`${sel} .qn`).allTextContents();
}

async function syntheticCopy(page: Page): Promise<{ types: string[]; text: string }> {
  return page.evaluate(() => {
    const dt = new DataTransfer();
    let captured: { types: string[]; text: string } = { types: [], text: '' };
    const content = document.querySelector('.cm-content') as HTMLElement;
    const onCopy = (e: ClipboardEvent) => {
      const cd = e.clipboardData!;
      captured = { types: Array.from(cd.types), text: cd.getData('text/plain') };
    };
    document.addEventListener('copy', onCopy);
    content.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
    document.removeEventListener('copy', onCopy);
    return captured;
  });
}

async function syntheticPaste(page: Page, data: Record<string, string>): Promise<void> {
  await page.evaluate((map) => {
    const dt = new DataTransfer();
    for (const [k, v] of Object.entries(map)) dt.setData(k, v);
    const content = document.querySelector('.cm-content') as HTMLElement;
    content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
  await page.waitForTimeout(30);
}

test.describe('W2 编辑器 · 打开即写 / 基础编辑', () => {
  let errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors = await openApp(page);
  });
  test.afterEach(() => expect(errors, 'console/page errors').toEqual([]));

  test('默认纸面渲染示例文档；空行占位符；点击纸面进入编辑并输入', async ({ page }) => {
    await expect(page.locator('.cm-line').first()).toBeVisible();
    await expect(page.locator('.cm-fm-b')).toHaveText('重点内容');
    await expect(page.locator('.cm-fm-i')).toHaveText('Italic text');
    await expect(page.locator('.cm-fm-s')).toHaveText('已作废条目');
    await expect(page.locator('.cm-div-diamond')).toBeVisible();
    expect(await page.locator('.cm-line.cm-old').count()).toBe(1);

    await resetEmpty(page);
    await blurEditor(page);
    const ph = page.locator('.cm-placeholder');
    await expect(ph).toBeVisible();
    await expect(ph).toContainText('写点什么');
    await expect.poll(() => page.evaluate(() => (window as any).__xinlock_lite.editorState().focused)).toBe(false);

    const paper = await page.locator('.paper').boundingBox();
    await page.mouse.click(paper!.x + paper!.width / 2, paper!.y + 220);
    await expect.poll(() => page.evaluate(() => (window as any).__xinlock_lite.editorState().focused)).toBe(true);
    await page.keyboard.type('你好 xin-lock-lite');
    expect((await state(page)).lines[0].text).toBe('你好 xin-lock-lite');
    await expect(ph).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/01-open-and-type.png` });
  });

  test('Enter 拆行、行首 Backspace 合并、行尾 Delete 合并；--- 回车转分隔线', async ({ page }) => {
    await resetEmpty(page);
    await page.keyboard.type('abc');
    await page.keyboard.press('Enter');
    await page.keyboard.type('def');
    let s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['abc', 'def']);

    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(1, 0));
    await page.keyboard.press('Backspace');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['abcdef']);

    // Delete：行尾删除合并下一行
    await setLines(page, [tl('abc'), tl('def')]);
    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(0, 3));
    await page.keyboard.press('Delete');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['abcdef']);

    await setLines(page, [tl('---')]);
    await page.keyboard.press('Enter');
    s = await state(page);
    expect(s.lines.map((l: any) => l.kind)).toEqual(['divider', 'text']);
    expect(s.cursor).toMatchObject({ line: 1, col: 0 });
    expect(await toastText(page)).toBe('已转为分隔线');
  });
});

test.describe('W2 编辑器 · 行内格式 / 撤销重做', () => {
  let errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors = await openApp(page);
  });
  test.afterEach(() => expect(errors, 'console/page errors').toEqual([]));

  test('选区/整行 B/I/S；再次执行取消；空行提示；基线模式失焦恢复样式', async ({ page }) => {
    await setLines(page, [tl('hello world')]);
    await page.evaluate(() => (window as any).__xinlock_lite.selectByLineCol([0, 0], [0, 5]));
    await page.keyboard.press('Control+b');
    let s = await state(page);
    expect(s.lines[0].text).toBe('hello world');
    expect(s.lines[0].styles).toEqual([{ s: 0, e: 5, k: 'b' }]);
    expect(s.focused).toBe(false);
    expect(await toastText(page)).toBe('已加粗所选文字');
    await expect(page.locator('.cm-line .cm-fm-b')).toHaveText('hello');

    await page.evaluate(() => (window as any).__xinlock_lite.selectByLineCol([0, 0], [0, 5]));
    await page.keyboard.press('Control+b');
    s = await state(page);
    expect(s.lines[0].styles ?? []).toEqual([]);
    expect(await toastText(page)).toBe('已取消加粗（选区）');

    await setLines(page, [tl('重点内容')]);
    await page.keyboard.press('Control+i');
    s = await state(page);
    expect(s.lines[0].styles).toEqual([{ s: 0, e: 4, k: 'i' }]);
    expect(await toastText(page)).toBe('已斜体整行');
    await page.keyboard.press('Control+Shift+D');
    s = await state(page);
    expect(s.lines[0].styles).toEqual([
      { s: 0, e: 4, k: 'i' },
      { s: 0, e: 4, k: 's' },
    ]);
    expect(await toastText(page)).toBe('已删除线整行');
    await page.keyboard.press('Control+i');
    await page.keyboard.press('Control+Shift+D');
    s = await state(page);
    expect(s.lines[0].styles ?? []).toEqual([]);

    await resetEmpty(page);
    await page.keyboard.press('Control+b');
    expect(await toastText(page)).toBe('这一行还是空的，先写点内容');
  });

  test('撤销/重做：450ms 合并、结构/格式各一步、10 步上限、空栈提示；不可配置', async ({ page }) => {
    await resetEmpty(page);
    await page.keyboard.type('ab');
    await sleep(page, 520);
    await page.keyboard.type('cd');
    await sleep(page, 520);
    expect((await state(page)).lines[0].text).toBe('abcd');

    await page.keyboard.press('Control+z');
    expect((await state(page)).lines[0].text).toBe('ab');
    await page.keyboard.press('Control+z');
    expect((await state(page)).lines[0].text).toBe('');
    await page.keyboard.press('Control+z');
    expect(await toastText(page)).toBe('没有可撤销的操作');

    await page.keyboard.press('Control+y');
    expect((await state(page)).lines[0].text).toBe('ab');
    await page.keyboard.press('Control+Shift+z');
    expect((await state(page)).lines[0].text).toBe('abcd');
    await page.keyboard.press('Control+y');
    expect(await toastText(page)).toBe('没有可重做的操作');

    // 格式操作单步撤销/重做
    await setLines(page, [tl('格式')]);
    await page.keyboard.press('Control+b');
    expect((await state(page)).lines[0].styles).toEqual([{ s: 0, e: 2, k: 'b' }]);
    await page.keyboard.press('Control+z');
    expect((await state(page)).lines[0].styles ?? []).toEqual([]);
    await page.keyboard.press('Control+y');
    expect((await state(page)).lines[0].styles).toEqual([{ s: 0, e: 2, k: 'b' }]);

    // 25 条分隔线 → 撤销 10 步剩 15 条
    await resetEmpty(page);
    for (let i = 0; i < 25; i++) await page.keyboard.press('Control+Shift+L');
    let s = await state(page);
    expect(s.lines.filter((l: any) => l.kind === 'divider').length).toBe(25);
    expect(s.undoLimit).toBe(10);
    for (let i = 0; i < 10; i++) await page.keyboard.press('Control+z');
    s = await state(page);
    expect(s.lines.filter((l: any) => l.kind === 'divider').length).toBe(15);
    await page.keyboard.press('Control+z');
    expect(await toastText(page)).toBe('没有可撤销的操作');

    // 撤销步数固定 10，不可配置
    await resetEmpty(page);
    await setConfig(page, { undoSteps: 30 } as any);
    expect((await state(page)).undoLimit).toBe(10);
    expect(await page.locator('[data-key="undoSteps"]').count()).toBe(0);
  });

  test('锁定/清栈：lock 清空正文与撤销栈；unlock 后可继续输入', async ({ page }) => {
    await resetEmpty(page);
    await page.keyboard.type('secret');
    await sleep(page, 520);
    await page.evaluate(() => (window as any).__xinlock_lite.lock());
    const s = await state(page);
    expect(s.docText).toBe('');
    await page.keyboard.press('Control+z');
    expect(await toastText(page)).toBe('没有可撤销的操作');
    expect(await page.evaluate(() => (window as any).__xinlock_lite.getDoc().tabs[0].lines[0].text)).toBe('');
    await page.evaluate(() => (window as any).__xinlock_lite.unlock());
    await page.evaluate(() => (window as any).__xinlock_lite.focus());
    await page.keyboard.type('ok');
    expect((await state(page)).docText).toContain('ok');
  });
});

test.describe('W2 编辑器 · 菜单 / 快捷输入 / 自定义', () => {
  let errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors = await openApp(page);
  });
  test.afterEach(() => expect(errors, 'console/page errors').toEqual([]));

  test('/ 菜单：11 项同源顺序、子串/拼音/英文过滤、无匹配、Esc 保留文字、键盘执行', async ({ page }) => {
    await resetEmpty(page);
    await page.keyboard.type('/');
    await expect(page.locator('#slash-menu')).toBeVisible();
    await expect(page.locator('#slash-menu .qmenu-h')).toHaveText('快捷命令 /');
    expect(await menuItems(page, '#slash-menu')).toEqual([
      '新行',
      '日期',
      '网址：',
      '账号：',
      '密码：',
      '备注：',
      '分隔线',
      'AI 配置',
      '加粗',
      '斜体',
      '删除线',
    ]);
    await page.screenshot({ path: `${SHOTS}/02-slash-menu.png` });

    await page.keyboard.type('加');
    expect(await menuItems(page, '#slash-menu')).toEqual(['加粗']);
    await page.keyboard.press('Backspace');
    await page.keyboard.type('wz');
    expect(await menuItems(page, '#slash-menu')).toEqual(['网址：']);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('key');
    expect(await menuItems(page, '#slash-menu')).toEqual(['AI 配置']);

    // 无匹配 + Esc 关闭保留文本
    await page.keyboard.press('Escape');
    expect(await slashState(page)).toBeNull();
    await setLines(page, [tl('')]);
    await page.keyboard.type('/zzzz');
    await expect(page.locator('#slash-menu .qmenu-empty')).toHaveText('没有匹配的命令 · Esc 退出');
    await page.keyboard.press('Escape');
    await expect(page.locator('#slash-menu')).toBeHidden();
    expect((await state(page)).lines[0].text).toBe('/zzzz');

    // 上下循环 + Tab 执行
    await resetEmpty(page);
    await page.keyboard.type('/');
    expect((await slashState(page)).idx).toBe(0);
    await page.keyboard.press('ArrowUp');
    expect((await slashState(page)).idx).toBe(10);
    await page.keyboard.press('ArrowDown');
    expect((await slashState(page)).idx).toBe(0);
    await page.keyboard.press('Escape');
    await resetEmpty(page);
    await page.keyboard.type('/rq');
    await page.keyboard.press('Enter');
    let s = await state(page);
    expect(s.lines[0].text).toBe(`${todayYmd()} `);
    expect(s.cursor).toMatchObject({ line: 0, col: todayYmd().length + 1 });
    expect(s.focused).toBe(true);

    await page.keyboard.type('/zh');
    await page.keyboard.press('Tab');
    s = await state(page);
    expect(s.lines[0].text).toBe(`${todayYmd()} 账号：`);
    expect(s.focused).toBe(true);
  });

  test('/ 菜单格式项 + AI 模版：删片段应用格式并失焦；5 行模版空行复用、一步撤销', async ({ page }) => {
    await setLines(page, [tl('重点内容')]);
    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(0, 4));
    await page.keyboard.type(' /jc');
    expect(await menuItems(page, '#slash-menu')).toEqual(['加粗']);
    await page.keyboard.press('Enter');
    let s = await state(page);
    expect(s.lines[0].text).toBe('重点内容 ');
    expect(s.lines[0].styles).toEqual([{ s: 0, e: 5, k: 'b' }]);
    expect(s.focused).toBe(false);
    expect(await toastText(page)).toBe('已加粗整行');

    await resetEmpty(page);
    await page.keyboard.type('/ai');
    expect(await menuItems(page, '#slash-menu')).toEqual(['AI 配置']);
    await page.keyboard.press('Enter');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(AI_LINES);
    expect(s.cursor).toMatchObject({ line: 0, col: 'AI 供应商：'.length });
    expect(s.focused).toBe(true);
    await expect.poll(() => toastText(page)).toContain('已插入「AI 配置」模版');
    await page.screenshot({ path: `${SHOTS}/03-ai-template.png` });

 // Structural template insertion within the typing-commit window keeps
    // the typed "/ai" as its own undo step, so one undo only removes the template.
    await page.keyboard.press('Control+z');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['/ai']);
    await page.keyboard.press('Control+z');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['']);

    await setLines(page, [tl('已有内容')]);
    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(0, 4));
    await page.keyboard.type(' /ai');
    await page.keyboard.press('Enter');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['已有内容 ', ...AI_LINES]);
    expect(s.cursor).toMatchObject({ line: 1, col: 'AI 供应商：'.length });
  });

  test('+ 菜单：行首悬停显示；快捷输入 / 整行格式 / AI 模版；底部与 / 同源顺序', async ({ page }) => {
    await setLines(page, [tl('')]);
    await blurEditor(page);
    await page.locator('.cm-line').first().hover();
    await expect(page.locator('.cm-plus')).toBeVisible();
    await page.locator('.cm-plus').first().click();
    await expect(page.locator('#plus-menu')).toBeVisible();
    const labels = await menuItems(page, '#plus-menu');
    expect(labels).toEqual(expect.arrayContaining(['新行', '日期', '网址：', '分隔线', '账号：', '密码：', '备注：', 'AI 配置', '加粗', '斜体', '删除线']));
    await page.locator('#plus-menu .qmenu-item', { hasText: '网址：' }).click();
    let s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['网址：']);
    expect(s.cursor).toMatchObject({ line: 0, col: 3 });
    expect(s.focused).toBe(true);

    await setLines(page, [tl('abc')]);
    await blurEditor(page);
    await page.locator('.cm-line').first().hover();
    await page.locator('.cm-plus').first().click();
    await page.locator('#plus-menu .qmenu-item', { hasText: '加粗' }).click();
    s = await state(page);
    expect(s.lines[0].styles).toEqual([{ s: 0, e: 3, k: 'b' }]);
    expect(s.lines[0].text).toBe('abc');

    await resetEmpty(page);
    await blurEditor(page);
    await page.locator('.cm-line').first().hover();
    await page.locator('.cm-plus').first().click();
    await page.locator('#plus-menu .qmenu-item', { hasText: 'AI 配置' }).click();
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(AI_LINES);

 // 点击外部 / Esc 关闭
    await blurEditor(page);
    await page.locator('.cm-line').first().hover();
    await page.locator('.cm-plus').first().click();
    await expect(page.locator('#plus-menu')).toBeVisible();
    await page.mouse.click(1050, 60);
    await expect(page.locator('#plus-menu')).toBeHidden();
    await blurEditor(page);
    await page.locator('.cm-line').first().hover();
    await page.locator('.cm-plus').first().click();
    await expect(page.locator('#plus-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#plus-menu')).toBeHidden();
  });

  test('底栏快捷输入：9 按钮、日期/网址插入、AI 模版、收起写回配置', async ({ page }) => {
    await resetEmpty(page);
    await expect(page.locator('.quickbtn')).toHaveCount(11);
    expect(await page.locator('.quickbtn[data-tok]').allTextContents()).toEqual(['新行', '日期', '网址：', '账号：', '密码：', '备注：', '分隔线']);
    expect(await page.locator('.quickbtn[data-fmt]').allTextContents()).toEqual(['B加粗', 'I斜体', 'S删除线']);

    await page.locator('.quickbtn[data-tok="date"]').click();
    await sleep(page, 60);
    let s = await state(page);
    expect(s.lines[0].text).toBe(`${todayYmd()} `);

    await page.locator('.quickbtn[data-tpl="ai"]').click();
    await sleep(page, 60);
    s = await state(page);
    // 当前行非空（日期行）→ 模版整块插在其后
    expect(s.lines.map((l: any) => l.text)).toEqual([`${todayYmd()} `, ...AI_LINES]);

    // 收起 → 写回配置并隐藏
    await page.locator('.quickcollapse').click();
    await expect(page.locator('.quickbar')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).__xinlock_lite.getConfig().showQuickbar)).toBe(false);
    await setConfig(page, { showQuickbar: true });
    await expect(page.locator('.quickbar')).toBeVisible();

  });

  test('快捷输入栏：拖动命令可自主排序并写回配置，不误触插入', async ({ page }) => {
    await resetEmpty(page);
    const byId = (id: string) => page.locator(`.quickbtn[data-quick-id="${id}"]`);
    const source = await byId('token:divider').boundingBox();
    const target = await byId('token:newline').boundingBox();
    expect(source).not.toBeNull();
    expect(target).not.toBeNull();
    if (!source || !target) return;

    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 2, target.y + target.height / 2, { steps: 10 });
    await page.mouse.up();

    expect(await page.locator('.quickbtn[data-tok]').evaluateAll((els) => els.map((el) => el.getAttribute('data-tok')))).toEqual([
      'divider', 'newline', 'date', 'url', 'user', 'pwd', 'note',
    ]);
    expect(await page.locator('.quickbtn[data-tpl]').evaluateAll((els) => els.map((el) => el.getAttribute('data-tpl')))).toEqual(['ai']);
    expect(await page.locator('.quickbtn[data-fmt]').evaluateAll((els) => els.map((el) => el.getAttribute('data-fmt')))).toEqual(['b', 'i', 's']);
    const s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['']);
    const order = await page.evaluate(() => (window as any).__xinlock_lite.getConfig().quickOrder);
    expect(order[0]).toBe('token:divider');
    expect(order).toHaveLength(11);
    const expected = ['分隔线', '新行', '日期', '网址：', '账号：', '密码：', '备注：', 'AI 配置', '加粗', '斜体', '删除线'];
    // / 命令菜单同步最新顺序
    await page.locator('.cm-content').click();
    await page.keyboard.type('/');
    await expect(page.locator('#slash-menu')).toBeVisible();
    expect(await menuItems(page, '#slash-menu')).toEqual(expected);
    await page.keyboard.press('Escape');
    await setLines(page, [tl('')]);
    // 行首 + 菜单也同步最新顺序
    await blurEditor(page);
    await page.locator('.cm-line').first().hover();
    await page.locator('.cm-plus').first().click();
    await expect(page.locator('#plus-menu')).toBeVisible();
    expect(await menuItems(page, '#plus-menu')).toEqual(expected);
    await page.keyboard.press('Escape');

    // 拖动结束后普通点击仍然可用
    await byId('token:date').click();
    await sleep(page, 60);
    expect((await state(page)).lines[0].text).toBe(`${todayYmd()} `);
  });
});

test.describe('W2 编辑器 · 装饰 / 剪贴板 / 分隔线', () => {
  let errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors = await openApp(page);
  });
  test.afterEach(() => expect(errors, 'console/page errors').toEqual([]));

  test('标签 / 日期 / 密码等宽装饰与边界', async ({ page }) => {
    await setLines(page, [
      tl('账号：abc123'),
      tl('密码：Abc123!@#'),
      tl('2026-12-28 今天标题'),
      tl('网址：https://example.com'),
      tl('短:半角值'),
      tl('/前缀：不解析'),
      tl('带 空格：不解析'),
      tl('超过八个字的标签名：不解析'),
      tl(''),
    ]);
    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(8, 0));
    await page.waitForTimeout(60);
    const lines = page.locator('.cm-line');
    await expect(lines.nth(0).locator('.cm-lbl')).toHaveText('账号：');
    await expect(lines.nth(0).locator('.cm-val')).toHaveText('abc123');
    await expect(lines.nth(1).locator('.cm-lbl')).toHaveText('密码：');
    await expect(lines.nth(1).locator('.cm-val-mono')).toHaveText('Abc123!@#');
    await expect(lines.nth(2).locator('.cm-dt')).toHaveText('2026-12-28');
    await expect(lines.nth(2).locator('.cm-etitle')).toHaveText('今天标题');
    await expect(lines.nth(5).locator('.cm-lbl')).toHaveCount(0);
    await expect(lines.nth(6).locator('.cm-lbl')).toHaveCount(0);
    await expect(lines.nth(7).locator('.cm-lbl')).toHaveCount(0);

    const mono = await lines.nth(1).locator('.cm-val-mono').evaluate((el) => {
      const c = getComputedStyle(el);
      const body = getComputedStyle(document.querySelector('.paper')!).fontFamily;
      return { ff: c.fontFamily.toLowerCase(), body: body.toLowerCase() };
    });
    expect(mono.ff).not.toBe(mono.body);
  });

  test('旧行与划掉续行（Ctrl+Shift+X）：同标签前缀、旧行不重复划、一步撤销；旧行搜索高亮区分', async ({ page }) => {
    await setLines(page, [tl('密码：OldPass'), tl('下一行')]);
    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(0, 3));
    await page.keyboard.press('Control+Shift+X');
    let s = await state(page);
    expect(s.lines.map((l: any) => ({ text: l.text, old: !!l.old }))).toEqual([
      { text: '密码：OldPass', old: true },
      { text: '密码：', old: false },
      { text: '下一行', old: false },
    ]);
    expect(s.cursor).toMatchObject({ line: 1, col: 3 });
    expect(await toastText(page)).toContain('已划掉旧行');

    await page.keyboard.press('Control+z');
    s = await state(page);
    expect(s.lines.map((l: any) => ({ text: l.text, old: !!l.old }))).toEqual([
      { text: '密码：OldPass', old: false },
      { text: '下一行', old: false },
    ]);

    await page.evaluate(() => (window as any).__xinlock_lite.setSearch('关键词'));
    await setLines(page, [tl('关键词 普通'), tl('关键词 旧行', { old: true })]);
    await page.waitForTimeout(60);
    expect((await state(page)).searchCount).toBe(2);
    const bgs = await page.evaluate(() => {
      const normal = document.querySelector('.cm-line:not(.cm-old) .cm-search-hit') as HTMLElement;
      const old = document.querySelector('.cm-line.cm-old .cm-search-hit') as HTMLElement;
      return { normal: getComputedStyle(normal).backgroundImage, old: getComputedStyle(old).backgroundImage };
    });
    expect(bgs.normal).not.toBe(bgs.old);
    await page.evaluate(() => (window as any).__xinlock_lite.setSearch(''));

    await setLines(page, [tl('普通一行')]);
    await page.keyboard.press('Control+Shift+X');
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['普通一行', '']);
    expect(s.lines[0].old).toBe(true);
    await resetEmpty(page);
    await page.keyboard.press('Control+Shift+X');
    expect(await toastText(page)).toBe('空行无需划线');
  });

  test('分隔线：--- 回车 / Ctrl+Shift+L / × 删除 / 复制导出为 ---；粘贴独立 --- 转分隔线、富文本只取纯文本', async ({ page }) => {
    await resetEmpty(page);
    await page.keyboard.type('---');
    await page.keyboard.press('Enter');
    let s = await state(page);
    expect(s.lines.map((l: any) => l.kind)).toEqual(['divider', 'text']);
    await expect(page.locator('.cm-divider-line')).toHaveCount(1);
    await expect(page.locator('.cm-divider-line .cm-div-rule')).toHaveCount(2);
    await expect(page.locator('.cm-divider-line .cm-div-diamond')).toHaveCount(1);
    await page.screenshot({ path: `${SHOTS}/05-divider.png` });

    // × 删除
    const div = page.locator('.cm-divider-line').first();
    await div.hover();
    await div.locator('.cm-div-x').click();
    await page.waitForTimeout(40);
    s = await state(page);
    expect(s.lines.map((l: any) => l.kind)).toEqual(['text']);

    // 复制为 --- 且不带样式标记
    await setLines(page, [tl('第一行', { styles: [{ s: 0, e: 3, k: 'b' }] }), dv(), tl('第三行')]);
    await page.keyboard.press('Control+a');
    const copied = await syntheticCopy(page);
    expect(copied.types).toEqual(['text/plain']);
    expect(copied.text).toBe('第一行\n---\n第三行');

    // 粘贴多行：独立 --- 转分隔线
    await resetEmpty(page);
    await syntheticPaste(page, { 'text/plain': '第一行\n---\n第三行' });
    s = await state(page);
    expect(s.lines.map((l: any) => (l.kind === 'divider' ? 'DIV' : l.text))).toEqual(['第一行', 'DIV', '第三行']);
    expect(s.cursor).toMatchObject({ line: 2, col: 3 });

    // HTML 只取纯文本；仅图片忽略
    await resetEmpty(page);
    await syntheticPaste(page, { 'text/plain': '纯文本A\n纯文本B', 'text/html': '<b>纯文本A</b><br>纯文本B' });
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['纯文本A', '纯文本B']);
    await resetEmpty(page);
    await syntheticPaste(page, { 'text/html': '<img src="https://example.com/a.png">' });
    s = await state(page);
    expect(s.lines.map((l: any) => l.text)).toEqual(['']);
  });
});

test.describe('W2 编辑器 · IME / 对齐 / 性能 / 设置联动', () => {
  let errors: string[] = [];
  test.beforeEach(async ({ page }) => {
    errors = await openApp(page);
  });
  test.afterEach(() => expect(errors, 'console/page errors').toEqual([]));

  test('IME 组合态：不触发 / 菜单、Enter 不拆行；提交后文本/光标正确', async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    await resetEmpty(page);
    await sleep(page, 60);
    await page.keyboard.insertText('账号：');
    await cdp.send('Input.imeSetComposition', { text: "zhang'hao/", selectionStart: 10, selectionEnd: 10 });
    await sleep(page, 60);
    expect(await slashState(page), '组合期间不出现 / 菜单').toBeNull();
    let s = await state(page);
    expect(s.lines).toHaveLength(1);
    expect(s.focused).toBe(true);

    const committed = '这是一段很长的中文输入法组合文字，用于验证偏移映射与光标位置是否正确。';
    await cdp.send('Input.insertText', { text: committed });
    await sleep(page, 80);
    s = await state(page);
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0].text).toBe('账号：' + committed);
    expect(s.cursor).toMatchObject({ line: 0, col: 3 + committed.length });
    expect(await slashState(page)).toBeNull();

    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await sleep(page, 50);
    expect(await page.evaluate(() => (window as any).__xinlock_lite.isComposing())).toBe(true);
    const enterDuringComp = await page.evaluate(() => {
      const content = document.querySelector('.cm-content') as HTMLElement;
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, which: 229, isComposing: true, bubbles: true, cancelable: true });
      content.dispatchEvent(ev);
      return { prevented: ev.defaultPrevented };
    });
    expect(enterDuringComp.prevented).toBe(false);
    await sleep(page, 40);
    s = await state(page);
    expect(s.lines.length, '组合态 Enter 不应拆行').toBe(1);
    await cdp.send('Input.insertText', { text: '中' });
    await sleep(page, 60);
    s = await state(page);
    expect(s.lines.length).toBe(1);
    expect(await page.evaluate(() => (window as any).__xinlock_lite.isComposing())).toBe(false);
  });

  test('横线对齐 spot check：3 字体 × 3 规则，行盒高度为 lh 整数倍且无横向溢出', async ({ page }) => {
    test.setTimeout(120000);
    const alignLines = [
      tl('账号：abc 123 测试标题'),
      tl('The quick brown fox jumps over 0123456789'),
      tl('折行测试'.repeat(130)),
      tl('表情😀𠮷生僻字「」𪚥 test'),
      dv(),
      tl(''),
      tl('A'.repeat(320)),
      tl('2026-12-28 日期行'),
    ];
    await setLines(page, alignLines);
    await setConfig(page, { size: 14.5, leading: 2.05 });
    for (const font of ['serif', 'sans', 'kai']) {
      for (const rule of ['none', 'dashed', 'solid']) {
        await setConfig(page, { font, rule });
        const g = await lineGeometry(page);
        expect(g.rule).toBe(rule);
        expect(g.scrollerScrollWidth).toBeLessThanOrEqual(g.scrollerClientWidth + 1);
        for (const ln of g.lines) {
          const ratio = ln.height / g.lineHeightVar;
          expect(Math.abs(ratio - Math.round(ratio)), `${font}/${rule} ${ln.text} h=${ln.height} lh=${g.lineHeightVar}`).toBeLessThan(0.06);
          expect(Math.round(ratio)).toBeGreaterThanOrEqual(1);
        }
      }
    }
    fs.writeFileSync(`${SHOTS}/alignment-spot.json`, JSON.stringify(await lineGeometry(page), null, 2));
    await page.screenshot({ path: `${SHOTS}/06-alignment.png` });
  });

  test('性能 smoke：粘贴 1000 行 ≤ 1s、可继续编辑；搜索高亮 500 处 ≤ 300ms', async ({ page }) => {
    test.setTimeout(120000);
    await resetEmpty(page);
    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(0, 0));
    const result = await page.evaluate(async () => {
      const text = Array.from({ length: 1000 }, (_, i) => `第 ${i + 1} 行 粘贴内容 账号 ${i + 1}`).join('\n');
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const content = document.querySelector('.cm-content') as HTMLElement;
      const t0 = performance.now();
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      const syncMs = performance.now() - t0;
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const totalMs = performance.now() - t0;
      const s = (window as any).__xinlock_lite.editorState();
      return { syncMs, totalMs, lineCount: s.lines.length, first: s.lines[0].text, last: s.lines[999].text };
    });
    expect(result.lineCount).toBe(1000);
    expect(result.first).toBe('第 1 行 粘贴内容 账号 1');
    expect(result.last).toBe('第 1000 行 粘贴内容 账号 1000');
    expect(result.totalMs).toBeLessThan(1000);

    await page.keyboard.type('XYZ');
    let s = await state(page);
    expect(s.lines.length).toBe(1000);
    expect(s.lines[999].text.endsWith('XYZ')).toBe(true);

    await page.evaluate(() => (window as any).__xinlock_lite.typeAt(500, 5));
    await page.keyboard.insertText('插入成功');
    s = await state(page);
    expect(s.lines.length).toBe(1000);
    expect(s.lines[500].text).toContain('插入成功');

    // 500 处搜索高亮
    await setLines(page, Array.from({ length: 500 }, (_, i) => tl(`关键词 第 ${i + 1} 行`)));
    const t0 = Date.now();
    await page.evaluate(() => (window as any).__xinlock_lite.setSearch('关键词'));
    await page.waitForTimeout(20);
    const searchMs = Date.now() - t0 - 20;
    s = await state(page);
    expect(s.searchCount).toBe(500);
    expect(searchMs).toBeLessThan(300);
    await page.evaluate(() => (window as any).__xinlock_lite.setSearch(''));
  });

  test('设置联动：行号开关、主题/明暗变量、字体/字号/行距/字色实时生效', async ({ page }) => {
    await setLines(page, [tl('账号：abc'), tl('密码：Abc123!')]);
    const gutterBefore = await page.locator('.cm-lnum-gutter').count();
    expect(gutterBefore).toBe(0);

    await setConfig(page, { lineNumbers: true });
    await expect(page.locator('.cm-lnum-gutter')).toHaveCount(1);
    expect((await state(page)).lineNumbers).toBe(true);
    await setConfig(page, { lineNumbers: false });
    expect(await page.locator('.cm-lnum-gutter').count()).toBe(0);

    await setConfig(page, { font: 'kai', size: 16, leading: 1.65, rule: 'solid', theme: 'ye', tone: 'dark', ink: 2 });
    const styles = await page.evaluate(() => {
      const root = document.documentElement;
      const line = document.querySelector('.cm-line') as HTMLElement;
      const paper = document.querySelector('.paper') as HTMLElement;
      const cs = getComputedStyle(line);
      return {
        theme: root.dataset.theme,
        tone: root.dataset.tone,
        rule: paper.dataset.rule,
        fs: cs.fontSize,
        lh: cs.lineHeight,
        ff: cs.fontFamily,
        bodyInk: getComputedStyle(root).getPropertyValue('--body-ink').trim(),
        inkIdx: (window as any).__xinlock_lite.getConfig().ink,
      };
    });
    expect(styles.theme).toBe('ye');
    expect(styles.tone).toBe('dark');
    expect(styles.rule).toBe('solid');
    expect(styles.fs).toBe('16px');
    expect(styles.lh).toBe('26.5px');
    expect(styles.ff).toContain('KaiTi');
    expect(styles.inkIdx).toBe(2);
    expect(styles.bodyInk).toBeTruthy();
    await page.screenshot({ path: `${SHOTS}/07-settings-dark.png` });

    await setConfig(page, { theme: 'xuan', tone: 'light', font: 'serif', size: 14.5, leading: 2.05, rule: 'dashed', ink: 0 });
  });
});
