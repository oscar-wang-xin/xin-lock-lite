import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_RECOVERY_KEY,
  E2E_RECOVERY_KEY_B,
  collectErrors,
  expectNoHorizontalOverflow,
  gotoSeededApp,
  gotoUnlock,
  installMockSeed,
  sampleSeed,
  unlockViaUi,
  type E2ESeed,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/w4-shots');

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(100);
}

async function shot(page: Page, name: string): Promise<void> {
  await settle(page);
  await page.screenshot({ path: path.join(shotsDir, name) });
}

async function modal(page: Page) {
  await expect(page.locator('.modal')).toBeVisible();
  return page.locator('.modal');
}

async function clickModalButton(page: Page, label: string): Promise<void> {
  await page.locator('.modal .m-actions button', { hasText: label }).click();
}

async function expectCenteredNoOverflow(page: Page): Promise<void> {
  await expectNoHorizontalOverflow(page);
  const m = await page.evaluate(() => {
    const win = document.querySelector('.window')!.getBoundingClientRect();
    const inner = document.querySelector('.auth-inner')!.getBoundingClientRect();
    return {
      winCenter: win.left + win.width / 2,
      innerCenter: inner.left + inner.width / 2,
      innerLeft: inner.left,
      winLeft: win.left,
      innerWidth: inner.width,
      winWidth: win.width,
    };
  });
  expect(Math.abs(m.innerCenter - m.winCenter)).toBeLessThanOrEqual(3);
  expect(m.innerLeft).toBeGreaterThanOrEqual(m.winLeft);
  expect(m.innerWidth).toBeLessThanOrEqual(m.winWidth);
}

function backupDoc(text: string): Record<string, unknown> {
  return {
    schema: 1,
    tabs: [
      {
        id: 'tab-backup',
        name: '备份页',
        order: 0,
        lines: [{ id: 'line-backup', kind: 'text', text, createdAt: '2026-12-01T09:30:00Z' }],
      },
    ],
    activeTabId: 'tab-backup',
    updatedAt: '2026-12-01T09:30:00Z',
    customQuick: [],
  };
}

const CORRUPT_BACKUPS = [
  { timestamp: '2026-12-02T10:00:00.000Z', corrupt: true, size: 120 },
  {
    timestamp: '2026-12-01T09:30:00.000Z',
    size: 2048,
    doc: backupDoc('来自第一份可用备份'),
    password: 'backup-pw',
    recoveryKey: E2E_RECOVERY_KEY_B,
    generation: 3,
    vaultId: 'vault-backup-1',
  },
  {
    timestamp: '2026-11-30T08:00:00.000Z',
    size: 1024,
    doc: backupDoc('来自更早的备份'),
    password: 'backup-pw-old',
    generation: 2,
    vaultId: 'vault-backup-2',
  },
];

