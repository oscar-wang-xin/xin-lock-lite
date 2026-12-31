import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_RECOVERY_KEY,
  collectErrors,
  expectNoHorizontalOverflow,
  gotoSeededApp,
  gotoUnlock,
  sampleSeed,
  unlockViaUi,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/w5-shots');

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });
test.use({ viewport: { width: 1280, height: 900 } });

test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(280);
}

async function shot(page: Page, name: string): Promise<void> {
  await settle(page);
  await page.screenshot({ path: path.join(shotsDir, name) });
}

async function openDrawer(page: Page) {
  await page.locator('#btn-settings').click();
  const drawer = page.locator('#drawer');
  await expect(drawer).toHaveClass(/open/);
  await expect(drawer).toHaveAttribute('aria-hidden', 'false');
  await expect(page.locator('#drawer-close')).toBeFocused();
  return drawer;
}

async function closeDrawer(page: Page): Promise<void> {
  await page.locator('#drawer-close').click();
  await expect(page.locator('#drawer')).not.toHaveClass(/open/);
  await expect(page.locator('#drawer')).toHaveAttribute('aria-hidden', 'true');
}

async function config(page: Page): Promise<any> {
  return page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getConfig());
}

async function lockViaTitlebar(page: Page): Promise<void> {
  await page.locator('.tb-lock').click();
  await expect(page.locator('#lock-pw')).toBeVisible();
}

function expectedLocalTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

