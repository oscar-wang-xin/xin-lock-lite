import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_RECOVERY_KEY,
  collectErrors,
  gotoSeededApp,
  gotoUnlock,
  sampleSeed,
  unlockViaUi,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/recovery-two-phase-shots');
const RETRY_HINT = '账册已保存或有变化，恢复密钥尚未更换，请重新验证主密码';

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
  await page.locator('#sec-recovery').scrollIntoViewIfNeeded();
  return drawer;
}

async function closeDrawer(page: Page): Promise<void> {
  await page.locator('#drawer-close').click();
  await expect(page.locator('#drawer')).not.toHaveClass(/open/);
  await expect(page.locator('#drawer')).toHaveAttribute('aria-hidden', 'true');
}

async function lockViaTitlebar(page: Page): Promise<void> {
  await page.locator('.tb-lock').click();
  await page.waitForSelector('#lock-pw');
}

async function mockState(page: Page): Promise<any> {
  return page.evaluate(() =>
    (window as unknown as { __xinlock_lite: { mock: { state: () => any } } }).__xinlock_lite.mock.state(),
  );
}

async function saveState(page: Page): Promise<any> {
  return page.evaluate(() =>
    (window as unknown as { __xinlock_lite: { save: { state: () => any } } }).__xinlock_lite.save.state(),
  );
}

async function authState(page: Page): Promise<any> {
  return page.evaluate(() =>
    (window as unknown as { __xinlock_lite: { auth: { state: () => any } } }).__xinlock_lite.auth.state(),
  );
}

async function mockCall(page: Page, method: string): Promise<any> {
  return page.evaluate(
    (m) => (window as unknown as { __xinlock_lite: { mock: Record<string, () => any> } }).__xinlock_lite.mock[m](),
    method,
  );
}

async function openRecoveryModal(page: Page): Promise<void> {
  await page.locator('#btn-recovery').click();
  await expect(page.locator('#m-recpw')).toBeFocused();
}

async function submitRecoveryPassword(page: Page, password = E2E_PASSWORD): Promise<void> {
  await page.locator('#m-recpw').fill(password);
  await page.locator('#m-recsubmit').click();
}

async function tryRecoveryStep1(page: Page, key: string): Promise<void> {
  await page.locator('#lock-recover').click();
  await page.waitForSelector('#recover-form');
  await page.locator('#recover-key').fill(key);
  await page.locator('#recover-form button[type="submit"]').click();
}