test('01 first-run: validation → recovery-show (key once, copy, ack) → app; layout 1280/600', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.waitForSelector('#setup-form');

  await expect(page.locator('.auth-brand')).toHaveText('xin-lock-lite');
  await expect(page.locator('.auth-sub')).toHaveText('鑫锁.lite · 首次使用');
  await expect(page.locator('.auth-title')).toHaveText('设置主密码');
  await expect(page.locator('.auth-desc')).toContainText('主密码是打开这本账册的唯一钥匙');
  await expect(page.locator('.auth-proto')).toHaveText('xin-lock-lite · 鑫锁.lite · v0.1.1');
  await expect(page.locator('.auth-foot')).toHaveText('无需联网 · 加密存储');
  await expect(page.locator('body')).not.toContainText('未启用真实加密');
  await expect(page.locator('#setup-skip')).toHaveText('稍后设置（不推荐）');
  await shot(page, '01-first-run.png');
  await expectCenteredNoOverflow(page);

  // Validation copy + shake/focus.
  await page.click('#setup-form button[type="submit"]');
  await expect(page.locator('#setup-error')).toHaveText('请输入主密码');
  await expect(page.locator('#setup-pw1')).toBeFocused();

  await page.fill('#setup-pw1', 'master-1');
  await page.fill('#setup-pw2', 'master-2');
  await page.click('#setup-form button[type="submit"]');
  await expect(page.locator('#setup-error')).toHaveText('两次输入的主密码不一致');
  await expect(page.locator('#setup-pw2')).toBeFocused();

  await page.fill('#setup-pw2', 'master-1');
  await page.click('#setup-form button[type="submit"]');
  await expect(page.locator('#setup-error')).toHaveText('请先勾选确认：已明白主密码与恢复密钥的保管责任');
  await expect(page.locator('#setup-ack')).toBeFocused();

  // Normal path: create with recovery → show screen.
  await page.check('#setup-ack');
  await page.click('#setup-form button[type="submit"]');
  await page.waitForSelector('#recshow-key');
  await expect(page.locator('#recshow-title')).toHaveText('保存你的恢复密钥');
  await expect(page.locator('#recshow-desc')).toContainText('它只显示这一次');
  const keyText = (await page.locator('#recshow-key').innerText()).replace(/\s+/g, '');
  expect(keyText).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
  expect(keyText.length).toBe(29); // 24 chars + 5 hyphens = six groups of four.
  await expect(page.locator('#recshow-continue')).toBeDisabled();
  await expect(page.locator('#recshow-skip')).toHaveCount(0); // no skip-to-not-save on show screen
  await expect(page.locator('.reckey-warn')).toContainText('与主密码同权');
  await shot(page, '02-recovery-show.png');

  // Copy plain text.
  await page.click('#recshow-copy');
  await expect(page.locator('.toast')).toContainText('恢复密钥已复制');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(keyText);

  // AC-F44: 600×760 centered, no horizontal overflow.
  await page.setViewportSize({ width: 600, height: 760 });
  await settle(page);
  await expectCenteredNoOverflow(page);
  await shot(page, '03-recovery-show-600.png');
  await page.setViewportSize({ width: 1280, height: 900 });

  // Ack required to enter; no local storage.
  await page.check('#recshow-ack');
  await expect(page.locator('#recshow-continue')).toBeEnabled();
  await page.click('#recshow-continue');
  await page.waitForSelector('.cm-editor');
  await expect(page.locator('.titlebar')).toBeVisible();
  const storage = await page.evaluate(() => ({
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage),
  }));
  expect(storage.local).toEqual([]);
  expect(storage.session).toEqual([]);
  expect(errors).toEqual([]);
});

test('02 first-run skip: confirm modal → create without recovery → lock → unset modal', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('/');
  await page.waitForSelector('#setup-form');
  await page.fill('#setup-pw1', 'master-x');
  await page.fill('#setup-pw2', 'master-x');
  await page.check('#setup-ack');

  await page.click('#setup-skip');
  const m1 = await modal(page);
  await expect(m1.locator('h2')).toHaveText('稍后设置恢复密钥？');
  await expect(m1).toContainText('未设置恢复密钥时，忘记主密码将无法找回账册数据。之后可以在「配置 → 恢复密钥」里生成。');
  await shot(page, '04-skip-confirm.png');
  await clickModalButton(page, '取消');
  await expect(page.locator('.modal')).toHaveCount(0);
  await expect(page.locator('#setup-form')).toBeVisible();

  await page.click('#setup-skip');
  await clickModalButton(page, '仍要跳过');
  await page.waitForSelector('.cm-editor');
  await expect(page.locator('.toast')).toContainText('已封存 · 未设置恢复密钥，可在配置里生成');

  // Lock and open recovery from the lock screen: modal instead of recovery screen.
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');
  await page.click('#lock-recover');
  const m2 = await modal(page);
  await expect(m2.locator('h2')).toHaveText('未设置恢复密钥');
  await expect(m2).toContainText('这本账册创建时没有设置恢复密钥。忘记主密码后将无法找回账册数据。');
  await shot(page, '05-unset-modal.png');
  await clickModalButton(page, '关闭');
  await expect(page.locator('#recover-form')).toHaveCount(0);
  await expect(page.locator('#lock-pw')).toBeVisible();
  await expect(page.locator('#lock-restore')).toHaveText('数据损坏？从备份恢复');
  await expect(page.locator('#lock-recover')).toHaveText('忘记主密码？用恢复密钥');
  expect(errors).toEqual([]);
});