test.describe('W5 settings drawer — shell, language, appearance', () => {
  test('opens from titlebar / Ctrl+, closes via × / Esc / mask and restores focus', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);

    const drawer = await openDrawer(page);
    await expect(drawer.locator('.drawer-title')).toHaveText('配置与主题');
    await expect(drawer.locator('.sec')).toHaveCount(14);
    await expect(drawer.locator('#theme-list')).toHaveCount(0);
    await expect(drawer.locator('[data-key="tone"] button')).toHaveCount(2);
    await expect(drawer.locator('.data-dir')).toHaveText('mock://xin-lock-lite');
    await expect(drawer).toContainText('默认目录');
    await expect(drawer.locator('#btn-change-data')).toBeVisible();
    await expect(drawer.locator('#btn-reset-data')).toHaveCount(0);
    await expect(drawer).toContainText('暂无备份');
    await shot(page, '01-drawer-zh-light.png');

    // × closes and restores focus to the titlebar trigger.
    await closeDrawer(page);
    await expect(page.locator('#btn-settings')).toBeFocused();

    // Configurable settings shortcut opens/closes; Esc closes.
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+,');
    await expect(page.locator('#drawer')).toHaveClass(/open/);
    await expect(page.locator('#drawer-close')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#drawer')).not.toHaveClass(/open/);

    // Mask click closes.
    const d2 = await openDrawer(page);
    await page.mouse.click(60, 300);
    await expect(d2).not.toHaveClass(/open/);
    await expect(d2).toHaveAttribute('aria-hidden', 'true');

    // Tab focus stays inside the drawer while open.
    await openDrawer(page);
    await page.keyboard.press('Shift+Tab');
    const inside = await page.evaluate(() => Boolean(document.querySelector('#drawer')?.contains(document.activeElement)));
    expect(inside).toBe(true);
    await closeDrawer(page);

    expect(errors).toEqual([]);
  });

  test('language switches zh/en immediately, translates the drawer and persists across lock/unlock', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);

    await page.locator('[data-key="lang"] button[data-val="en"]').click();
    await expect(page.locator('#drawer .drawer-title')).toHaveText('Settings & theme');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.locator('html')).toHaveAttribute('data-lang', 'en');
    expect((await config(page)).lang).toBe('en');
    await expect(page.locator('[data-key="lang"] button[data-val="en"]')).toHaveAttribute('aria-pressed', 'true');
    // Font option labels and section hints follow the language.
    await expect(page.locator('#font-select optgroup').first()).toHaveAttribute('label', 'Chinese fonts · 7');
    await shot(page, '03-drawer-en.png');
    await page.locator('#sec-recovery').scrollIntoViewIfNeeded();
    await shot(page, '03b-drawer-en-lower.png');

    await closeDrawer(page);
    await lockViaTitlebar(page);
    await unlockViaUi(page);

    // Config came back from get_config after unlock.
    expect((await config(page)).lang).toBe('en');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.locator('#btn-settings').click();
    await expect(page.locator('#drawer .drawer-title')).toHaveText('Settings & theme');

    // Switch back to zh and verify it persists in the other direction too.
    await page.locator('[data-key="lang"] button[data-val="zh"]').click();
    await expect(page.locator('#drawer .drawer-title')).toHaveText('配置与主题');
    await closeDrawer(page);
    await lockViaTitlebar(page);
    await unlockViaUi(page);
    expect((await config(page)).lang).toBe('zh');
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(page.locator('html')).toHaveAttribute('data-lang', 'zh');
    expect(errors).toEqual([]);
  });

  test('appearance controls apply to DOM at once and persist across lock/unlock', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);

    // Template switch: dark = 夜墨 + 深色窗口。
    await page.locator('[data-key="tone"] button[data-val="dark"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'ye');
    await expect(page.locator('html')).toHaveAttribute('data-tone', 'dark');
    await expect(page.locator('[data-key="tone"] button[data-val="dark"]')).toHaveClass(/on/);
    await expect(page.locator('[data-key="tone"] button[data-val="dark"]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-key="tone"]').scrollIntoViewIfNeeded();
    await shot(page, '02-drawer-zh-dark.png');
    await shot(page, '04-theme-grid-dark.png');

    // Leading: 14.5 × 1.65 → 24px.
    await page.locator('[data-key="leading"] button[data-val="1.65"]').click();
    await expect(page.locator('html')).toHaveCSS('--lh', '24px');

    // Font preset select.
    await page.locator('#font-select').selectOption('kai');
    const ff = await page.evaluate(() => document.documentElement.style.getPropertyValue('--ff-body'));
    expect(ff).toContain('KaiTi');
    await expect(page.locator('#font-hint')).toBeVisible();

    // Font size: step, clamps and disables at both bounds.
    await expect(page.locator('#size-val')).toHaveText('14.5 px');
    await page.locator('#btn-size-down').click();
    await expect(page.locator('#size-val')).toHaveText('14.0 px');
    await expect(page.locator('html')).toHaveCSS('--fs', '14px');
    for (let i = 0; i < 6; i += 1) {
      if (await page.locator('#btn-size-down').isDisabled()) break;
      await page.locator('#btn-size-down').click();
    }
    await expect(page.locator('#size-val')).toHaveText('12.5 px');
    await expect(page.locator('#btn-size-down')).toBeDisabled();
    await expect(page.locator('#btn-size-up')).toBeEnabled();
    for (let i = 0; i < 14; i += 1) {
      if (await page.locator('#btn-size-up').isDisabled()) break;
      await page.locator('#btn-size-up').click();
    }
    await expect(page.locator('#size-val')).toHaveText('18.5 px');
    await expect(page.locator('#btn-size-up')).toBeDisabled();
    await expect(page.locator('#btn-size-down')).toBeEnabled();

    // Ink dots (4 per theme) + gold selection ring + name.
    await expect(page.locator('#ink-list .ink-btn')).toHaveCount(4);
    await page.locator('#ink-list .ink-btn[data-idx="2"]').click();
    await expect(page.locator('#ink-list .ink-btn[data-idx="2"]')).toHaveClass(/on/);
    await expect(page.locator('#ink-list .ink-btn[data-idx="2"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#ink-current')).not.toBeEmpty();
    const inkColor = await page.evaluate(() => document.documentElement.style.getPropertyValue('--body-ink').trim());
    expect(inkColor).not.toBe('');
    await shot(page, '17-drawer-inks-fonts.png');

    // Rule line + line numbers.
    await page.locator('[data-key="rule"] button[data-val="solid"]').click();
    await expect(page.locator('.paper')).toHaveAttribute('data-rule', 'solid');
    await page.locator('[data-key="rule"] button[data-val="none"]').click();
    await expect(page.locator('.paper')).toHaveAttribute('data-rule', 'none');
    await page.locator('[data-key="lineNumbers"] button[data-val="true"]').click();
    await expect(page.locator('.paper')).toHaveClass(/\blnon\b/);
    await expect(page.locator('[data-key="lineNumbers"] button[data-val="true"]')).toHaveAttribute('aria-pressed', 'true');

    // Show quickbar / collapse quickbar.
    await expect(page.locator('.quickbar')).toHaveCount(1);
    await page.locator('[data-key="showQuickbar"] button[data-val="false"]').click();
    await expect(page.locator('.quickbar')).toHaveCount(0);
    await page.locator('[data-key="showQuickbar"] button[data-val="true"]').click();
    await expect(page.locator('.quickbar')).toHaveCount(1);
    await page.locator('[data-key="showQuickbar"] button[data-val="false"]').click();
    await expect(page.locator('.quickbar')).toHaveCount(0);

    // Undo history limit is fixed at 10 and is no longer configurable.
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.editorState().undoLimit)).toBe(10);
    await expect(page.locator('[data-key="undoSteps"]')).toHaveCount(0);

    // Auto-lock timer + status bar text update immediately.
    await expect(page.locator('.lockstate')).toContainText('5 分钟锁定');
    await page.locator('[data-key="autoLock"] button[data-val="30"]').click();
    await expect(page.locator('.lockstate')).toContainText('30 分钟锁定');
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.auth.getAutoLockMinutes())).toBe(30);
    await page.locator('[data-key="autoLock"] button[data-val="0"]').click();
    await expect(page.locator('.lockstate')).toContainText('自动锁定已关');
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.auth.getAutoLockMinutes())).toBe(0);

    await page.waitForTimeout(220);
    await closeDrawer(page);
    await lockViaTitlebar(page);
    await unlockViaUi(page);

    const persisted = await config(page);
    expect(persisted.theme).toBe('ye');
    expect(persisted.tone).toBe('dark');
    expect(persisted.leading).toBe(1.65);
    expect(persisted.font).toBe('kai');
    expect(persisted.size).toBe(18.5);
    expect(persisted.ink).toBe(2);
    expect(persisted.rule).toBe('none');
    expect(persisted.lineNumbers).toBe(true);
    expect(persisted.showQuickbar).toBe(false);
    expect(persisted.autoLock).toBe(0);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'ye');
    await expect(page.locator('html')).toHaveAttribute('data-tone', 'dark');
    await expect(page.locator('.paper')).toHaveClass(/\blnon\b/);
    await expect(page.locator('.quickbar')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

});

