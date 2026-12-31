import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_RECOVERY_KEY_B,
  collectErrors,
  gotoSeededApp,
  gotoUnlock,
  sampleSeed,
  unlockViaUi,
  type E2ESeed,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/w6-shots');

test.use({ viewport: { width: 1280, height: 900 } });

test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(180);
}

async function shot(page: Page, name: string): Promise<void> {
  await settle(page);
  await page.screenshot({ path: path.join(shotsDir, name) });
}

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

async function mockState(page: Page): Promise<Record<string, unknown>> {
  return mockCall<Record<string, unknown>>(page, 'state');
}

async function setFailSave(page: Page, value: boolean): Promise<void> {
  await mockCall(page, 'setFailSave', value);
}

async function typeInEditor(page: Page, text: string, line = 0, col = 0): Promise<void> {
  await page.locator('.cm-content').click();
  await page.evaluate(({ l, c }) => {
    (window as unknown as { __xinlock_lite: { typeAt: (line: number, col: number) => void } }).__xinlock_lite.typeAt(l, c);
  }, { l: line, c: col });
  await page.keyboard.type(text);
}

async function docIncludes(page: Page, text: string): Promise<boolean> {
  return page.evaluate((needle) => {
    const doc = (window as unknown as { __xinlock_lite: { getDoc: () => unknown } }).__xinlock_lite.getDoc();
    return JSON.stringify(doc).includes(needle);
  }, text);
}

async function openDrawer(page: Page): Promise<void> {
  await page.locator('#btn-settings').click();
  await expect(page.locator('#drawer')).toHaveClass(/open/);
  await expect(page.locator('#drawer-close')).toBeFocused();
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

const DRAWER_BACKUPS = [
  { timestamp: '2026-12-02T10:00:00.000Z', corrupt: true, size: 120 },
  {
    timestamp: '2026-12-01T09:30:00.000Z',
    size: 2048,
    doc: backupDoc('来自备份的内容-A'),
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

test('01 autosave: initial 已保存 without saving → 未保存 → 保存中… → 已保存 HH:MM:SS', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await expect(page.locator('#save-state')).toHaveText('已保存');
  await page.waitForTimeout(1100);
  expect((await mockState(page)).saveAttempts).toBe(0);

  // Make the mock save slow enough to observe 保存中….
  await mockCall(page, 'setSaveDelay', 600);
  await typeInEditor(page, '自动保存测试 ');
  await expect(page.locator('#save-state')).toHaveText('未保存');
  await shot(page, '01-unsaved.png');

  // After the 800ms debounce the save is in flight → 保存中….
  await expect(page.locator('#save-state')).toHaveText('保存中…', { timeout: 3000 });
  await shot(page, '02-saving.png');

  await expect(page.locator('#save-state')).toHaveText(/^已保存 \d{2}:\d{2}:\d{2}$/, { timeout: 4000 });
  await shot(page, '03-saved-time.png');
  const st = await mockState(page);
  expect(st.saveCalls).toBe(1);
  expect(await docIncludes(page, '自动保存测试')).toBe(true);
  expect(errors).toEqual([]);
});

test('02 Ctrl+S flushes immediately (no duplicate debounced call); clean Ctrl+S is a no-op', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);

  await page.keyboard.press('Control+s');
  await page.waitForTimeout(300);
  expect((await mockState(page)).saveAttempts).toBe(0);

  await typeInEditor(page, 'CtrlS内容 ');
  await expect(page.locator('#save-state')).toHaveText('未保存');
  await page.keyboard.press('Control+s');
  // Saved immediately, well before the 800ms debounce.
  await page.waitForFunction(
    () => {
      const s = (window as unknown as { __xinlock_lite: { save: { state: () => { status: string } } } }).__xinlock_lite.save.state();
      return s.status === 'saved';
    },
    undefined,
    { timeout: 500 },
  );
  await expect(page.locator('#save-state')).toHaveText(/^已保存 \d{2}:\d{2}:\d{2}$/);
  await page.waitForTimeout(1100);
  const st = await mockState(page);
  expect(st.saveCalls).toBe(1);
  expect(st.saveAttempts).toBe(1);
  expect(await docIncludes(page, 'CtrlS内容')).toBe(true);
  expect(errors).toEqual([]);
});