test('03 unlock: layout 600, empty/wrong/correct password, lock clears plaintext', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page, sampleSeed());
  await expect(page.locator('.auth-sub')).toHaveText('鑫锁.lite · 本地加密');
  await expect(page.locator('#lock-pw')).toHaveAttribute('placeholder', '输入主密码开封');
  await expect(page.locator('#lock-btn')).toHaveText('开封');

  // AC-F44 on lock screen.
  await page.setViewportSize({ width: 600, height: 760 });
  await settle(page);
  await expectCenteredNoOverflow(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await shot(page, '06-unlock.png');

  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('请输入主密码');
  await page.fill('#lock-pw', 'wrong-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
  await expect(page.locator('#lock-pw')).toBeFocused();
  await shot(page, '07-unlock-error.png');

  await page.fill('#lock-pw', E2E_PASSWORD);
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  await expect(page.locator('.cm-line').first()).toContainText('京东 · 家用日常');

  // Lock via titlebar → unlock screen; plaintext DOM is gone.
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('京东 · 家用日常');
  // Unlock again works with the same password.
  await unlockViaUi(page);
  expect(errors).toEqual([]);
});

test('04 lock entries: lock button, shortcut Ctrl+Shift+Q, idle auto-lock + activity reset', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);

  // 1) titlebar lock button (covered again directly)
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');

  // 2) lock shortcut (config.shortcuts.lock default Ctrl+Shift+Q)
  await unlockViaUi(page);
  await page.keyboard.press('Control+Shift+Q');
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('.cm-editor')).toHaveCount(0);

  // 3) auto-lock idle timer: debug clock (production default remains 5 min)
  await unlockViaUi(page);
  expect(await page.evaluate(() => {
    const s = (window as any).__xinlock_lite;
    return s.auth.getAutoLockMinutes();
  })).toBe(5);
  const notYet = await page.evaluate(() => {
    const s = (window as any).__xinlock_lite;
    s.auth.advanceClock(4 * 60_000);
    // Activity resets the idle baseline.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    s.auth.advanceClock(4 * 60_000);
    return s.auth.checkAutoLock();
  });
  expect(notYet).toBe(false);
  await expect(page.locator('.titlebar')).toBeVisible();

  const fired = await page.evaluate(() => {
    const s = (window as any).__xinlock_lite;
    s.auth.advanceClock(2 * 60_000);
    return s.auth.checkAutoLock();
  });
  expect(fired).toBe(true);
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#lock-note')).toHaveText('已闲置 5 分钟，自动锁定');
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await shot(page, '08-lock-auto-note.png');
  expect(errors).toEqual([]);
});