test.describe('W5 shortcuts', () => {
  test('recording validates conflicts/fixed/invalid, cancels on Esc/blur/click elsewhere, saves and restores defaults', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);
    await page.locator('#sclist').scrollIntoViewIfNeeded();
    await expect(page.locator('#sclist .sc-btn')).toHaveCount(8);
 // 固定快捷键只读行「新行 / Ctrl+Enter」在 8 个可录制动作之前，且不是 .sc-btn
    const fixedRow = page.locator('#sclist #sc-fixed-newline');
    await expect(fixedRow).toHaveText('新行Ctrl+Enter');
    await expect(fixedRow.locator('.sc-fixed')).toHaveText('Ctrl+Enter');
    await expect(page.locator('#sclist .sc-row').first().locator('.sc-fixed')).toHaveText('Ctrl+Enter');
    await expect(page.locator('#sclist .sc-fixed')).toHaveCount(1);
    await shot(page, '06-drawer-shortcuts.png');

    const bold = page.locator('.sc-btn[data-sc="bold"]');
    await expect(bold).toHaveText('Ctrl+B');
    await bold.click();
    await expect(bold).toHaveClass(/listening/);
    await expect(bold).toHaveText('请按组合键…');
    await shot(page, '05-shortcuts-listening.png');

    // Fixed shortcut rejected, recording stays active.
    await page.keyboard.press('Control+z');
    await expect(page.locator('.toast')).toContainText('固定');
    await expect(bold).toHaveClass(/listening/);
    await expect(bold).toHaveText('请按组合键…');

    // Conflict with another action rejected.
    await page.keyboard.press('Control+Shift+D');
    await expect(page.locator('.toast')).toContainText('冲突');
    await expect(bold).toHaveClass(/listening/);

    // Bare key rejected (needs Ctrl/Alt or F1–F12).
    await page.keyboard.press('a');
    await expect(page.locator('.toast')).toContainText('快捷键需包含 Ctrl 或 Alt');
    await expect(bold).toHaveClass(/listening/);

    // Esc cancels without changing the shortcut.
    await page.keyboard.press('Escape');
    await expect(bold).not.toHaveClass(/listening/);
    await expect(bold).toHaveText('Ctrl+B');

    // Valid new combo is saved.
    await bold.click();
    await page.keyboard.press('Control+Alt+B');
    await expect(bold).toHaveText('Ctrl+Alt+B');
    await expect(bold).not.toHaveClass(/listening/);
    await expect(page.locator('.toast')).toContainText('快捷键已更新');
    expect((await config(page)).shortcuts.bold).toBe('Ctrl+Alt+B');
    // Esc closing is suppressed while merely recording? Here recording ended, so Esc would close drawer.
    await expect(page.locator('#drawer')).toHaveClass(/open/);

    // Clicking elsewhere cancels recording.
    const italic = page.locator('.sc-btn[data-sc="italic"]');
    await italic.click();
    await expect(italic).toHaveClass(/listening/);
    await page.locator('.drawer-title').click();
    await expect(italic).not.toHaveClass(/listening/);
    await expect(italic).toHaveText('Ctrl+I');

    // Window blur cancels recording.
    await italic.click();
    await expect(italic).toHaveClass(/listening/);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(italic).not.toHaveClass(/listening/);
    await expect(italic).toHaveText('Ctrl+I');

    // Restore defaults.
    await page.locator('#btn-reset-shortcuts').click();
    await expect(bold).toHaveText('Ctrl+B');
    await expect(page.locator('.toast')).toContainText('快捷键已恢复默认');
    expect((await config(page)).shortcuts.bold).toBe('Ctrl+B');

    // Persist a custom shortcut across lock/unlock.
    await bold.click();
    await page.keyboard.press('Alt+B');
    await expect(bold).toHaveText('Alt+B');
    await page.waitForTimeout(220);
    await closeDrawer(page);
    await lockViaTitlebar(page);
    await unlockViaUi(page);
    expect((await config(page)).shortcuts.bold).toBe('Alt+B');
    expect(errors).toEqual([]);
  });
});

