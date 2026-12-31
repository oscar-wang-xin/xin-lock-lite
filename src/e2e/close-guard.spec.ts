import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { collectErrors, gotoSeededApp, gotoUnlock } from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/w7b-shots');
test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});
async function mockCall<T>(page: Page, fn: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ({ f, a }) => {
      const mock = (window as unknown as { __xinlock_lite: { mock: Record<string, (...xs: unknown[]) => T> } })
        .__xinlock_lite.mock;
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
  await page.keyboard.type(text);
}
async function docIncludes(page: Page, text: string): Promise<boolean> {
  return page.evaluate((needle) => {
    const doc = (window as unknown as {
      __xinlock_lite: { getDoc: () => { tabs: { lines: { text?: string }[] }[] } };
    }).__xinlock_lite.getDoc();
    return JSON.stringify(doc).includes(needle);
  }, text);
}

test('W7b close-request 01: app screen clean → native close request closes once, no save', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await expect.poll(() => mockCall<number>(page, 'getCloseGuardReadyCalls')).toBeGreaterThanOrEqual(1);
  expect(await mockCall<number>(page, 'getCloseRequestedListenerCount')).toBe(1);
  await mockCall(page, 'emitCloseRequested');
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  expect(await mockCall<number>(page, 'getSaveAttempts')).toBe(0);
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('W7b close-request 02: dirty + save fails → guard opens, retry succeeds then closes; burst does not stack', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await expect.poll(() => mockCall<number>(page, 'getCloseGuardReadyCalls')).toBeGreaterThanOrEqual(1);
  await mockCall(page, 'setFailSave', true);
  await typeInEditor(page, 'CLOSE-GUARD ');
  // Two native close requests in the same tick (Alt+F4 burst): only one flow starts.
  await page.evaluate(() => {
    const mock = (window as unknown as { __xinlock_lite: { mock: { emitCloseRequested: () => void } } })
      .__xinlock_lite.mock;
    mock.emitCloseRequested();
    mock.emitCloseRequested();
  });
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  await expect(page.locator('#save-fail-dialog')).toHaveAttribute('data-phase', 'prompt');
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);
  expect(await mockCall<number>(page, 'getSaveAttempts')).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(shotsDir, '01-native-close-save-failed.png') });
  await mockCall(page, 'setFailSave', false);
  await page.locator('#save-fail-retry').click();
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  await expect.poll(() => docIncludes(page, 'CLOSE-GUARD')).toBe(true);
  expect(errors).toEqual([]);
});

test('W7b close-request 03: non-app screen (unlock) closes directly without save guard', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page);
  await expect.poll(() => mockCall<number>(page, 'getCloseGuardReadyCalls')).toBeGreaterThanOrEqual(1);
  await mockCall(page, 'emitCloseRequested');
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  expect(await mockCall<number>(page, 'getSaveAttempts')).toBe(0);
  expect(errors).toEqual([]);
});

test('W7b close-request 04: title-bar × still goes through requestProtectedClose (single close call)', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await expect.poll(() => mockCall<number>(page, 'getCloseGuardReadyCalls')).toBeGreaterThanOrEqual(1);
  await page.locator('[data-win="close"]').click();
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  expect(await mockCall<number>(page, 'getSaveAttempts')).toBe(0);
  await page.waitForTimeout(100);
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  expect(errors).toEqual([]);
});