test('05 recovery: step1 errors + normalized pass → step2 → new key show (ack) → app; old creds invalid', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page, sampleSeed());

  // Back link clears inputs and returns to unlock without changing data.
  await page.click('#lock-recover');
  await page.waitForSelector('#recover-key');
  await page.fill('#recover-key', 'garbage');
  await page.click('#recover-cancel');
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#recover-form')).toHaveCount(0);
  await unlockViaUi(page);
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');

  await page.click('#lock-recover');
  await page.waitForSelector('#recover-form');
  await expect(page.locator('.auth-title')).toHaveText('用恢复密钥解锁');
  await expect(page.locator('.auth-desc')).toContainText('恢复密钥与主密码同权');
  await shot(page, '09-recovery-step1.png');

  await page.click('#recover-form button[type="submit"]');
  await expect(page.locator('#recover-error')).toHaveText('请输入恢复密钥');
  await page.fill('#recover-key', 'bad-key');
  await page.click('#recover-form button[type="submit"]');
  await expect(page.locator('#recover-error')).toHaveText('恢复密钥无效，请检查抄写');
  await shot(page, '10-recovery-step1-error.png');
  await page.fill('#recover-key', E2E_RECOVERY_KEY_B);
  await page.click('#recover-form button[type="submit"]');
  await expect(page.locator('#recover-error')).toHaveText('恢复密钥不正确');

  // Normalized form: full-width O / digits / lowercase / spaces and hyphens.
  await page.fill('#recover-key', 'Ｏ１２３ ４５６７ ８９ａｂ-ｃｄｅｆ-ｇｈｊｋ-ｍｎｍｔ');
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  await expect(page.locator('.auth-title')).toHaveText('设置新的主密码');
  await expect(page.locator('.auth-desc')).toContainText('旧的恢复密钥将作废');
  await expect(page.locator('#recover-pw1')).toBeFocused();
  await shot(page, '11-recovery-step2.png');

  await page.click('#recover-pw-form button[type="submit"]');
  await expect(page.locator('#recover-pw-error')).toHaveText('请输入新主密码');
  await page.fill('#recover-pw1', 'new-pass-1');
  await page.fill('#recover-pw2', 'new-pass-2');
  await page.click('#recover-pw-form button[type="submit"]');
  await expect(page.locator('#recover-pw-error')).toHaveText('两次输入的主密码不一致');
  await shot(page, '11b-recovery-step2-error.png');
  await page.fill('#recover-pw2', 'new-pass-1');
  await page.click('#recover-pw-form button[type="submit"]');
  await page.waitForSelector('#recshow-key');

  await expect(page.locator('#recshow-title')).toHaveText('保存新的恢复密钥');
  await expect(page.locator('#recshow-desc')).toContainText('旧的恢复密钥和旧主密码均已失效');
  const newKey = (await page.locator('#recshow-key').innerText()).replace(/\s+/g, '');
  expect(newKey).toMatch(/^([0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
  expect(newKey).not.toBe(E2E_RECOVERY_KEY);
  await expect(page.locator('#recshow-continue')).toBeDisabled();
  await expect(page.locator('#recshow-skip')).toBeVisible();
  await shot(page, '12-recovery-newkey.png');

  // Skip modal can be cancelled; ack + continue enters app.
  await page.click('#recshow-skip');
  const m = await modal(page);
  await expect(m.locator('h2')).toHaveText('稍后保存新的恢复密钥？');
  await expect(m).toContainText('新的恢复密钥已经生效，但只显示这一次');
  await clickModalButton(page, '取消');
  await page.check('#recshow-ack');
  await page.click('#recshow-continue');
  await page.waitForSelector('.cm-editor');
  await expect(page.locator('.toast')).toContainText('已用恢复密钥解锁');
  await expect(page.locator('.cm-line').first()).toContainText('京东 · 家用日常');

  // Old password fails, new password succeeds.
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');
  await page.fill('#lock-pw', E2E_PASSWORD);
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
  await page.fill('#lock-pw', 'new-pass-1');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');

  // Old recovery key is rejected; new key passes step1.
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');
  await page.click('#lock-recover');
  await page.fill('#recover-key', E2E_RECOVERY_KEY);
  await page.click('#recover-form button[type="submit"]');
  await expect(page.locator('#recover-error')).toHaveText('恢复密钥不正确');
  await page.fill('#recover-key', newKey);
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  expect(errors).toEqual([]);
});

test('06 recovery: new-key show skip confirm (仍要进入) enters app', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page, sampleSeed());
  await page.click('#lock-recover');
  await page.fill('#recover-key', E2E_RECOVERY_KEY);
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  await page.fill('#recover-pw1', 'skip-pass');
  await page.fill('#recover-pw2', 'skip-pass');
  await page.click('#recover-pw-form button[type="submit"]');
  await page.waitForSelector('#recshow-key');

  await page.click('#recshow-skip');
  const m = await modal(page);
  await expect(m.locator('h2')).toHaveText('稍后保存新的恢复密钥？');
  await clickModalButton(page, '仍要进入');
  await page.waitForSelector('.cm-editor');
  await expect(page.locator('#recshow-key')).toHaveCount(0);

  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');
  await page.fill('#lock-pw', 'skip-pass');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  expect(errors).toEqual([]);
});