test.describe('D-048 recovery-key rotation: two-phase frontend', () => {
  test('01 regenerate cancel: new key is not active and old key still unlocks', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);
    const before = await mockState(page);
    const gen0 = before.generation;

    await openRecoveryModal(page);
    await submitRecoveryPassword(page);
    const modal = page.locator('.recovery-key-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('h2')).toHaveText('新的恢复密钥');
    await expect(modal).toContainText('新恢复密钥尚未生效，旧恢复密钥仍然有效');
    await expect(modal).toContainText('勾选并确认完成后，旧密钥立即失效');
    const newKey = (await page.locator('#m-reckey').innerText()).trim();
    expect(newKey).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect(newKey).not.toBe(E2E_RECOVERY_KEY);
    const pending = await mockState(page);
    expect(pending.rotationPending).toBe(true);
    expect(pending.generation).toBe(gen0);
    expect((await saveState(page)).paused).toBe(true);
    await shot(page, '01-regenerate-key-old-still-valid.png');

    // Escape cancels the display stage: cancel API called, no commit, no success toast.
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.toast.show')).toHaveCount(0);
    const afterCancel = await mockState(page);
    expect(afterCancel.rotationPending).toBe(false);
    expect(afterCancel.rotationCancelCalls).toBe(1);
    expect(afterCancel.rotationCommitCalls).toBe(0);
    expect(afterCancel.generation).toBe(gen0);
    expect((await saveState(page)).paused).toBe(false);
    expect((await authState(page)).hasRecovery).toBe(true);

    await closeDrawer(page);
    await lockViaTitlebar(page);
    await tryRecoveryStep1(page, E2E_RECOVERY_KEY);
    await expect(page.locator('#recover-pw1')).toBeVisible();
    await shot(page, '02-old-key-step1-after-cancel.png');
    await page.locator('#recover-cancel2').click();
    await page.waitForSelector('#lock-pw');

    await tryRecoveryStep1(page, newKey);
    await expect(page.locator('#recover-error')).toHaveText('恢复密钥不正确');
    await shot(page, '03-new-key-rejected-before-commit.png');
    await page.locator('#recover-cancel').click();
    await page.waitForSelector('#lock-pw');
    expect((await mockState(page)).generation).toBe(gen0);
    expect(errors).toEqual([]);
  });

  test('02 regenerate commit: old key invalidated, new key accepted, toast + generation+1', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);
    const gen0 = (await mockState(page)).generation;

    await openRecoveryModal(page);
    await submitRecoveryPassword(page);
    const modal = page.locator('.recovery-key-modal');
    await expect(modal).toBeVisible();
    const newKey = (await page.locator('#m-reckey').innerText()).trim();
    await expect(page.locator('#m-recok')).toBeDisabled();
    await page.locator('#m-recack').check();
    await expect(page.locator('#m-recok')).toBeEnabled();
    await expect(page.locator('#m-recok')).toHaveText('确认更换并完成');
    await shot(page, '04-regenerate-ack-ready.png');

    await page.locator('#m-recok').click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.toast.show')).toHaveText('恢复密钥已重新生成，旧密钥已失效');
    await expect(page.locator('#rec-status')).toHaveText('已设置 · 可用于重置主密码');
    await expect(page.locator('#btn-recovery')).toHaveText('重新生成恢复密钥');
    const after = await mockState(page);
    expect(after.rotationPending).toBe(false);
    expect(after.rotationCommitCalls).toBe(1);
    expect(after.rotationCancelCalls).toBe(0);
    expect(after.generation).toBe(gen0 + 1);
    expect((await authState(page)).hasRecovery).toBe(true);
    await shot(page, '05-regenerate-commit-toast.png');

    await closeDrawer(page);
    await lockViaTitlebar(page);
    await tryRecoveryStep1(page, E2E_RECOVERY_KEY);
    await expect(page.locator('#recover-error')).toHaveText('恢复密钥不正确');
    await shot(page, '06-old-key-rejected-after-commit.png');
    await page.locator('#recover-key').fill(newKey);
    await page.locator('#recover-form button[type="submit"]').click();
    await expect(page.locator('#recover-pw1')).toBeVisible();
    await shot(page, '07-new-key-step1-after-commit.png');
    await page.locator('#recover-cancel2').click();
    await page.waitForSelector('#lock-pw');
    expect((await mockState(page)).generation).toBe(gen0 + 1);
    expect(errors).toEqual([]);
  });

  test('03 unset vault generate: cancel keeps unset; second generate + commit sets it', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoUnlock(page, sampleSeed({ recoveryKey: null }));
    await unlockViaUi(page);
    await openDrawer(page);
    const gen0 = (await mockState(page)).generation;
    await expect(page.locator('#rec-status')).toHaveText('未设置 · 忘记主密码将无法找回');
    await expect(page.locator('#btn-recovery')).toHaveText('生成恢复密钥');
    expect((await authState(page)).hasRecovery).toBe(false);

    await openRecoveryModal(page);
    await submitRecoveryPassword(page);
    const modal = page.locator('.recovery-key-modal');
    await expect(modal.locator('h2')).toHaveText('恢复密钥已生成');
    await expect(modal).toContainText('新恢复密钥尚未生效');
    await expect(modal).toContainText('勾选并确认完成后生效');
    const firstKey = (await page.locator('#m-reckey').innerText()).trim();
    expect(firstKey).toMatch(/^(?:[0-9A-Z]{4}-){5}[0-9A-Z]{4}$/);
    expect((await authState(page)).hasRecovery).toBe(false);
    let s = await mockState(page);
    expect(s.rotationPending).toBe(true);
    expect(s.generation).toBe(gen0);
    await shot(page, '08-unset-generate-display.png');

    await page.locator('#btn-recovery-cancel').click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('#rec-status')).toHaveText('未设置 · 忘记主密码将无法找回');
    await expect(page.locator('#btn-recovery')).toHaveText('生成恢复密钥');
    await expect(page.locator('.toast.show')).toHaveCount(0);
    expect((await authState(page)).hasRecovery).toBe(false);
    s = await mockState(page);
    expect(s.rotationPending).toBe(false);
    expect(s.rotationCancelCalls).toBe(1);
    expect(s.generation).toBe(gen0);
    await shot(page, '09-unset-after-cancel.png');

    await openRecoveryModal(page);
    await submitRecoveryPassword(page);
    await expect(modal).toBeVisible();
    const secondKey = (await page.locator('#m-reckey').innerText()).trim();
    expect(secondKey).not.toBe(firstKey);
    await page.locator('#m-recack').check();
    await expect(page.locator('#m-recok')).toHaveText('确认生成并完成');
    await page.locator('#m-recok').click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.toast.show')).toHaveText('恢复密钥已生成');
    await expect(page.locator('#rec-status')).toHaveText('已设置 · 可用于重置主密码');
    await expect(page.locator('#btn-recovery')).toHaveText('重新生成恢复密钥');
    expect((await authState(page)).hasRecovery).toBe(true);
    s = await mockState(page);
    expect(s.rotationPending).toBe(false);
    expect(s.rotationCommitCalls).toBe(1);
    expect(s.generation).toBe(gen0 + 1);
    await shot(page, '10-unset-commit-success.png');
    expect(errors).toEqual([]);
  });

  test('04 autosave conflict: flush before prepare, pause display saves, conflicts return to verify and retry succeeds', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);
    const gen0 = (await mockState(page)).generation;
    const saves0 = (await mockState(page)).saveCalls;

    await openRecoveryModal(page);
    await page.locator('#m-recpw').fill(E2E_PASSWORD);
    // Dirty and submit in the same task so the 800ms autosave debounce cannot fire first;
    // the modal's pre-prepare saveNow() must flush the edit itself.
    await page.evaluate(() => {
      (window as unknown as { __xinlock_lite: { quickInsert: (t: string) => void } }).__xinlock_lite.quickInsert('date');
      (document.querySelector('#m-recsubmit') as HTMLButtonElement).click();
    });
    const modal = page.locator('.recovery-key-modal');
    await expect(modal).toBeVisible();
    expect((await mockState(page)).saveCalls).toBe(saves0 + 1);
    const saveAfterFlush = await saveState(page);
    expect(saveAfterFlush.status).toBe('saved');
    expect(saveAfterFlush.lastSavedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(saveAfterFlush.paused).toBe(true);
    await shot(page, '11-autosave-flushed-key-display.png');

    // While the new key is displayed, autosave / Ctrl+S must not call save_vault.
    await page.waitForTimeout(1000);
    expect((await mockState(page)).saveCalls).toBe(saves0 + 1);
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(150);
    expect((await mockState(page)).saveCalls).toBe(saves0 + 1);
    await shot(page, '12-key-display-save-paused.png');

    // Conflict 1: pending rotation dropped (what a save_vault/lock would cause) → NOT_FOUND.
    await mockCall(page, 'dropRotation');
    await page.locator('#m-recack').check();
    await page.locator('#m-recok').click();
    await expect(page.locator('.recovery-password-modal')).toBeVisible();
    await expect(page.locator('#m-recerr')).toHaveText(RETRY_HINT);
    await expect(page.locator('#m-recpw')).toBeFocused();
    expect((await saveState(page)).paused).toBe(false);
    expect((await mockState(page)).generation).toBe(gen0);
    await shot(page, '13-commit-conflict-hint.png');

    // The old key is still valid after failed commits.
    await page.locator('#btn-recovery-cancel').click();
    await expect(page.locator('.recovery-key-modal, .recovery-password-modal')).toHaveCount(0);
    await closeDrawer(page);
    await lockViaTitlebar(page);
    await tryRecoveryStep1(page, E2E_RECOVERY_KEY);
    await expect(page.locator('#recover-pw1')).toBeVisible();
    await page.locator('#recover-cancel2').click();
    await page.waitForSelector('#lock-pw');
    await unlockViaUi(page);

    await openDrawer(page);
    await openRecoveryModal(page);
    await submitRecoveryPassword(page);
    await expect(modal).toBeVisible();
    const firstNewKey = (await page.locator('#m-reckey').innerText()).trim();

    // Conflict 2: mock tamper hook → ROTATION_INVALID, same hint and back to verification.
    await mockCall(page, 'tamperRotation');
    await page.locator('#m-recack').check();
    await page.locator('#m-recok').click();
    await expect(page.locator('.recovery-password-modal')).toBeVisible();
    await expect(page.locator('#m-recerr')).toHaveText(RETRY_HINT);
    expect((await saveState(page)).paused).toBe(false);
    expect((await mockState(page)).generation).toBe(gen0);
    expect((await mockState(page)).rotationPending).toBe(false);

    // Re-verify → new prepare → ack → commit succeeds.
    await submitRecoveryPassword(page);
    await expect(modal).toBeVisible();
    const secondNewKey = (await page.locator('#m-reckey').innerText()).trim();
    expect(secondNewKey).not.toBe(firstNewKey);
    await page.locator('#m-recack').check();
    await page.locator('#m-recok').click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.toast.show')).toHaveText('恢复密钥已重新生成，旧密钥已失效');
    const finalState = await mockState(page);
    expect(finalState.generation).toBe(gen0 + 1);
    expect(finalState.rotationCommitCalls).toBe(3);
    expect(finalState.rotationCancelCalls).toBe(0);
    expect(finalState.rotationPending).toBe(false);
    expect(finalState.saveCalls).toBe(saves0 + 1);
    await shot(page, '16-conflict-recovered-success.png');
    expect(errors).toEqual([]);
  });

  test('05 wrong master password stays on verify step with inline error and no pending', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoSeededApp(page);
    await openDrawer(page);
    const gen0 = (await mockState(page)).generation;

    await openRecoveryModal(page);
    await submitRecoveryPassword(page, 'wrong-secret');
    await expect(page.locator('.recovery-password-modal')).toBeVisible();
    await expect(page.locator('#m-recerr')).toHaveText('主密码不正确');
    await expect(page.locator('#m-recpw')).toHaveValue('wrong-secret');
    expect((await authState(page)).screen).toBe('app');
    const s = await mockState(page);
    expect(s.rotationPending).toBe(false);
    expect(s.rotationCommitCalls).toBe(0);
    expect(s.rotationCancelCalls).toBe(0);
    expect(s.generation).toBe(gen0);
    await shot(page, '14-wrong-password-inline.png');

    await page.locator('#btn-recovery-cancel').click();
    await expect(page.locator('.recovery-password-modal')).toHaveCount(0);
    await expect(page.locator('.toast.show')).toHaveCount(0);
    expect((await mockState(page)).rotationPending).toBe(false);
    expect((await mockState(page)).rotationCancelCalls).toBe(0);
    expect((await authState(page)).hasRecovery).toBe(true);
    expect(errors).toEqual([]);
  });

  test('06 kdf.inRange=false shows fallback toast on prepare while old key is still valid', async ({ page }) => {
    const errors = collectErrors(page);
    await gotoUnlock(page, sampleSeed({ kdfInRange: false }));
    await unlockViaUi(page);
    await openDrawer(page);
    const gen0 = (await mockState(page)).generation;

    await openRecoveryModal(page);
    await submitRecoveryPassword(page);
    await expect(page.locator('.recovery-key-modal')).toBeVisible();
    await expect(page.locator('.recovery-key-modal')).toContainText('旧恢复密钥仍然有效');
    await expect(page.locator('.toast.show')).toContainText('加密参数已回退到兜底值，不影响加密强度');
    expect((await mockState(page)).rotationPending).toBe(true);
    await shot(page, '15-kdf-fallback-prepare.png');

    await page.locator('#btn-recovery-cancel').click();
    await expect(page.locator('.recovery-key-modal')).toHaveCount(0);
    expect((await mockState(page)).rotationPending).toBe(false);
    expect((await mockState(page)).generation).toBe(gen0);
    expect(errors).toEqual([]);
  });
});
