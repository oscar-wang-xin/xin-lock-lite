import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { collectErrors, gotoUnlock, sampleSeed, unlockViaUi } from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/w3-shots');

test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

function txt(id: string, text: string, old = false) {
  return { id, kind: 'text' as const, text, ...(old ? { old: true } : {}) };
}

function makeDoc() {
  return {
    schema: 1,
    activeTabId: 'b',
    updatedAt: '2026-12-28T00:00:00Z',
    customQuick: [],
    tabs: [
      {
        id: 'a',
        name: '购物',
        order: 0,
        lines: [
          txt('a1', '京东 购物'),
          txt('a2', '旧账号：京东', true),
          { id: 'ad', kind: 'divider' as const },
          txt('a3', 'XiaoMan_88'),
        ],
      },
      {
        id: 'b',
        name: '服务器',
        order: 1,
        lines: [txt('b1', '密码：Abc123!@#'), txt('b2', '密码：123456'), txt('b3', '备用码：abc123!')],
      },
      {
        id: 'c',
        name: '邮箱',
        order: 2,
        lines: [txt('c1', 'XIAOMAN@example.com'), txt('c2', '另一个京东'), txt('c3', '密码：Abc123')],
      },
    ],
  };
}

async function openWithDoc(page: Page, doc: unknown = makeDoc()): Promise<string[]> {
  const errors = collectErrors(page);
  await gotoUnlock(page, sampleSeed({ doc }));
  await unlockViaUi(page);
  await page.waitForSelector('.tab');
  return errors;
}

async function hook<T>(page: Page, fn: (x: any) => T, arg?: unknown): Promise<T> {
  return page.evaluate(
    ([source, a]) => {
      const x = (window as unknown as { __xinlock_lite: any }).__xinlock_lite;
      // eslint-disable-next-line no-new-func
      return (new Function('x', 'a', `return (${source})(x, a)`))(x, a);
    },
    [fn.toString(), arg] as const,
  );
}

async function activeTab(page: Page): Promise<string | null> {
  return page.locator('.tab.on').getAttribute('data-tab');
}

async function tabNames(page: Page): Promise<string[]> {
  return page.locator('.tab .tab-name').allInnerTexts();
}

test('W3a tabs: switch preserves edits, stats follow active tab, one-click switch while editing', async ({ page }) => {
  const errors = await openWithDoc(page);
  expect(await activeTab(page)).toBe('b');
  expect(await tabNames(page)).toEqual(['购物', '服务器', '邮箱']);
  await expect(page.locator('.status-mid')).toContainText('密码 2');
  await expect(page.locator('.status-mid')).toContainText('字母+数字+符号 1');
  await expect(page.locator('.status-mid')).toContainText('纯数字 1');

 // Edit tab b, then switch with a single click ().
  const firstLine = page.locator('.cm-line').first();
  await firstLine.click();
  await page.keyboard.press('End');
  await page.keyboard.type('XYZ');
  await expect(firstLine).toContainText('XYZ');

  await page.locator('.tab[data-tab="a"]').click();
  expect(await activeTab(page)).toBe('a');
  await expect(page.locator('.cm-content')).toContainText('京东 购物');
  await expect(page.locator('.cm-content')).toContainText('XiaoMan_88');
  await expect(page.locator('.status-mid')).toContainText('密码 0');

  await page.locator('.tab[data-tab="b"]').click();
  await expect(page.locator('.cm-content')).toContainText('Abc123!@#XYZ');
  await expect(page.locator('.status-mid')).toContainText('密码 2');

  await page.screenshot({ path: path.join(shotsDir, '01-tabs-switch.png') });
  expect(errors).toEqual([]);
});