test('07 corrupt main: backups local time, corrupt marked, default latest usable, confirm copy, wrong/right restore → unlock', async ({ page }) => {
  const errors = collectErrors(page);
  const seed: E2ESeed = {
    exists: true,
    corrupt: true,
    password: 'current-pw',
    doc: backupDoc('当前损坏文档'),
    backups: CORRUPT_BACKUPS,
  };
  await installMockSeed(page, seed);
  await page.goto('/');
  await page.waitForSelector('#corrupt-restore');

  await expect(page.locator('.corrupt-title')).toHaveText('无法打开这本账册');
  await expect(page.locator('.corrupt-desc')).toContainText('vault.xinlock 可能已损坏');
  await expect(page.locator('.corrupt-desc')).toContainText('替换前会把当前文件留底');
  await expect(page.locator('.auth-proto')).toHaveText('xin-lock-lite · 鑫锁.lite · v0.1.1');
  await expect(page.locator('.auth-foot')).toHaveCount(0);
  await shot(page, '13-corrupt.png');

  const rows = page.locator('.bk-window-list .bk-row');
  await expect(rows).toHaveCount(3);
  // Filenames never displayed; local time is shown instead of raw UTC ISO.
  const listText = await page.locator('.bk-window-list').innerText();
  expect(listText).not.toMatch(/vault-\d{8}-\d{6}/);
  expect(listText).not.toContain('.xinlock');
  expect(listText).not.toContain('T10:00:00');
  expect(listText).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  await expect(rows.nth(0)).toContainText('不可用');
  await expect(rows.nth(0).locator('input[type="radio"]')).toBeDisabled();
  await expect(rows.nth(1)).toContainText('最新可用');
  await expect(rows.nth(1).locator('input[type="radio"]')).toBeChecked();
  await expect(page.locator('#corrupt-restore')).toBeEnabled();

  // Corrupt row cannot be selected; selecting the older usable backup works; back to default.
  await rows.nth(0).click({ force: true });
  await expect(rows.nth(0).locator('input[type="radio"]')).not.toBeChecked();
  await rows.nth(2).click();
  await expect(rows.nth(2).locator('input[type="radio"]')).toBeChecked();
  await rows.nth(1).click();
  await expect(rows.nth(1).locator('input[type="radio"]')).toBeChecked();

  await page.click('#corrupt-restore');
  const dialog = page.locator('.modal');
  await expect(dialog.locator('h2')).toHaveText('确认从备份恢复？');
  await expect(dialog).toContainText('将替换当前文件，旧文件会先留底。');
  await expect(dialog).toContainText('凭据');
  await expect(dialog.locator('#restore-cred')).toHaveAttribute('placeholder', '输入备份的主密码');
  await shot(page, '14-restore-dialog.png');

  // Empty / wrong credentials keep dialog open, no silent fallback.
  await dialog.locator('.m-actions button', { hasText: '确认恢复' }).click();
  await expect(dialog).toContainText('请输入主密码');
  await page.fill('#restore-cred', 'wrong-backup-pw');
  await dialog.locator('.m-actions button', { hasText: '确认恢复' }).click();
  await expect(dialog).toContainText('主密码不正确，请重试');
  await shot(page, '15-restore-error.png');
  await expect(page.locator('.corrupt-title')).toBeVisible();

  await page.fill('#restore-cred', 'backup-pw');
  await dialog.locator('.m-actions button', { hasText: '确认恢复' }).click();
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('.toast')).toContainText('已从备份恢复，请重新解锁');

  // Backup's own password opens the restored vault; current password fails.
  await page.fill('#lock-pw', 'current-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
  await page.fill('#lock-pw', 'backup-pw');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  await expect(page.locator('.cm-line').first()).toContainText('来自第一份可用备份');
  expect(errors).toEqual([]);
});

test('08 restore with recovery credential + tmpResidual copy + lock-screen link/back', async ({ page }) => {
  const errors = collectErrors(page);

  // (a) restore using the backup's own recovery key.
  await installMockSeed(page, {
    exists: true,
    corrupt: true,
    password: 'current-pw',
    backups: CORRUPT_BACKUPS,
  });
  await page.goto('/');
  await page.waitForSelector('#corrupt-restore');
  await page.click('#corrupt-restore');
  const dialog = page.locator('.modal');
  await dialog.locator('.seg button', { hasText: '使用恢复密钥' }).click();
  await expect(dialog.locator('#restore-cred')).toHaveAttribute('placeholder', '输入备份的恢复密钥');
  await page.fill('#restore-cred', 'garbage');
  await dialog.locator('.m-actions button', { hasText: '确认恢复' }).click();
  await expect(dialog).toContainText('恢复密钥无效，请检查抄写');
  await page.fill('#restore-cred', E2E_RECOVERY_KEY_B);
  await dialog.locator('.m-actions button', { hasText: '确认恢复' }).click();
  await page.waitForSelector('#lock-pw');
  await unlockViaUi(page, 'backup-pw');
  await expect(page.locator('.cm-line').first()).toContainText('来自第一份可用备份');
  expect(errors).toEqual([]);
});