test.describe('W5 recovery-key section', () => {
  test('unset status → generate with password validation, one-time grouped key, copy and mandatory ack', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoUnlock(page, sampleSeed({ recoveryKey: null }));
    await unlockViaUi(page);
    await openDrawer(page);

    await page.locator('#sec-recovery').scrollIntoViewIfNeeded();
    await expect(page.locator('#rec-status')).toHaveText('未设置 · 忘记主密码将无法找回');
    await expect(page.locator('#btn-recovery')).toHaveText('生成恢复密钥');
    await expect(page.locator('#btn-recovery')).toHaveAttribute('data-action', 'generate');
    await expect(page.locator('#rec-hint')).toContainText('与主密码同权');
    await shot(page, '07-recovery-unset.png');

    await page.locator('#btn-recovery').click();
    const pwModal = page.locator('.recovery-password-modal');
    await expect(pwModal).toBeVisible();
    await expect(pwModal.locator('h2')).toHaveText('生成恢复密钥');
    await expect(page.locator('#m-recpw')).toBeFocused();
    await shot(page, '08-recovery-password.png');

    // Empty password shows inline error.
    await page.locator('#m-recsubmit').click();
    await expect(page.locator('#m-recerr')).toContainText('请输入主密码');

    // Wrong password: inline error, input preserved, no lock screen.
    await page.locator('#m-recpw').fill('wrong-secret');
    await page.locator('#m-recsubmit').click();
    await expect(page.locator('#m-recerr')).toHaveText('主密码不正确');
    await expect(page.locator('#m-recpw')).toHaveValue('wrong-secret');
    await expect(pwModal).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.auth.state().screen)).toBe('app');
    await expect(page.locator('.cm-editor')).toBeVisible();

    // Correct password → one-time key screen.
    await page.locator('#m-recpw').fill(E2E_PASSWORD);
    await page.locator('#m-recsubmit').click();
    const keyModal = page.locator('.recovery-key-modal');
    await expect(keyModal).toBeVisible();
    await expect(keyModal.locator('h2')).toHaveText('恢复密钥已生成');
    await expect(keyModal).toContainText('只显示这一次');
    await expect(keyModal).toContainText('不要和备份放在一起');
    const key = (await page.locator('#m-reckey').innerText()).trim();
    expect(key).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    await expect(page.locator('#m-reccopy')).toBeFocused();
    await expect(page.locator('#m-recack')).not.toBeChecked();
    await expect(page.locator('#m-recok')).toBeDisabled();
    await shot(page, '09-recovery-key.png');

    await page.locator('#m-reccopy').click();
    await expect(page.locator('.toast')).toContainText('恢复密钥已复制');
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip.replace(/\s/g, '')).toBe(key.replace(/\s/g, ''));

    // Ack checkbox is mandatory before completion.
    await page.locator('#m-recack').check();
    await expect(page.locator('#m-recok')).toBeEnabled();
    await page.locator('#m-recok').click();
    await expect(keyModal).toHaveCount(0);
    await expect(page.locator('#rec-status')).toHaveText('已设置 · 可用于重置主密码');
    await expect(page.locator('#btn-recovery')).toHaveText('重新生成恢复密钥');
    await expect(page.locator('.toast')).toContainText('恢复密钥已生成');
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.auth.state().hasRecovery)).toBe(true);

    const cfg = await config(page);
    expect(JSON.stringify(cfg)).not.toContain(key.replace(/-/g, ''));
    expect(errors).toEqual([]);
  });

  test('regenerate: cancel is safe, wrong password keeps input/no lock, new key replaces old and status updates', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page); // sample seed has a recovery key
    await openDrawer(page);
    await page.locator('#sec-recovery').scrollIntoViewIfNeeded();
    await expect(page.locator('#rec-status')).toHaveText('已设置 · 可用于重置主密码');
    await expect(page.locator('#rec-hint')).toContainText('确认完成后旧恢复密钥立即失效');
    await expect(page.locator('#btn-recovery')).toHaveText('重新生成恢复密钥');
    await shot(page, '18-recovery-set.png');

    // Cancel at password stage: nothing changed.
    await page.locator('#btn-recovery').click();
    await expect(page.locator('.recovery-password-modal h2')).toHaveText('重新生成恢复密钥');
    await expect(page.locator('.recovery-password-modal')).toContainText('确认完成后旧恢复密钥才会失效');
    await page.keyboard.press('Escape');
    await expect(page.locator('.recovery-password-modal')).toHaveCount(0);
    await expect(page.locator('#rec-status')).toHaveText('已设置 · 可用于重置主密码');

    // Wrong password keeps input and does not lock.
    await page.locator('#btn-recovery').click();
    await page.locator('#m-recpw').fill('bad-password');
    await page.locator('#m-recsubmit').click();
    await expect(page.locator('#m-recerr')).toHaveText('主密码不正确');
    await expect(page.locator('#m-recpw')).toHaveValue('bad-password');
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.auth.state().screen)).toBe('app');

    await page.locator('#m-recpw').fill(E2E_PASSWORD);
    await page.locator('#m-recsubmit').click();
    const keyModal = page.locator('.recovery-key-modal');
    await expect(keyModal.locator('h2')).toHaveText('新的恢复密钥');
    await expect(keyModal).toContainText('新恢复密钥尚未生效，旧恢复密钥仍然有效');
    await expect(keyModal).toContainText('勾选并确认完成后，旧密钥立即失效');
    const newKey = (await page.locator('#m-reckey').innerText()).trim();
    expect(newKey).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(newKey).not.toBe(E2E_RECOVERY_KEY);

    await page.locator('#m-recack').check();
    await page.locator('#m-recok').click();
    await expect(keyModal).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('恢复密钥已重新生成，旧密钥已失效');
    await expect(page.locator('#rec-status')).toHaveText('已设置 · 可用于重置主密码');
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.auth.state().hasRecovery)).toBe(true);

    // New key works for recovery; the old key is rejected on the recovery screen.
    await closeDrawer(page);
    await lockViaTitlebar(page);
    await page.locator('#lock-recover').click();
    await expect(page.locator('#recover-key')).toBeVisible();
    await page.locator('#recover-key').fill(E2E_RECOVERY_KEY);
    await page.locator('#recover-form button[type="submit"]').click();
    await expect(page.locator('#recover-error')).toHaveText('恢复密钥不正确');
    await page.locator('#recover-key').fill(newKey);
    await page.locator('#recover-form button[type="submit"]').click();
    await expect(page.locator('#recover-step2')).toBeVisible();
    expect(errors).toEqual([]);
  });
});