test('W3a tabs: create, inline rename, limits, duplicates and Ctrl+T', async ({ page }) => {
  const errors = await openWithDoc(page);

  // Plus creates a blank tab and focuses inline rename.
  await page.locator('.tab-add').click();
  const renameInput = page.locator('.tab-input');
  await expect(renameInput).toBeVisible();
  await expect(renameInput).toBeFocused();
  expect(await activeTab(page)).not.toBe('b');
  await renameInput.fill('银行卡');
  await renameInput.press('Enter');
  await expect(page.locator('.tab.on .tab-name')).toHaveText('银行卡');
  expect((await tabNames(page)).at(-1)).toBe('银行卡');

  // Empty rename reverts to previous name; Escape cancels.
  await page.locator('.tab.on').dblclick();
  await expect(page.locator('.tab-input')).toBeVisible();
  await page.locator('.tab-input').fill('   ');
  await page.locator('.tab-input').press('Enter');
  await expect(page.locator('.tab.on .tab-name')).toHaveText('银行卡');

  await page.locator('.tab.on').dblclick();
  await page.locator('.tab-input').fill('不要保存');
  await page.locator('.tab-input').press('Escape');
  await expect(page.locator('.tab.on .tab-name')).toHaveText('银行卡');

  // Ctrl+T opens rename; maxlength clamps to 16 chars; duplicate names are allowed.
  await page.keyboard.press('Control+t');
  await expect(page.locator('.tab-input')).toBeVisible();
  const longName = '一二三四五六七八九十一二三四五六七八';
  await page.locator('.tab-input').fill(longName);
  expect(await page.locator('.tab-input').inputValue()).toHaveLength(16);
  await page.locator('.tab-input').press('Enter');
  await expect(page.locator('.tab.on .tab-name')).toHaveText('一二三四五六七八九十一二三四五六');

  // Rename another tab to the same name as "购物".
  await page.locator('.tab[data-tab="b"]').dblclick();
  await page.locator('.tab-input').fill('购物');
  await page.locator('.tab-input').press('Enter');
  expect(await tabNames(page)).toContain('购物');
  expect((await tabNames(page)).filter((n) => n === '购物')).toHaveLength(2);
  const doc = await hook(page, (x) => x.getDoc());
  expect(doc.tabs.filter((t: any) => t.name === '购物')).toHaveLength(2);
  expect(new Set(doc.tabs.map((t: any) => t.id)).size).toBe(doc.tabs.length);

 // while rename input focused, click + saves old name and opens rename for new tab.
  await page.locator('.tab.on').dblclick();
  await page.locator('.tab-input').fill('临时改名');
  await page.locator('.tab-add').click();
  await expect(page.locator('.tab-input')).toBeVisible();
  const namesAfter = await tabNames(page);
  expect(namesAfter).toContain('临时改名');
  expect((await hook(page, (x) => x.getDoc())).tabs.at(-1).name).toBe('我的密码');
  expect(await page.locator('.tab-input')).toBeFocused();
  await page.locator('.tab-input').fill('最后一个');
  await page.locator('.tab-input').press('Enter');
  await expect(page.locator('.tab.on .tab-name')).toHaveText('最后一个');

  await page.screenshot({ path: path.join(shotsDir, '02-tabs-renamed.png') });
  expect(errors).toEqual([]);
});