test('03 save failure: 保存失败 + reason + toast + memory kept; clicking status bar retries to saved', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await setFailSave(page, true);
  await typeInEditor(page, '失败保留内容 ');
  await expect(page.locator('#save-state')).toHaveText('保存失败 · 点击重试', { timeout: 4000 });
  await expect(page.locator('.toast.show')).toHaveText('保存失败，请重试');
  const stateEl = page.locator('#save-state');
  expect(stateEl).toHaveJSProperty('tagName', 'BUTTON');
  expect(await stateEl.getAttribute('title')).toContain('模拟写入失败');
  expect(await stateEl.getAttribute('aria-label')).toContain('模拟写入失败');
  await shot(page, '04-save-failed.png');

  // In-memory document is retained on failure, but nothing was written.
  expect(await docIncludes(page, '失败保留内容')).toBe(true);
  expect((await mockState(page)).saveCalls).toBe(0);

  await setFailSave(page, false);
  await stateEl.click();
  await expect(page.locator('#save-state')).toHaveText(/^已保存 \d{2}:\d{2}:\d{2}$/);
  expect((await mockState(page)).saveCalls).toBe(1);
  expect(await docIncludes(page, '失败保留内容')).toBe(true);
  expect(errors).toEqual([]);
});

test('04 lock save failure: blocking dialog (button + shortcut), cancel keeps app/content, retry saves then locks', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await setFailSave(page, true);
  await typeInEditor(page, '锁前内容 ');

  await page.locator('.tb-lock').click();
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  await expect(page.locator('#save-fail-dialog')).toHaveAttribute('role', 'dialog');
  await expect(page.locator('#save-fail-dialog')).toHaveAttribute('aria-modal', 'true');
  await expect(page.locator('#save-fail-dialog')).toHaveAttribute('data-intent', 'lock');
  await expect(page.locator('#save-fail-title')).toHaveText('保存失败，尚未锁定');
  await expect(page.locator('#save-fail-reason')).toContainText('模拟写入失败');
  await expect(page.locator('#save-fail-retry')).toBeFocused();
  await shot(page, '05-lock-save-fail.png');

  // Cancel: stay unlocked, document still in memory/editor.
  await page.locator('#save-fail-cancel').click();
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  await expect(page.locator('.cm-editor')).toBeVisible();
  expect(await docIncludes(page, '锁前内容')).toBe(true);

  // Keyboard shortcut Ctrl+Shift+Q triggers the same guard while saving still fails.
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Shift+Q');
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  await expect(page.locator('#save-fail-title')).toHaveText('保存失败，尚未锁定');

  // Retry succeeds → lock proceeds → unlock restores the saved content.
  await setFailSave(page, false);
  await page.locator('#save-fail-retry').click();
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  expect((await mockState(page)).saveCalls).toBe(1);
  await unlockViaUi(page);
  expect(await docIncludes(page, '锁前内容')).toBe(true);
  await shot(page, '06-lock-retry-success.png');
  expect(errors).toEqual([]);
});

test('05 lock discard: second confirmation spells out unsaved count; discard wipes memory and locks', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await setFailSave(page, true);
  await typeInEditor(page, 'DISCARD-ME ');
  await page.locator('#btn-lock').click();
  await expect(page.locator('#save-fail-dialog')).toBeVisible();

  await page.locator('#save-fail-discard').click();
  await expect(page.locator('#save-fail-dialog')).toHaveAttribute('data-phase', 'discard');
  await expect(page.locator('#save-fail-title')).toHaveText('确认放弃未保存改动？');
  await expect(page.locator('#save-fail-discard-count')).toContainText('项未保存改动');
  await expect(page.locator('#save-fail-confirm-discard')).toBeFocused();
  await shot(page, '07-lock-discard-confirm.png');

  await page.locator('#save-fail-confirm-discard').click();
  await page.waitForSelector('#lock-pw');
  expect((await mockState(page)).saveCalls).toBe(0);
  const wiped = await page.evaluate(() => {
    const h = (window as unknown as { __xinlock_lite: { getDoc: () => { tabs: unknown[] } } }).__xinlock_lite;
    return h.getDoc().tabs;
  });
  expect(wiped).toEqual([]);
  // Unlock shows the old disk document, not the discarded edit.
  await unlockViaUi(page);
  expect(await docIncludes(page, 'DISCARD-ME')).toBe(false);
  expect(errors).toEqual([]);
});