test('09 tmpResidual copy differs; lock-screen restore link opens restore and can go back', async ({ page }) => {
  const errors = collectErrors(page);

  // (a) tmpResidual boot screen has its own description and no usable backup state.
  await installMockSeed(page, {
    exists: true,
    tmpResidual: true,
    corrupt: false,
    password: E2E_PASSWORD,
    doc: backupDoc('main-maybe-incomplete'),
  });
  await page.goto('/');
  await page.waitForSelector('.corrupt-title');
  await expect(page.locator('.corrupt-title')).toHaveText('无法打开这本账册');
  await expect(page.locator('.corrupt-desc')).toContainText('vault.xinlock.tmp');
  await expect(page.locator('.corrupt-desc')).toContainText('上次写入残留');
  await expect(page.locator('.corrupt-desc')).not.toContainText('主文件可能已损坏，且检测到');
  await expect(page.locator('.bk-empty')).toContainText('未找到可用备份');
  await expect(page.locator('#corrupt-restore')).toBeDisabled();
  await shot(page, '16-tmp-residual.png');
  expect(errors).toEqual([]);
});

test('10 lock-screen restore link opens backup restore with formal description and back button', async ({ page }) => {
  const errors = collectErrors(page);
  await installMockSeed(page, {
    exists: true,
    password: E2E_PASSWORD,
    doc: backupDoc('normal-main'),
    backups: CORRUPT_BACKUPS,
  });
  await page.goto('/');
  await page.waitForSelector('#lock-pw');
  await page.click('#lock-restore');
  await page.waitForSelector('.corrupt-title');
  await expect(page.locator('.corrupt-title')).toHaveText('无法打开这本账册');
  await expect(page.locator('.corrupt-desc')).toHaveText(
    '从滚动备份中选择一份恢复到当前账册；恢复前会把当前文件留底。',
  );
  await expect(page.locator('#corrupt-back')).toHaveText('返回');
  await expect(page.locator('.bk-window-list .bk-row')).toHaveCount(3);
  await expect(page.locator('.bk-window-list .bk-row').nth(1).locator('input')).toBeChecked();
  await shot(page, '17-lock-restore-link.png');
  await page.click('#corrupt-back');
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('.corrupt-title')).toHaveCount(0);
  await unlockViaUi(page);
  expect(errors).toEqual([]);
});

test('11 English: first-run copy via language switch; unlock + recovery step1/2 copy in English', async ({ page }) => {
  const errors = collectErrors(page);

  // (a) first-run EN via lang switch.
  await page.goto('/');
  await page.waitForSelector('#setup-form');
  await expect(page.locator('#lang-switch')).toHaveText('EN');
  await page.click('#lang-switch');
  await expect(page.locator('#lang-switch')).toHaveText('中文');
  await expect(page.locator('#lang-switch')).toHaveAttribute('aria-label', 'Switch to Chinese');
  await expect(page.locator('.auth-title')).toHaveText('Set master password');
  await expect(page.locator('.auth-sub')).toHaveText('First run');
  await expect(page.locator('.auth-desc')).toContainText('The master password is the only key to this notebook');
  await expect(page.locator('#setup-pw1')).toHaveAttribute('placeholder', 'Enter master password');
  await expect(page.locator('#setup-pw2')).toHaveAttribute('placeholder', 'Confirm master password');
  await expect(page.locator('#setup-form button[type="submit"]')).toHaveText('Seal & start');
  await expect(page.locator('#setup-skip')).toHaveText('Set up later (not recommended)');
  await expect(page.locator('.auth-foot')).toHaveText('Works offline · encrypted storage');
  await expect(page.locator('.auth-proto')).toHaveText('xin-lock-lite · v0.1.1');
  await shot(page, '18-en-first-run.png');

  // Validation error copy is English as well.
  await page.fill('#setup-pw1', 'pw-en');
  await page.fill('#setup-pw2', 'pw-en');
  await page.click('#setup-form button[type="submit"]');
  await expect(page.locator('#setup-error')).toHaveText(
    'Please tick the box: you understand how the master password and recovery key must be kept',
  );
  expect(errors).toEqual([]);
});