test('W3a tabs: context menu reorder, clear old lines (confirm + undo), delete confirm and last tab', async ({ page }) => {
  const errors = await openWithDoc(page);

  // Right-click context menu on tab c: move left.
  await page.locator('.tab[data-tab="c"]').click({ button: 'right' });
  const menu = page.locator('.ctxmenu');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('重命名');
  await expect(menu).toContainText('左移');
  await expect(menu).toContainText('右移');
  await expect(menu).toContainText('清除划线旧行');
  await expect(menu).toContainText('删除标签页');
  await menu.getByRole('menuitem', { name: '左移' }).click();
  expect(await tabNames(page)).toEqual(['购物', '邮箱', '服务器']);
  expect((await hook(page, (x) => x.getDoc())).tabs.map((t: any) => t.name)).toEqual(['购物', '邮箱', '服务器']);

  // Drag reorder via real drag events (move c before a).
  await page.evaluate(() => {
    const from = document.querySelector('.tab[data-tab="c"]') as HTMLElement;
    const to = document.querySelector('.tab[data-tab="a"]') as HTMLElement;
    const dt = new DataTransfer();
    const rect = to.getBoundingClientRect();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + 2 }));
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rect.left + 2 }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  });
  await expect.poll(() => tabNames(page)).toEqual(['邮箱', '购物', '服务器']);

  // Clear old lines on active tab a (switch to it first): confirm dialog + undoable.
  await page.locator('.tab[data-tab="a"]').click();
  await expect(page.locator('.cm-content')).toContainText('旧账号：京东');
  await page.locator('.tab[data-tab="a"]').click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: /清除划线旧行/ }).click();
  const modal = page.locator('.modal');
  await expect(modal).toBeVisible();
  await expect(modal.locator('h2')).toHaveText('清除划线旧行？');
  await expect(modal).toContainText('1 行划线旧行');
  await page.screenshot({ path: path.join(shotsDir, '03-clear-old-confirm.png') });
  await modal.getByRole('button', { name: '取消' }).click();
  await expect(modal).toBeHidden();
  await expect(page.locator('.cm-content')).toContainText('旧账号：京东');

  await page.locator('.tab[data-tab="a"]').click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: /清除划线旧行/ }).click();
  await page.locator('.modal').getByRole('button', { name: '清除' }).click();
  await expect(page.locator('.cm-content')).not.toContainText('旧账号：京东');
  await expect(page.locator('.toast')).toContainText('已清除 1 行旧行');
  const afterClear = await hook(page, (x) => x.getDoc());
  expect(afterClear.tabs.find((t: any) => t.id === 'a').lines.some((l: any) => l.old)).toBe(false);

  // Active-tab clear-old is undoable through the editor history.
 // 点击正文空白处（末行下方）会新建末尾行，故这里点已有行来只聚焦编辑器、不改文档。
  await page.locator('.cm-line').first().click();
  await page.keyboard.press('Control+z');
  await expect(page.locator('.cm-content')).toContainText('旧账号：京东');

  // Delete with confirm (cancel keeps, confirm deletes and moves to neighbor).
  await page.locator('.tab[data-tab="a"]').click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: '删除标签页' }).click();
  await expect(page.locator('.modal h2')).toHaveText('删除「购物」？');
  await page.screenshot({ path: path.join(shotsDir, '04-delete-confirm.png') });
  await page.locator('.modal').getByRole('button', { name: '取消' }).click();
  expect(await tabNames(page)).toEqual(['邮箱', '购物', '服务器']);
  await page.locator('.tab[data-tab="a"]').click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: '删除标签页' }).click();
  await page.locator('.modal').getByRole('button', { name: '确认删除' }).click();
  await expect.poll(() => tabNames(page)).toEqual(['邮箱', '服务器']);
  expect(await activeTab(page)).not.toBe('a');
  expect(await activeTab(page)).toBeTruthy();

  // Delete remaining tabs until only one is left, then delete last -> fresh blank tab.
  await hook(page, (x) => {
    const ids = x.getTabs().map((t: any) => t.id);
    for (const id of ids) if (id !== x.activeTabId()) x.deleteTab(id);
  });
  await expect.poll(() => page.locator('.tab').count()).toBe(1);
  await page.locator('.tab').first().click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: '删除标签页' }).click();
  await expect(page.locator('.modal')).toContainText('这是最后一个标签页');
  await page.locator('.modal').getByRole('button', { name: '确认删除' }).click();
  await expect(page.locator('.tab')).toHaveCount(1);
  await expect(page.locator('.tab .tab-name')).toHaveText('我的密码');
  const fresh = await hook(page, (x) => x.getDoc());
  expect(fresh.tabs).toHaveLength(1);
  expect(fresh.tabs[0].lines.filter((l: any) => l.kind === 'text').map((l: any) => l.text)).toEqual(['']);

  expect(errors).toEqual([]);
});

