import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_RECOVERY_KEY,
  collectErrors,
  gotoUnlock,
  installMockSeed,
  sampleSeed,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/d052-shots');
test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

const DESC_ZH = '确认已保存好密钥，关闭后将无法再次查看密钥。确认关闭？';
const DESC_EN =
  'Confirm you have saved the recovery key. Once closed, it cannot be viewed again. Close anyway?';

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

/** First-run setup with recovery → recovery-show ("保存你的恢复密钥"). */
async function reachRecoveryShow(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('#setup-form');
  await page.fill('#setup-pw1', 'master-1');
  await page.fill('#setup-pw2', 'master-1');
  await page.check('#setup-ack');
  await page.click('#setup-form button[type="submit"]');
  await page.waitForSelector('#recshow-key');
}

/** Forgot-password recovery with the seeded recovery key → recovery-show-new ("保存新的恢复密钥"). */
async function reachRecoveryShowNew(page: Page): Promise<void> {
  await gotoUnlock(page, sampleSeed());
  await page.click('#lock-recover');
  await page.waitForSelector('#recover-key');
  await page.fill('#recover-key', E2E_RECOVERY_KEY);
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  await page.fill('#recover-pw1', 'new-pass-1');
  await page.fill('#recover-pw2', 'new-pass-1');
  await page.click('#recover-pw-form button[type="submit"]');
  await page.waitForSelector('#recshow-key');
}

test('D-052 zh recovery-show: × opens confirm; cancel stays on key screen; confirm closes once', async ({ page }) => {
  const errors = collectErrors(page);
  await reachRecoveryShow(page);
  await expect(page.locator('#recshow-title')).toHaveText('保存你的恢复密钥');
  await page.locator('#auth-btn-close').click();
  const dialog = page.locator('#auth-close-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('role', 'dialog');
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(dialog).toHaveAttribute('aria-labelledby', 'auth-close-title');
  await expect(dialog).toHaveAttribute('aria-describedby', 'auth-close-desc');
  await expect(page.locator('#auth-close-title')).toHaveText('关闭鑫锁.lite？');
  await expect(page.locator('#auth-close-desc')).toHaveText(DESC_ZH);
  await expect(page.locator('#auth-close-cancel')).toHaveText('取消');
  await expect(page.locator('#auth-close-confirm')).toHaveText('确认关闭');
  await expect(page.locator('.cc-emblem')).toHaveText('鑫');
  await expect(page.locator('#auth-close-cancel')).toBeFocused();
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);
  await page.screenshot({ path: path.join(shotsDir, '01-close-confirm-zh-recovery-show.png') });

  // Cancel: dialog closes, recovery key stays on screen, no window_close.
  await page.locator('#auth-close-cancel').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#recshow-key')).toBeVisible();
  await expect(page.locator('#recshow-title')).toHaveText('保存你的恢复密钥');
  await expect(page.locator('#auth-btn-close')).toBeFocused();
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);

  // Esc cancels too; focus returns to the × trigger.
  await page.locator('#auth-btn-close').click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#auth-btn-close')).toBeFocused();
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);

  // Default focus is Cancel: Enter cancels without closing the window.
  await page.locator('#auth-btn-close').click();
  await expect(page.locator('#auth-close-cancel')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#recshow-key')).toBeVisible();
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);

  // × again → confirm: window_close once, dialog gone.
  await page.locator('#auth-btn-close').click();
  await expect(dialog).toBeVisible();
  await page.locator('#auth-close-confirm').click();
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('D-052 zh recovery-show-new: native close request opens confirm; cancel stays; confirm closes once', async ({ page }) => {
  const errors = collectErrors(page);
  await reachRecoveryShowNew(page);
  await expect(page.locator('#recshow-title')).toHaveText('保存新的恢复密钥');
  await page.locator('#auth-btn-close').click();
  const dialog = page.locator('#auth-close-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#auth-close-title')).toHaveText('关闭鑫锁.lite？');
  await expect(page.locator('#auth-close-desc')).toHaveText(DESC_ZH);
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);

  await page.locator('#auth-close-cancel').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#recshow-key')).toBeVisible();
  await expect(page.locator('#recshow-title')).toHaveText('保存新的恢复密钥');
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);

  await mockCall(page, 'emitCloseRequested');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#auth-close-desc')).toHaveText(DESC_ZH);
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);
  await page.locator('#auth-close-confirm').click();
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('D-052 EN copy on the recovery-show screen', async ({ page }) => {
  const errors = collectErrors(page);
  await installMockSeed(page, { exists: false, config: { lang: 'en' } });
  await reachRecoveryShow(page);
  await page.locator('#auth-btn-close').click();
  await expect(page.locator('#auth-close-dialog')).toBeVisible();
  await expect(page.locator('#auth-close-title')).toHaveText('Close xin-lock-lite?');
  await expect(page.locator('#auth-close-desc')).toHaveText(DESC_EN);
  await expect(page.locator('#auth-close-cancel')).toHaveText('Cancel');
  await expect(page.locator('#auth-close-confirm')).toHaveText('Close xin-lock-lite');
  await expect(page.locator('#auth-close-cancel')).toBeFocused();
  await page.screenshot({ path: path.join(shotsDir, '02-close-confirm-en-recovery-show.png') });
  await page.locator('#auth-close-cancel').click();
  await expect(page.locator('#auth-close-dialog')).toHaveCount(0);
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);
  expect(errors).toEqual([]);
});