test('12 English unlock + recovery step1/2', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page, sampleSeed({ config: { lang: 'en' } }));
  await expect(page.locator('.auth-sub')).toHaveText('Local encryption');
  await expect(page.locator('#lock-pw')).toHaveAttribute('placeholder', 'Enter master password to unlock');
  await expect(page.locator('#lock-btn')).toHaveText('Unlock');
  await expect(page.locator('#lock-restore')).toHaveText('Data corrupted? Restore backup');
  await expect(page.locator('#lock-recover')).toHaveText('Forgot master password? Use recovery key');
  await page.fill('#lock-pw', 'bad');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('Incorrect master password — try again');
  await expect(page.locator('.auth-proto')).toHaveText('xin-lock-lite · v0.1.1');

  await page.click('#lock-recover');
  await page.waitForSelector('#recover-form');
  await expect(page.locator('.auth-title')).toHaveText('Unlock with recovery key');
  await expect(page.locator('.auth-desc')).toContainText('The recovery key is as powerful as the master password');
  await expect(page.locator('#recover-key')).toHaveAttribute('placeholder', 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX');
  await expect(page.locator('#recover-form button[type="submit"]')).toHaveText('Verify recovery key');
  await expect(page.locator('#recover-cancel')).toHaveText('Back to master password');
  await page.click('#recover-form button[type="submit"]');
  await expect(page.locator('#recover-error')).toHaveText('Enter the recovery key');
  await page.fill('#recover-key', 'not-a-key');
  await page.click('#recover-form button[type="submit"]');
  await expect(page.locator('#recover-error')).toHaveText('Invalid recovery key — check that you copied it correctly');
  await page.fill('#recover-key', E2E_RECOVERY_KEY);
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  await expect(page.locator('.auth-title')).toHaveText('Set a new master password');
  await expect(page.locator('.auth-desc')).toContainText('Recovery key verified');
  await expect(page.locator('#recover-pw1')).toHaveAttribute('placeholder', 'Enter a new master password');
  await expect(page.locator('#recover-pw2')).toHaveAttribute('placeholder', 'Confirm new master password');
  await expect(page.locator('#recover-pw-form button[type="submit"]')).toHaveText('Reset & continue');
  await page.click('#recover-pw-form button[type="submit"]');
  await expect(page.locator('#recover-pw-error')).toHaveText('Enter a new master password');
  await page.fill('#recover-pw1', 'english-new');
  await page.fill('#recover-pw2', 'english-other');
  await page.click('#recover-pw-form button[type="submit"]');
  await expect(page.locator('#recover-pw-error')).toHaveText('The two passwords do not match');
  await shot(page, '19-en-recovery-step2.png');
  expect(errors).toEqual([]);
});

test('13 titlebar window controls and drag/double-click call bridge without errors', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  const maxBtn = page.locator('[data-win="max"]');
  await expect(maxBtn).toHaveAttribute('title', '最大化');
  await page.click('[data-win="min"]');
  await page.click('[data-win="max"]');
  await expect(maxBtn).toHaveAttribute('title', '还原');
  await page.click('[data-win="max"]');
  await expect(maxBtn).toHaveAttribute('title', '最大化');
  await page.click('[data-win="close"]');
  // clicking a button inside the titlebar must not toggle maximize
  await page.click('.tb-lock');
  await page.waitForSelector('#lock-pw');
  // double-click titlebar (non-button area) toggles maximize; no error while on auth screen? still same TitleBar gone.
  await unlockViaUi(page);
  const dragCalls = () =>
    page.evaluate(() => (window as any).__xinlock_lite.mock.getWindowStartDraggingCalls() as number);
  const dragBeforeDbl = await dragCalls();
  await page.locator('.titlebar .brand').dblclick();
  await expect(maxBtn).toHaveAttribute('title', '还原');
 // while maximized, mousedown must not call native start_dragging (on Windows it
  // restores the window and the trailing dblclick would maximize it again).
  const dragAfterMax = await dragCalls();
  expect(dragAfterMax).toBeGreaterThanOrEqual(dragBeforeDbl + 1);
  const tbox = await page.locator('.titlebar').boundingBox();
  await page.mouse.move(tbox!.x + tbox!.width / 2, tbox!.y + tbox!.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  expect(await dragCalls()).toBe(dragAfterMax);
  await page.locator('.titlebar .brand').dblclick();
  await expect(maxBtn).toHaveAttribute('title', '最大化');
  expect(await dragCalls()).toBe(dragAfterMax);
  // primary-button drag region mousedown (restored state starts a native drag)
  const box = await page.locator('.titlebar').boundingBox();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.up();
  expect(await dragCalls()).toBe(dragAfterMax + 1);
  expect(errors).toEqual([]);
});