test('W3a tabs: many tabs scroll horizontally without squeezing shell; F2 rename and right move', async ({ page }) => {
  const errors = await openWithDoc(page);
  await hook(page, (x) => {
    for (let i = 0; i < 12; i += 1) x.addTab();
  });
  await expect(page.locator('.tab')).toHaveCount(15);
  const overflow = await page.locator('.tabbar').evaluate((el) => el.scrollWidth > el.clientWidth + 4);
  expect(overflow).toBe(true);
  // Active (newest) tab is scrolled into view inside the tab bar.
  const visible = await page.evaluate(() => {
    const bar = document.querySelector('.tabbar') as HTMLElement;
    const tab = document.querySelector('.tab.on') as HTMLElement;
    const b = bar.getBoundingClientRect();
    const t = tab.getBoundingClientRect();
    return t.left >= b.left - 1 && t.right <= b.right + 1;
  });
  expect(visible).toBe(true);
  // Title bar buttons remain visible and not overlapped.
  await expect(page.locator('.titlebar .winbtns')).toBeVisible();
  await page.screenshot({ path: path.join(shotsDir, '07-many-tabs.png') });

  // F2 starts inline rename on the focused tab.
  await page.locator('.tab[data-tab="c"]').click();
  await page.locator('.tab[data-tab="c"]').press('F2');
  await expect(page.locator('.tab-input')).toBeVisible();
  await page.locator('.tab-input').fill('邮箱2');
  await page.locator('.tab-input').press('Enter');
  await expect(page.locator('.tab[data-tab="c"] .tab-name')).toHaveText('邮箱2');

  // Right move from the context menu.
  await page.locator('.tab[data-tab="c"]').click({ button: 'right' });
  await page.locator('.ctxmenu').getByRole('menuitem', { name: '右移' }).click();
  const names = await tabNames(page);
  expect(names.slice(0, 4)).toEqual(['购物', '服务器', '我的密码', '邮箱2']);
  expect(errors).toEqual([]);
});

