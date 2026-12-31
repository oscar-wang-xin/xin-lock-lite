import { expect, test, type Page } from '@playwright/test';
import { collectErrors, gotoSeededApp } from './auth-helpers.ts';
import { dv, openApp, setLines, state, tl } from './editor-helpers.ts';

async function mockCall<T>(page: Page, fn: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ({ f, a }) => {
      const mock = (
        window as unknown as { __xinlock_lite: { mock: Record<string, (...xs: unknown[]) => T> } }
      ).__xinlock_lite.mock;
      return mock[f](...a);
    },
    { f: fn, a: args },
  ) as Promise<T>;
}

async function typeInEditor(page: Page, text: string): Promise<void> {
  await page.locator('.cm-content').click();
  await page.evaluate(() => {
    (window as unknown as { __xinlock_lite: { typeAt: (line: number, col: number) => void } }).__xinlock_lite.typeAt(0, 0);
  });
  await page.keyboard.type(text, { delay: 0 });
}

async function docText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const doc = (window as unknown as {
      __xinlock_lite: { getDoc: () => { tabs: { lines: { kind?: string; text?: string }[] }[] } };
    }).__xinlock_lite.getDoc();
    return doc.tabs[0].lines.map((l) => (l.kind === 'divider' ? '---' : (l.text ?? ''))).join('\n');
  });
}

test.use({ viewport: { width: 1280, height: 900 } });

test('type then immediate Enter → Ctrl+Z only removes Enter', async ({ page }) => {
  const errors = collectErrors(page);
  const appErrors = await openApp(page);
  expect(appErrors).toEqual([]);
  await setLines(page, [tl('')]);
  await typeInEditor(page, 'abc');
  // No wait: structural Enter arrives while the 450 ms typing commit timer is pending.
  await page.keyboard.press('Enter');
  const afterEnter = await docText(page);
  expect(afterEnter.startsWith('abc')).toBe(true);
  expect(afterEnter.split('\n').length).toBeGreaterThanOrEqual(2);
  await page.keyboard.press('Control+z');
  await expect.poll(() => docText(page)).toBe('abc');
  expect(await state(page)).toBeTruthy();
  expect(errors).toEqual([]);
});

test('cross-divider selection delete and Ctrl+A replace are structural + single undo', async ({
  page,
}) => {
  const errors = collectErrors(page);
  const appErrors = await openApp(page);
  expect(appErrors).toEqual([]);
  await setLines(page, [tl('hello'), dv(), tl('world')]);
  await page.evaluate(() => {
    const s = (window as unknown as { __xinlock_lite: any }).__xinlock_lite;
    s.selectByLineCol([0, 2], [2, 3]);
  });
  await page.keyboard.press('Backspace');
  await expect.poll(() => docText(page)).toBe('held');
  await page.keyboard.press('Control+z');
  await expect.poll(() => docText(page)).toBe('hello\n---\nworld');
  // Delete key variant + replacement by typing.
  await page.evaluate(() => {
    const s = (window as unknown as { __xinlock_lite: any }).__xinlock_lite;
    s.selectByLineCol([0, 2], [2, 3]);
  });
  await page.keyboard.press('Delete');
  await expect.poll(() => docText(page)).toBe('held');
  await page.keyboard.press('Control+z');
  await expect.poll(() => docText(page)).toBe('hello\n---\nworld');

  // Ctrl+A selection across the divider is replaced by a single typed character.
  await page.evaluate(() => {
    const s = (window as unknown as { __xinlock_lite: any }).__xinlock_lite;
    s.focus();
  });
  await page.keyboard.press('Control+a');
  await page.keyboard.type('X');
  await expect.poll(() => docText(page)).toBe('X');
  await page.keyboard.press('Control+z');
  await expect.poll(() => docText(page)).toBe('hello\n---\nworld');
  expect(errors).toEqual([]);
});

test('close-save guard blocks lock/shortcuts, cancel resets close flow', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await expect.poll(() => mockCall<number>(page, 'getCloseGuardReadyCalls')).toBeGreaterThanOrEqual(1);
  await mockCall(page, 'setFailSave', true);
  await typeInEditor(page, 'FE2 ');
  const saveAttemptsBefore = await mockCall<number>(page, 'getSaveAttempts');
  await page.evaluate(() => {
    (window as unknown as { __xinlock_lite: { mock: { emitCloseRequested: () => void } } }).__xinlock_lite.mock.emitCloseRequested();
  });
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  const dialog = page.locator('#save-fail-dialog');
  expect(await dialog.getAttribute('data-intent')).toBe('close');

  // Lock shortcut and document shortcuts must not fire while the blocking dialog is open.
  await page.keyboard.press('Control+Shift+Q');
  await expect(page.locator('#screen-app')).toBeVisible();
  const tabsBefore = await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getTabs().length);
  await page.keyboard.press('Control+t');
  await page.keyboard.press('Control+b');
  await page.keyboard.press('Control+a');
  expect(
    await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getTabs().length),
  ).toBe(tabsBefore);
  // Ctrl+S is left to the dialog's own behaviour (no direct saveNow while guarded).
  await page.keyboard.press('Control+s');
  await expect(dialog).toBeVisible();

  // Cancel resets closing; a second native close request starts a fresh guard and succeeds.
  await page.locator('#save-fail-cancel').click();
  await expect(dialog).toHaveCount(0);
  await mockCall(page, 'emitCloseRequested');
  await expect(dialog).toBeVisible();
  await mockCall(page, 'setFailSave', false);
  await page.locator('#save-fail-retry').click();
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  expect(await mockCall<number>(page, 'getSaveAttempts')).toBeGreaterThan(saveAttemptsBefore);
  expect(errors).toEqual([]);
});

test('drawer overlay blocks Ctrl+T / Ctrl+Z / Ctrl+B / Ctrl+S / lock shortcut', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await typeInEditor(page, 'DRAWER ');
  await page.waitForTimeout(1000); // let autosave settle
  const before = await docText(page);
  const tabsBefore = await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getTabs().length);
  const savesBefore = await mockCall<number>(page, 'getSaveAttempts');
  await page.locator('#btn-settings').click();
  await expect(page.locator('#drawer')).toHaveClass(/open/);
  await expect(page.locator('#drawer-close')).toBeFocused();
  const snaps: [string, string][] = [];
  for (const k of ['Control+t', 'Control+z', 'Control+b', 'Control+s', 'Control+Shift+Q']) {
    await page.keyboard.press(k);
    snaps.push([k, await docText(page)]);
  }
  await page.waitForTimeout(100);
  expect(snaps.map(([k, d]) => [k, d === before])).toEqual([
    ['Control+t', true],
    ['Control+z', true],
    ['Control+b', true],
    ['Control+s', true],
    ['Control+Shift+Q', true],
  ]);
  expect(
    await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getTabs().length),
  ).toBe(tabsBefore);
  expect(await mockCall<number>(page, 'getSaveAttempts')).toBe(savesBefore);
  await expect(page.locator('#screen-app')).toBeVisible();
  await expect(page.locator('#drawer')).toHaveClass(/open/);
  expect(errors).toEqual([]);
});