test('06 auto-lock save failure opens the guard; cancel keeps editing with auto-lock re-armed', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await setFailSave(page, true);
  await typeInEditor(page, '自动锁内容 ');

  await page.evaluate(() => {
    const auth = (window as unknown as {
      __xinlock_lite: { auth: { advanceClock: (ms: number) => void; checkAutoLock: () => void } };
    }).__xinlock_lite.auth;
    auth.advanceClock(5 * 60 * 1000);
    auth.checkAutoLock();
  });
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  await expect(page.locator('#save-fail-title')).toHaveText('保存失败，尚未锁定');
  await shot(page, '08-auto-lock-save-fail.png');

  await page.locator('#save-fail-cancel').click();
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  await expect(page.locator('.cm-editor')).toBeVisible();
  expect(await docIncludes(page, '自动锁内容')).toBe(true);
  const st = await page.evaluate(() => {
    const h = (window as unknown as {
      __xinlock_lite: { auth: { state: () => { screen: string }; getAutoLockMinutes: () => number } };
    }).__xinlock_lite;
    return { screen: h.auth.state().screen, minutes: h.auth.getAutoLockMinutes() };
  });
  expect(st).toEqual({ screen: 'app', minutes: 5 });
  expect(errors).toEqual([]);
});

test('07 window close save failure: blocking dialog, cancel keeps window, retry closes, discard closes without saving', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);

  // Clean close goes straight through.
  await page.locator('[data-win="close"]').click();
  await expect.poll(async () => (await mockState(page)).windowCloseCalls).toBe(1);
  expect((await mockState(page)).saveAttempts).toBe(0);

  await setFailSave(page, true);
  await typeInEditor(page, '关闭前内容 ');
  await page.locator('[data-win="close"]').click();
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  await expect(page.locator('#save-fail-dialog')).toHaveAttribute('data-intent', 'close');
  await expect(page.locator('#save-fail-title')).toHaveText('保存失败，尚未关闭');
  await expect(page.locator('#save-fail-reason')).toContainText('模拟写入失败');
  expect((await mockState(page)).windowCloseCalls).toBe(1);
  await shot(page, '09-close-save-fail.png');

  // Cancel: window stays open, content retained.
  await page.locator('#save-fail-cancel').click();
  await expect(page.locator('#save-fail-dialog')).toHaveCount(0);
  expect((await mockState(page)).windowCloseCalls).toBe(1);
  expect(await docIncludes(page, '关闭前内容')).toBe(true);

  // Retry saves then closes.
  await setFailSave(page, false);
  await page.locator('[data-win="close"]').click();
  await expect.poll(async () => (await mockState(page)).windowCloseCalls).toBe(2);
  expect((await mockState(page)).saveCalls).toBe(1);
  expect(await docIncludes(page, '关闭前内容')).toBe(true);

  // Discard closes without saving (no new backup / no save_vault write).
  const backupsBeforeDiscard = (await mockState(page)).backups;
  await setFailSave(page, true);
  await typeInEditor(page, 'CLOSE-DISCARD ');
  await page.locator('[data-win="close"]').click();
  await expect(page.locator('#save-fail-dialog')).toBeVisible();
  await page.locator('#save-fail-discard').click();
  await expect(page.locator('#save-fail-discard-count')).toContainText('项未保存改动');
  await page.locator('#save-fail-confirm-discard').click();
  await expect.poll(async () => (await mockState(page)).windowCloseCalls).toBe(3);
  const afterDiscard = await mockState(page);
  expect(afterDiscard.saveCalls).toBe(1);
  expect(afterDiscard.backups).toBe(backupsBeforeDiscard);
  expect(errors).toEqual([]);
});