test('W3b global search: counts, badges, hit navigation, old lines, case/special chars, Esc and tab switch', async ({ page }) => {
  const errors = await openWithDoc(page);

  await page.keyboard.press('Control+f');
  const input = page.locator('.searchbar input');
  await expect(input).toBeFocused();
  await input.fill('京东');
  await expect(page.locator('.search-count')).toHaveText('3 处 · 2 个标签页');
  await expect(page.locator('.tab[data-tab="a"] .badge.on')).toHaveText('2');
  await expect(page.locator('.tab[data-tab="c"] .badge.on')).toHaveText('1');
  await expect(page.locator('.tab[data-tab="b"] .badge')).not.toHaveClass(/\bon\b/);

  // Active tab b has no hit; Enter jumps to next matching tab c.
  await input.press('Enter');
  expect(await activeTab(page)).toBe('c');
  await expect(page.locator('.cm-search-hit')).toHaveCount(1);
  await expect(page.locator('.cm-search-hit-current')).toHaveCount(1);
  expect((await hook(page, (x) => x.getSearch())).hitTabId).toBe('c');

  // Next crosses to tab a (first hit), then to old-line hit, then wraps to c.
  await input.press('Enter');
  expect(await activeTab(page)).toBe('a');
  await expect(page.locator('.cm-search-hit')).toHaveCount(2);
  await expect(page.locator('.cm-search-hit-current')).toHaveCount(1);
  expect((await hook(page, (x) => x.getSearch())).hitIndex).toBe(0);
  await input.press('Enter');
  expect((await hook(page, (x) => x.getSearch())).hitIndex).toBe(1);
  await expect(page.locator('.cm-old .cm-search-hit-current')).toHaveCount(1);
  await page.screenshot({ path: path.join(shotsDir, '05-search-old-hit.png') });
  await input.press('Enter');
  expect(await activeTab(page)).toBe('c');
  expect((await hook(page, (x) => x.getSearch())).hitIndex).toBe(0);

  // Shift+Enter goes backwards across tabs.
  await input.press('Shift+Enter');
  expect(await activeTab(page)).toBe('a');
  expect((await hook(page, (x) => x.getSearch())).hitIndex).toBe(1);

  // Case-insensitive across tabs.
  await input.fill('xiaoman');
  await expect(page.locator('.search-count')).toHaveText('2 处 · 2 个标签页');
  await expect(page.locator('.tab[data-tab="a"] .badge.on')).toHaveText('1');
  await expect(page.locator('.tab[data-tab="c"] .badge.on')).toHaveText('1');

  // Literal special characters do not crash.
  await input.fill('.*+?()[]\\#：');
  await expect(page.locator('.search-count')).toHaveText('0 处 · 无匹配内容');
  await expect(page.locator('.cm-search-hit')).toHaveCount(0);

  // Ctrl+F again selects the existing query for overwrite.
  await input.fill('京东');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+f');
  const sel = await input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
  expect(sel).toEqual([0, 2]);

  // Switching tabs keeps query and highlights; counts stay global.
  await page.locator('.tab[data-tab="c"]').click();
  await expect(input).toHaveValue('京东');
  await expect(page.locator('.search-count')).toHaveText('3 处 · 2 个标签页');
  await expect(page.locator('.cm-search-hit')).toHaveCount(1);

  // Editing active tab updates counts live.
  await page.locator('.cm-line').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' 京东');
  await expect(page.locator('.search-count')).toHaveText('4 处 · 2 个标签页');
  await page.keyboard.press('Control+z');
  await expect(page.locator('.search-count')).toHaveText('3 处 · 2 个标签页');

  // Search is never persisted into VaultDoc.
  const persisted = await hook(page, (x) => x.getDoc());
  expect(Object.keys(persisted).sort()).toEqual(['activeTabId', 'customQuick', 'schema', 'tabs', 'updatedAt']);
  expect(JSON.stringify(persisted)).not.toContain('query');

  // Esc from search input clears query/highlights and returns focus to editor.
  await input.focus();
  await input.press('Escape');
  await expect(input).toHaveValue('');
  await expect(page.locator('.search-count')).toHaveText('');
  await expect(page.locator('.cm-search-hit')).toHaveCount(0);
  await expect(page.locator('.tab .badge.on')).toHaveCount(0);
  expect(await page.evaluate(() => !!document.activeElement?.closest('.cm-editor'))).toBe(true);

  // Esc from editor also clears search.
  await page.keyboard.press('Control+f');
  await input.fill('京东');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('');
  await expect(page.locator('.cm-search-hit')).toHaveCount(0);

  expect(errors).toEqual([]);
});