test('D-052 reverse: unlock screen × closes directly without any dialog', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page);
  await page.locator('#auth-btn-close').click();
  await expect(page.locator('#auth-close-dialog')).toHaveCount(0);
  await expect(page.locator('#lock-pw')).toBeVisible();
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(1);

  // Native close request on unlock also closes directly (no dialog).
  await mockCall(page, 'emitCloseRequested');
  await expect.poll(() => mockCall<number>(page, 'getWindowCloseCalls')).toBe(2);
  await expect(page.locator('#auth-close-dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('D-052 720×560: recovery-show dialog is centered, fits and sits above auth controls', async ({ page }) => {
  const errors = collectErrors(page);
  await page.setViewportSize({ width: 720, height: 560 });
  await reachRecoveryShow(page);
  await page.locator('#auth-btn-close').click();
  await expect(page.locator('#auth-close-dialog')).toBeVisible();
  // Let the ccPop entrance animation finish so geometry reflects the settled dialog.
  await page.waitForTimeout(350);
  const geo = await page.evaluate(() => {
    const d = document.querySelector('#auth-close-dialog')!.getBoundingClientRect();
    const m = document.querySelector('#auth-close-mask')!;
    const cs = getComputedStyle(m);
    const hit = document.elementFromPoint(d.left + d.width / 2, d.top + d.height / 2);
    return {
      left: d.left,
      top: d.top,
      right: d.right,
      bottom: d.bottom,
      width: d.width,
      height: d.height,
      z: cs.zIndex,
      position: cs.position,
      vw: window.innerWidth,
      vh: window.innerHeight,
      hitInDialog: !!hit?.closest('#auth-close-dialog'),
      docX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      docY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
      desc: document.querySelector('#auth-close-desc')?.textContent ?? '',
    };
  });
  expect(geo.desc).toBe(DESC_ZH);
  expect(geo.position).toBe('fixed');
  expect(geo.z).toBe('90');
  expect(geo.left).toBeGreaterThanOrEqual(0);
  expect(geo.top).toBeGreaterThanOrEqual(0);
  expect(geo.right).toBeLessThanOrEqual(geo.vw);
  expect(geo.bottom).toBeLessThanOrEqual(geo.vh);
  expect(geo.width).toBeLessThanOrEqual(332.5);
  expect(Math.abs((geo.left + geo.right) / 2 - geo.vw / 2)).toBeLessThan(1.5);
  expect(Math.abs((geo.top + geo.bottom) / 2 - geo.vh / 2)).toBeLessThan(1.5);
  expect(geo.hitInDialog).toBe(true);
  expect(geo.docX).toBe(0);
  expect(geo.docY).toBe(0);
  await page.screenshot({ path: path.join(shotsDir, '03-close-confirm-720x560.png') });
  await page.keyboard.press('Escape');
  await expect(page.locator('#auth-close-dialog')).toHaveCount(0);
  expect(await mockCall<number>(page, 'getWindowCloseCalls')).toBe(0);
  expect(errors).toEqual([]);
});