test('08 drawer backup restore: corrupt disabled, confirm copy, credential errors inline, recovery restore → unlock + toast, re-unlock', async ({ page }) => {
  const errors = collectErrors(page);
  const seed: E2ESeed = sampleSeed({
    doc: backupDoc('当前账册内容'),
    backups: DRAWER_BACKUPS,
  });
  await gotoUnlock(page, seed);
  await unlockViaUi(page);
  await expect(page.locator('.cm-editor')).toBeVisible();

  await openDrawer(page);
  const rows = page.locator('.drawer .bk-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('不可用');
  await expect(rows.nth(0).locator('.bk-restore')).toHaveCount(0);
  await expect(page.locator('.drawer .bk-restore')).toHaveCount(2);
  await shot(page, '10-drawer-backups-restore.png');

  await rows.nth(1).locator('.bk-restore').click();
  await expect(page.locator('#bk-restore-dialog')).toHaveAttribute('data-stage', 'confirm');
  await expect(page.locator('#bk-restore-title')).toHaveText('从备份恢复？');
  await expect(page.locator('#bk-restore-warning')).toHaveText('将替换当前文件，旧文件会先留底。');
  await shot(page, '11-restore-confirm.png');

  await page.locator('#bk-restore-next').click();
  await expect(page.locator('#bk-restore-dialog')).toHaveAttribute('data-stage', 'credential');
  await expect(page.locator('#bk-cred-kind-password')).toBeChecked();
  await expect(page.locator('#bk-cred')).toHaveAttribute('placeholder', '输入备份的主密码');

  await page.locator('#bk-cred-submit').click();
  await expect(page.locator('#bk-cred-error')).toHaveText('请输入主密码');
  await page.locator('#bk-cred').fill('wrong-backup-pw');
  await page.locator('#bk-cred-submit').click();
  await expect(page.locator('#bk-cred-error')).toHaveText('主密码不正确，请重试');
  await shot(page, '12-restore-wrong-pw.png');
  // Main file and current screen unchanged after a wrong credential.
  expect(await docIncludes(page, '当前账册内容')).toBe(true);

  await page.locator('#bk-cred-kind-recovery').check();
  await expect(page.locator('#bk-cred')).toHaveAttribute('placeholder', '输入备份的恢复密钥');
  await page.locator('#bk-cred').fill('garbage-key');
  await page.locator('#bk-cred-submit').click();
  await expect(page.locator('#bk-cred-error')).toHaveText('恢复密钥无效，请检查抄写');
  await shot(page, '13-restore-credentials-error.png');

  await page.locator('#bk-cred').fill(E2E_RECOVERY_KEY_B);
  await page.locator('#bk-cred-submit').click();
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#drawer')).toHaveCount(0);
  await expect(page.locator('.toast.show')).toHaveText('已从备份恢复，请重新解锁');
  await shot(page, '14-restored-unlock-toast.png');

  // The old master password no longer opens the restored file; the backup password does.
  await page.locator('#lock-pw').fill(E2E_PASSWORD);
  await page.locator('#lock-btn').click();
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
  await unlockViaUi(page, 'backup-pw');
  expect(await docIncludes(page, '来自备份的内容-A')).toBe(true);
  expect(errors).toEqual([]);
});

test('09 drawer backup list refreshes after a save_vault while the drawer is open', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoSeededApp(page);
  await openDrawer(page);
  await expect(page.locator('.drawer .bk-row')).toHaveCount(0);
  await expect(page.locator('#drawer')).toContainText('暂无备份');

  // Dirty the document while the drawer stays open (inserts a date token).
  await page.evaluate(() => {
    (window as unknown as { __xinlock_lite: { quickInsert: (t: string) => void } }).__xinlock_lite.quickInsert('date');
  });
  await expect(page.locator('.drawer .bk-row')).toHaveCount(1, { timeout: 4000 });
  const row = page.locator('.drawer .bk-row').first();
  await expect(row.locator('.bk-restore')).toHaveText('恢复');
  expect((await mockState(page)).backups).toBe(1);
  await shot(page, '15-drawer-backup-refreshed.png');
  expect(errors).toEqual([]);
});

test('10 KdfInfo.inRange=false shows one-shot non-blocking fallback notice', async ({ page }) => {
  const errors = collectErrors(page);
  await gotoUnlock(page, sampleSeed({ kdfInRange: false }));
  await unlockViaUi(page);
  await openDrawer(page);
  await page.locator('#btn-recovery').click();
  await expect(page.locator('#m-recpw')).toBeVisible();
  await page.locator('#m-recpw').fill(E2E_PASSWORD);
  await page.locator('#m-recsubmit').click();
  await expect(page.locator('#m-reckey')).toBeVisible();
  await expect(page.locator('.toast.show')).toHaveText('加密参数已回退到兜底值，不影响加密强度');
  await shot(page, '16-inrange-notice.png');
  expect(errors).toEqual([]);
});