test('W3c password stats: categories, old/empty/other-label exclusions and live edit', async ({ page }) => {
  const doc = {
    schema: 1,
    activeTabId: 's',
    updatedAt: '2026-12-28T00:00:00Z',
    customQuick: [],
    tabs: [
      {
        id: 's',
        name: '统计',
        order: 0,
        lines: [
          txt('1', '密码：Abc123!@#'),
          txt('2', '密码：Abc123'),
          txt('3', '密码：123456'),
          txt('4', '密码：abcdef'),
          txt('5', '密码：密码@'),
          txt('6', '密码：999999', true),
          txt('7', '密码：'),
          txt('8', '备用码：Abc123!'),
        ],
      },
      { id: 't', name: '另一页', order: 1, lines: [txt('9', '密码：Abc123'), txt('10', '密码：abc123')] },
    ],
  };
  const errors = await openWithDoc(page, doc);
  const mid = page.locator('.status-mid');
  await expect(mid).toContainText('密码 5');
  await expect(mid).toContainText('字母+数字+符号 1');
  await expect(mid).toContainText('字母+数字 1');
  await expect(mid).toContainText('纯数字 1');
  await expect(mid).toContainText('纯字母 1');
  await expect(mid).toContainText('其他 1');
  await expect(mid).not.toContainText('密码 6');

  // Switch tab: stats follow the active tab.
  await page.locator('.tab[data-tab="t"]').click();
  await expect(mid).toContainText('密码 2');
  await expect(mid).toContainText('字母+数字 2');

  // Live edit: add a symbol to a pure alphanumeric password -> category changes.
  await page.locator('.tab[data-tab="s"]').click();
  const line = page.locator('.cm-line').nth(1);
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(mid).toContainText('密码 5');
  await expect(mid).toContainText('字母+数字+符号 2');
  const partsAfterEdit = await hook(page, (x) => x.getStats().parts.map((p: any) => p.label));
  expect(partsAfterEdit).not.toContain('字母+数字');

  // Undo restores the previous stats.
  await page.keyboard.press('Control+z');
  await expect(mid).toContainText('字母+数字+符号 1');
  await expect(mid).toContainText('字母+数字 1');

  await page.screenshot({ path: path.join(shotsDir, '06-stats.png') });
  expect(errors).toEqual([]);
});

test('W3d shortcut config: validation, routing, status hints and reset', async ({ page }) => {
  const errors = await openWithDoc(page);
  const before = await hook(page, (x) => x.getShortcuts());
  expect(before).toMatchObject({
    search: 'Ctrl+F', bold: 'Ctrl+B', italic: 'Ctrl+I', del: 'Ctrl+Shift+D',
    strike: 'Ctrl+Shift+X', divider: 'Ctrl+Shift+L', settings: 'Ctrl+,', lock: 'Ctrl+Shift+Q',
  });

  // Invalid/fixed/conflict are rejected without changing config.
  const rejected = await hook(page, (x) => [
    x.setShortcut('bold', 'B'),
    x.setShortcut('bold', 'Ctrl+Z'),
    x.setShortcut('bold', 'Ctrl+Shift+L'),
  ]);
  expect(rejected.map((r: any) => r.reason)).toEqual(['invalid', 'fixed', 'conflict']);
  expect(await hook(page, (x) => x.getShortcuts())).toEqual(before);
  await expect(page.locator('.toast')).toContainText('冲突');

  // Rebind strike + divider; status hints update; new key works and old key does not.
  await hook(page, (x) => {
    x.setShortcut('strike', 'Ctrl+Alt+X');
    x.setShortcut('divider', 'Ctrl+Alt+L');
  });
  await expect(page.locator('.status-left')).toContainText('Ctrl+Alt+X 划掉续行');
  await expect(page.locator('.status-left')).toContainText('Ctrl+Alt+L 分隔线');

  const line = page.locator('.cm-line').first();
  await line.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Control+Shift+L');
  await expect(page.locator('.cm-divider-line')).toHaveCount(0);
  await page.keyboard.press('Control+Alt+L');
  await expect(page.locator('.cm-divider-line')).toHaveCount(1);

  await page.locator('.cm-line').filter({ hasText: '密码：Abc123!@#' }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Control+Alt+X');
  await expect(page.locator('.cm-old')).toHaveCount(1);

  // Reset restores defaults and hints.
  await hook(page, (x) => x.resetShortcuts());
  expect(await hook(page, (x) => x.getShortcuts())).toEqual(before);
  await expect(page.locator('.status-left')).toContainText('Ctrl+Shift+X 划掉续行');
  await expect(page.locator('.status-left')).toContainText('Ctrl+Shift+L 分隔线');
  await expect(page.locator('.status-left')).toContainText('Ctrl+Enter 新行');

  expect(errors).toEqual([]);
});