test.describe('data & backups, about', () => {
  test('data dir (custom), open dir, rolling backup list (2 rows, local time, sizes, corrupt marker)', async ({ page }) => {
    const errors = collectErrors(page);
    const seedBackups = Array.from({ length: 12 }, (_, i) => {
      // Newest first: row 0 = 12 KB, row 1 = 5 MB corrupt.
      const iso = new Date(Date.UTC(2026, 0, 21 - i, 3, 4, 5)).toISOString();
      return {
        name: `backup-${String(i).padStart(2, '0')}.vault`,
        timestamp: iso,
        size: i === 0 ? 12 * 1024 : i === 1 ? 5 * 1024 * 1024 : 512 + i,
        generation: 20 - i,
        hasRecovery: true,
        corrupt: i === 1,
      };
    });
    const seed = sampleSeed({
      dataDir: 'D:\\xin-lock-lite-DATA',
      isCustom: true,
      defaultDataDir: 'D:\\xin-lock-lite-DEFAULT',
      backups: seedBackups,
    });
    await gotoUnlock(page, seed);
    await unlockViaUi(page);
    await openDrawer(page);
    await page.locator('.data-dir').scrollIntoViewIfNeeded();
    await expect(page.locator('.data-dir')).toHaveText('D:\\xin-lock-lite-DATA');
    await expect(page.locator('#drawer')).toContainText('自定义目录');
    await expect(page.locator('#btn-reset-data')).toBeVisible();
    await expect(page.locator('#btn-change-data')).toBeVisible();
    await expect(page.locator('#drawer')).not.toContainText('便携模式');
    await expect(page.locator('#drawer')).toContainText('滚动备份 · 保留最近 2 份');
    await expect(page.locator('.bk-row')).toHaveCount(2);
    // Newest backup is first and uses local time (UTC→local).
    await expect(page.locator('.bk-row').first().locator('.bk-time')).toHaveText(expectedLocalTime(seedBackups[0].timestamp));
    await expect(page.locator('.bk-row').first().locator('.bk-size')).toHaveText('12.0 KB');
    // Corrupt marker and MB formatting on the second row (entry i=1 is 5 MB and corrupt).
    const corruptRow = page.locator('.bk-row').nth(1);
    await expect(corruptRow.locator('.bk-tag.bad')).toHaveText('不可用');
    await expect(corruptRow.locator('.bk-size')).toHaveText('5.0 MB');
    await shot(page, '11-drawer-data-backups.png');

    // Open data dir button succeeds in mock mode (no failure toast).
    await page.locator('#btn-open-data').click();
    await expect(page.locator('.toast')).not.toContainText('无法打开数据目录');
    await page.waitForTimeout(80);
    expect(errors).toEqual([]);
  });

  test('about section shows name and version', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);

    await page.locator('.about').scrollIntoViewIfNeeded();
    await expect(page.locator('.about-name')).toContainText('xin-lock-lite · 鑫锁.lite');
    await expect(page.locator('.about-name')).toContainText('·');
    await expect(page.locator('.about-ver')).toHaveText('v0.1.3');
    const drawerText = await page.locator('#drawer').innerText();
    expect(drawerText).not.toContain('技术栈');
    expect(drawerText).not.toContain('原型');
    await expect(page.locator('.about-mail')).toHaveCount(0);
    await expect(page.locator('#btn-coffee')).toHaveCount(0);
    await shot(page, '12-drawer-about.png');
    expect(errors).toEqual([]);
  });
});

