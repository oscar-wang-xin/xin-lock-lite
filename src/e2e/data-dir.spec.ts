import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  collectErrors,
  expectNoHorizontalOverflow,
  gotoUnlock,
  sampleSeed,
  unlockViaUi,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/d063-shots');

test.use({ viewport: { width: 1280, height: 900 } });

test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

type X = { __xinlock_lite: any };

async function mockState(page: Page): Promise<any> {
  return page.evaluate(() => (window as unknown as X).__xinlock_lite.mock.state());
}

async function openDrawer(page: Page) {
  await page.locator('#btn-settings').click();
  const drawer = page.locator('#drawer');
  await expect(drawer).toHaveClass(/open/);
  await expect(page.locator('#drawer-close')).toBeFocused();
  return drawer;
}

async function shot(page: Page, name: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(280);
  await page.screenshot({ path: path.join(shotsDir, name) });
}

async function bootDrawer(page: Page, seed: Record<string, unknown>) {
  await gotoUnlock(page, sampleSeed(seed));
  await unlockViaUi(page);
  return openDrawer(page);
}

test.describe('D-063 data folder settings', () => {
  test('default state: default mode, change/open visible, restore hidden', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, {});
    await expect(drawer.locator('.data-dir')).toHaveText('mock://xin-lock-lite');
    await expect(drawer).toContainText('默认目录');
    await expect(drawer.locator('#btn-change-data')).toBeVisible();
    await expect(drawer.locator('#btn-open-data')).toBeVisible();
    await expect(drawer.locator('#btn-reset-data')).toHaveCount(0);
    await expect(drawer).not.toContainText('便携模式');
    await expect(drawer).toContainText('滚动备份 · 保留最近 2 份');
    await expect(drawer).toContainText('整库加密 · 复制目录即备份');
    await expectNoHorizontalOverflow(page);
    await shot(page, '01-default.png');
    expect(errors).toEqual([]);
  });

  test('change folder full flow: modal copy, focus, cancel, confirm, toast, state', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, { pickFolderResult: 'D:\\xin-lock-lite-New\\' });
    await drawer.locator('#btn-change-data').click();
    const dialog = page.locator('#change-data-dir-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('role', 'dialog');
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(dialog.locator('h2')).toHaveText('更改数据目录');
    const text = await dialog.innerText();
    expect(text).toContain('· 所选目录没有账册 → 把当前账册、设置与备份复制过去并切换');
    expect(text).toContain('· 所选目录已有账册 → 直接使用该目录的账册，不复制当前数据');
    expect(text).toContain('原目录都会保留不动；切换后重启应用生效。');
    expect(text).not.toContain('正式版先打开系统文件夹选择框');
    await expect(dialog.locator('.mdir span')).toHaveText('选中目录');
    await expect(dialog.locator('.mdir code')).toHaveText('D:\\xin-lock-lite-New\\');
    await expect(dialog.locator('#change-data-dir-confirm')).toHaveText('确认更改');
    await expect(dialog.locator('#change-data-dir-cancel')).toHaveText('取消');
    await expect(dialog.locator('#change-data-dir-confirm')).toBeFocused();
    await shot(page, '02-change-modal.png');

    // cancel → no bridge call, modal closed
    await dialog.locator('#change-data-dir-cancel').click();
    await expect(dialog).toHaveCount(0);
    expect((await mockState(page)).changeDataDirCalls).toEqual([]);

    // reopen and confirm
    await drawer.locator('#btn-change-data').click();
    await expect(dialog).toBeVisible();
    await dialog.locator('#change-data-dir-confirm').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('已切换数据目录（重启后生效）');
    const st = await mockState(page);
    expect(st.changeDataDirCalls).toEqual(['D:\\xin-lock-lite-New\\']);
    expect(st.dataDir).toBe('D:\\xin-lock-lite-New\\');
    expect(st.isCustom).toBe(true);
    await expect(drawer.locator('.data-dir')).toHaveText('D:\\xin-lock-lite-New\\');
    await expect(drawer).toContainText('自定义目录');
    await expect(drawer.locator('#btn-reset-data')).toBeVisible();
    await shot(page, '03-custom-mode.png');
    expect(errors).toEqual([]);
  });

  test('picking the current folder shows toast and no modal', async ({ page }) => {
    const errors = collectErrors(page);
    await bootDrawer(page, { dataDir: 'D:\\CURRENT', pickFolderResult: 'D:\\CURRENT\\' });
    await page.locator('#btn-change-data').click();
    await expect(page.locator('.toast')).toContainText('已是当前数据目录');
    await expect(page.locator('#change-data-dir-dialog')).toHaveCount(0);
    expect((await mockState(page)).changeDataDirCalls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('cancelled system picker (null) does nothing', async ({ page }) => {
    const errors = collectErrors(page);
    await bootDrawer(page, { pickFolderResult: null });
    await page.locator('#btn-change-data').click();
    await expect.poll(async () => (await mockState(page)).pickFolderCalls).toBe(1);
    await expect(page.locator('#change-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('.toast')).not.toHaveClass(/show/);
    expect(errors).toEqual([]);
  });

  test('change failure shows toast and keeps current folder', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, {
      pickFolderResult: 'D:\\xin-lock-lite-New',
      failChangeDataDir: true,
    });
    await drawer.locator('#btn-change-data').click();
    await page.locator('#change-data-dir-confirm').click();
    await expect(page.locator('.toast')).toContainText('更改数据目录失败');
    await expect(page.locator('#change-data-dir-dialog')).toHaveCount(0);
    await expect(drawer.locator('.data-dir')).toHaveText('mock://xin-lock-lite');
    await expect(drawer).toContainText('默认目录');
    expect((await mockState(page)).dataDir).toBe('mock://xin-lock-lite');
    expect(errors).toEqual([]);
  });

  test('restore default folder: modal, cancel, confirm, toast, state', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, {
      dataDir: 'D:\\xin-lock-lite-DATA',
      isCustom: true,
      defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
    });
    await expect(drawer.locator('#btn-reset-data')).toBeVisible();
    await drawer.locator('#btn-reset-data').click();
    const dialog = page.locator('#reset-data-dir-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h2')).toHaveText('恢复默认数据目录');
    await expect(dialog.locator('.modal-body')).toContainText(
      '将把数据目录恢复为默认的「D:\\xin-lock-lite-DEFAULT」。若默认目录没有账册，会把当前账册、设置与备份复制过去；原目录保留不动。切换后重启应用生效。',
    );
    await expect(dialog.locator('#reset-data-dir-confirm')).toHaveText('恢复默认目录');
    await expect(dialog.locator('#reset-data-dir-cancel')).toHaveText('取消');
    await expect(dialog.locator('#reset-data-dir-confirm')).toBeFocused();
    await shot(page, '04-reset-modal.png');

    await dialog.locator('#reset-data-dir-cancel').click();
    await expect(dialog).toHaveCount(0);
    expect((await mockState(page)).resetDataDirCalls).toBe(0);
    await expect(drawer.locator('.data-dir')).toHaveText('D:\\xin-lock-lite-DATA');

    await drawer.locator('#btn-reset-data').click();
    await expect(dialog).toBeVisible();
    await dialog.locator('#reset-data-dir-confirm').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('已恢复默认数据目录（重启后生效）');
    const st = await mockState(page);
    expect(st.resetDataDirCalls).toBe(1);
    expect(st.dataDir).toBe('D:\\xin-lock-lite-DEFAULT');
    expect(st.isCustom).toBe(false);
    await expect(drawer.locator('.data-dir')).toHaveText('D:\\xin-lock-lite-DEFAULT');
    await expect(drawer).toContainText('默认目录');
    await expect(drawer.locator('#btn-reset-data')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('custom folder unavailable alert with fallback default', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, {
      dataDir: 'D:\\FALLBACK',
      defaultDataDir: 'D:\\FALLBACK',
      customUnavailable: true,
      customPath: 'Z:\\GONE',
    });
    const alert = drawer.locator('[role="alert"]');
    await expect(alert).toHaveText('自定义目录不可用，已回退默认目录');
    await expect(alert).toHaveAttribute('title', 'Z:\\GONE');
    await expect(drawer.locator('.data-dir')).toHaveText('D:\\FALLBACK');
    await expect(drawer).toContainText('默认目录');
    await expect(drawer.locator('#btn-reset-data')).toHaveCount(0);
    await shot(page, '05-custom-unavailable.png');
    expect(errors).toEqual([]);
  });

  test('English copy for change and restore modals', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, {
      dataDir: 'D:\\xin-lock-lite-DATA',
      isCustom: true,
      defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
      pickFolderResult: 'D:\\xin-lock-lite-New',
    });
    await drawer.locator('[data-key="lang"] button[data-val="en"]').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(drawer).toContainText('Custom folder');
    await expect(drawer).toContainText('Change folder…');
    await expect(drawer).toContainText('Restore default folder');
    await expect(drawer).toContainText('Open folder');

    await drawer.locator('#btn-change-data').click();
    const dialog = page.locator('#change-data-dir-dialog');
    await expect(dialog.locator('h2')).toHaveText('Change data folder');
    await expect(dialog).toContainText('Selected folder');
    await expect(dialog.locator('#change-data-dir-confirm')).toHaveText('Confirm change');
    await expect(dialog.locator('#change-data-dir-cancel')).toHaveText('Cancel');
    await dialog.locator('#change-data-dir-confirm').click();
    await expect(page.locator('.toast')).toContainText('Data folder changed (takes effect after restart)');

    await drawer.locator('#btn-reset-data').click();
    const resetDialog = page.locator('#reset-data-dir-dialog');
    await expect(resetDialog.locator('h2')).toHaveText('Restore default data folder');
    await expect(resetDialog.locator('.modal-body')).toContainText(
      'Restore the data folder to the default “D:\\xin-lock-lite-DEFAULT”. If the default folder has no vault, the current vault, settings and backups are copied there; the original folder is kept untouched. The app restarts to apply.',
    );
    await expect(resetDialog.locator('#reset-data-dir-confirm')).toHaveText('Restore default folder');
    await shot(page, '06-en-reset-modal.png');
    expect(errors).toEqual([]);
  });

  test('Esc and mask only close the data-dir modal, not the drawer; 380px drawer fits', async ({ page }) => {
    const errors = collectErrors(page);
    const drawer = await bootDrawer(page, {
      dataDir: 'D:\\xin-lock-lite-DATA',
      isCustom: true,
      defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
      pickFolderResult: 'D:\\xin-lock-lite-New',
    });
    await drawer.locator('#btn-change-data').click();
    await expect(page.locator('#change-data-dir-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#change-data-dir-dialog')).toHaveCount(0);
    await expect(drawer).toHaveClass(/open/);

    await drawer.locator('#btn-change-data').click();
    await expect(page.locator('#change-data-dir-dialog')).toBeVisible();
    await page.locator('.modal-mask').first().dispatchEvent('mousedown');
    await expect(page.locator('#change-data-dir-dialog')).toHaveCount(0);
    await expect(drawer).toHaveClass(/open/);

    await drawer.locator('#btn-reset-data').click();
    await expect(page.locator('#reset-data-dir-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#reset-data-dir-dialog')).toHaveCount(0);
    await expect(drawer).toHaveClass(/open/);
    expect((await mockState(page)).changeDataDirCalls).toEqual([]);
    expect((await mockState(page)).resetDataDirCalls).toBe(0);

    // 380px drawer: mode row with 3 buttons fits on one line without overflow.
    await page.setViewportSize({ width: 380, height: 800 });
    await drawer.locator('#btn-reset-data').scrollIntoViewIfNeeded();
    await expectNoHorizontalOverflow(page);
    const row = drawer.locator('.drow-dir');
    const box = await row.boundingBox();
    const labelBox = await row.locator('span').first().boundingBox();
    const changeBox = await drawer.locator('#btn-change-data').boundingBox();
    const resumeBox = await drawer.locator('#btn-reset-data').boundingBox();
    const openBox = await drawer.locator('#btn-open-data').boundingBox();
    expect(box && labelBox && changeBox && resumeBox && openBox).toBeTruthy();
    // Single line: label and all three buttons share the same row band.
    expect(box!.height).toBeLessThanOrEqual(40);
    for (const b of [labelBox!, changeBox!, resumeBox!, openBox!]) {
      expect(b.y).toBeGreaterThanOrEqual(box!.y - 1);
      expect(b.y + b.height).toBeLessThanOrEqual(box!.y + box!.height + 1);
    }
    expect(Math.abs(resumeBox!.y - openBox!.y)).toBeLessThanOrEqual(1);
    expect(resumeBox!.x + resumeBox!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
    expect(openBox!.x + openBox!.width).toBeLessThanOrEqual(box!.x + box!.width + 1);
    await shot(page, '07-drawer-380.png');
    expect(errors).toEqual([]);
  });
});