test.describe('W5 reset defaults', () => {
  test('confirm dialog resets config + theme, keeps language and window geometry untouched in saves', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);

    // Customize many settings + language + add custom quick + attach a local window state.
    await page.locator('[data-key="lang"] button[data-val="en"]').click();
    await page.locator('[data-key="tone"] button[data-val="dark"]').click();
    await page.locator('[data-key="leading"] button[data-val="1.65"]').click();
    await page.locator('#font-select').selectOption('kai');
    await page.locator('#btn-size-up').click();
    await page.locator('#ink-list .ink-btn[data-idx="2"]').click();
    await page.locator('[data-key="rule"] button[data-val="solid"]').click();
    await page.locator('[data-key="lineNumbers"] button[data-val="true"]').click();
    await page.locator('[data-key="showQuickbar"] button[data-val="false"]').click();
    await page.locator('#sclist .sc-btn[data-sc="bold"]').click();
    await page.keyboard.press('Control+Alt+B');
    await page.locator('[data-key="autoLock"] button[data-val="30"]').click();
    await page.evaluate(() => {
      (window as unknown as { __xinlock_lite: any }).__xinlock_lite.setConfig({ window: { width: 1111, height: 777, x: 12, y: 34 } });
    });

    await page.locator('#btn-reset-layout').scrollIntoViewIfNeeded();
    await page.locator('#btn-reset-layout').click();
    const dialog = page.locator('.modal');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h2')).toHaveText('Restore default settings?');
    await expect(dialog).toContainText('Language, notebook content, and window position are not affected.');
    await expect(dialog.locator('.m-actions button').last()).toHaveText('Restore');
    await shot(page, '15-reset-confirm.png');

    // Cancel leaves everything alone.
    await dialog.locator('.m-actions button').first().click();
    await expect(dialog).toHaveCount(0);
    expect((await config(page)).theme).toBe('ye');
    expect((await config(page)).lang).toBe('en');

    // Confirm restores defaults except language + window geometry.
    await page.locator('#btn-reset-layout').click();
    await page.locator('.modal .btn-primary').click();
    await expect(page.locator('.modal')).toHaveCount(0);
    await expect(page.locator('.toast')).toContainText('Settings and theme restored to defaults');
    const cfg = await config(page);
    expect(cfg.lang).toBe('en');
    expect(cfg.theme).toBe('xuan');
    expect(cfg.tone).toBe('light');
    expect(cfg.leading).toBe(2.05);
    expect(cfg.font).toBe('serif');
    expect(cfg.size).toBe(14.5);
    expect(cfg.ink).toBe(0);
    expect(cfg.rule).toBe('dashed');
    expect(cfg.lineNumbers).toBe(false);
    expect(cfg.showQuickbar).toBe(true);
    expect(cfg.shortcuts.bold).toBe('Ctrl+B');
    expect(cfg.autoLock).toBe(5);
    expect(cfg.window).toEqual({ width: 1111, height: 777, x: 12, y: 34 });
    expect(await page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getDoc().customQuick)).toEqual([]);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'xuan');
    await expect(page.locator('html')).toHaveAttribute('data-tone', 'light');
    await expect(page.locator('.quickbar')).toHaveCount(1);
    await expect(page.locator('#drawer .drawer-title')).toHaveText('Settings & theme');

    // Persisted save after lock/unlock: defaults survive (backend seeds may keep window).
    await page.waitForTimeout(250);
    await closeDrawer(page);
    await lockViaTitlebar(page);
    await unlockViaUi(page);
    const after = await config(page);
    expect(after.theme).toBe('xuan');
    expect(after.lang).toBe('en');
    expect(after.autoLock).toBe(5);
    expect(errors).toEqual([]);
  });
});

test.describe('W5 narrow layout', () => {
  test('720×560: drawer fits, body scrolls, no horizontal overflow / off-canvas width', async ({ page }) => {
    const errors = collectErrors(page);
    await page.setViewportSize({ width: 720, height: 560 });
    await gotoSeededApp(page);
    await openDrawer(page);
    await settle(page);
    await expectNoHorizontalOverflow(page);
    const box = await page.locator('#drawer').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(720.5);
    expect(box!.height).toBeLessThanOrEqual(560.5);
    const scroll = await page.locator('.drawer-body').evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.clientWidth + 1);
    await shot(page, '16-drawer-narrow-720x560.png');
    await page.locator('.drawer-body').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await shot(page, '16b-drawer-narrow-bottom.png');
    await expectNoHorizontalOverflow(page);
    expect(errors).toEqual([]);
  });
});
