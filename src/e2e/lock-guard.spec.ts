import { expect, test, type Page } from '@playwright/test';
import {
  E2E_RECOVERY_KEY,
  collectErrors,
  gotoUnlock,
  sampleSeed,
} from './auth-helpers.ts';

interface MockHooks {
  state: () => {
    kdfCalls: number;
    lockGuard: {
      vaultId: string;
      fails: number;
      cooldownUntilMs: number;
      cooldownSec: number;
      lastFailAtMs: number;
    } | null;
    unlocked: boolean;
  };
  getLockGuard: () => unknown;
  setLockGuard: (partial?: Record<string, unknown>) => unknown;
  clearLockGuard: () => void;
  getLockState?: never;
}

async function mockState(page: Page) {
  return page.evaluate(
    () =>
      (window as unknown as { __xinlock_lite: { mock: MockHooks } }).__xinlock_lite.mock.state(),
  );
}

async function mockGuard(page: Page) {
  return page.evaluate(
    () => (window as unknown as { __xinlock_lite: { mock: MockHooks } }).__xinlock_lite.mock.getLockGuard(),
  );
}

async function errorText(page: Page): Promise<string> {
  return (await page.locator('#lock-error').innerText()).trim();
}

const LOCKED_ZH = '已连续输错 10 次，主密码解锁已停用。请用恢复密钥重置主密码。';

test('D-070 TC-319/TC-320/TC-321: 1–4 no cooldown, 5th 15s countdown, refresh keeps it, expiry clears + focuses', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await page.clock.install({ time: new Date('2026-12-30T12:00:00Z') });
  await gotoUnlock(page, sampleSeed());

  // 空密码：提示、不计数、不跑 KDF。
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('请输入主密码');
  expect((await mockState(page)).kdfCalls).toBe(0);
  expect(await mockGuard(page)).toBeNull();

  // 1–4 次：每次「主密码不正确，请重试」，输入 / 按钮可用，fails 累加、无冷却。
  for (let f = 1; f <= 4; f++) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
    await expect(page.locator('#lock-pw')).toBeEnabled();
    await expect(page.locator('#lock-btn')).toBeEnabled();
    const st = await mockState(page);
    expect(st.lockGuard?.fails).toBe(f);
    expect(st.lockGuard?.cooldownUntilMs).toBe(0);
    await page.clock.runFor(450);
  }

  // 第 5 次：冷却 15 秒；输入与按钮禁用；文字倒计时。
  await page.fill('#lock-pw', 'wrong-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请 15 秒后重试');
  await expect(page.locator('#lock-pw')).toBeDisabled();
  await expect(page.locator('#lock-btn')).toBeDisabled();
  expect((await mockState(page)).kdfCalls).toBe(5);
  expect((await mockGuard(page))?.fails).toBe(5);

  // 冷却中表单直派（模拟 Enter / 直派 submit）：不请求后端、不计数。
  await page.evaluate(() => {
    (document.querySelector('#lock-form') as HTMLFormElement).requestSubmit();
  });
  await page.waitForTimeout(50);
  expect((await mockState(page)).kdfCalls).toBe(5);
  expect((await mockGuard(page))?.fails).toBe(5);

  // 刷新型重开（reload）：剩余倒计时与禁用态保持，fails 不重置。
  await page.clock.runFor(3000);
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请 12 秒后重试');
  await page.reload();
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#lock-pw')).toBeDisabled();
  await expect(page.locator('#lock-btn')).toBeDisabled();
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请 12 秒后重试');
  expect((await mockGuard(page))?.fails).toBe(5);

  // 倒计时递减；到期自动恢复可用、清空输入 / 错误并聚焦。
  await page.clock.runFor(5000);
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请 7 秒后重试');
  await page.clock.runFor(7000);
  await expect(page.locator('#lock-error')).toHaveText('');
  await expect(page.locator('#lock-pw')).toBeEnabled();
  await expect(page.locator('#lock-btn')).toBeEnabled();
  await expect(page.locator('#lock-pw')).toHaveValue('');
  await expect(page.locator('#lock-pw')).toBeFocused();
  expect((await mockGuard(page))?.fails).toBe(5); // 冷却不重置 fails

  // 更正密码解锁成功 → 清零。
  await page.fill('#lock-pw', 'xinlock');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  expect(await mockGuard(page)).toBeNull();
  expect(errors).toEqual([]);
});

test('D-070 TC-320: 6–9 failures cool down 30 / 60 / 120 / 300 seconds', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-30T12:00:00Z') });
  await gotoUnlock(page, sampleSeed());
  for (let f = 1; f <= 4; f++) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
    await page.clock.runFor(450);
  }
  for (const [f, sec] of [
    [5, 15],
    [6, 30],
    [7, 60],
    [8, 120],
    [9, 300],
  ] as const) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText(`主密码不正确，请 ${sec} 秒后重试`);
    await expect(page.locator('#lock-pw')).toBeDisabled();
    await expect(page.locator('#lock-btn')).toBeDisabled();
    const st = await mockState(page);
    expect(st.lockGuard?.fails).toBe(f);
    expect(st.lockGuard?.cooldownSec).toBe(sec);
    expect(st.lockGuard?.cooldownUntilMs).toBeGreaterThan(0);
    await page.clock.runFor(sec * 1000);
    await expect(page.locator('#lock-pw')).toBeEnabled();
    await expect(page.locator('#lock-error')).toHaveText('');
    expect((await mockGuard(page))?.fails).toBe(f);
  }
});

test('D-070 TC-322/TC-323: 10th failure locks password; refresh persists; direct submit rejected without KDF; recovery reset clears', async ({
  page,
}) => {
  const errors = collectErrors(page);
  await page.clock.install({ time: new Date('2026-12-30T12:00:00Z') });
  await gotoUnlock(page, sampleSeed());
  for (let f = 1; f <= 4; f++) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
    await page.clock.runFor(450);
  }
  for (const [f, sec] of [
    [5, 15],
    [6, 30],
    [7, 60],
    [8, 120],
    [9, 300],
  ] as const) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText(`主密码不正确，请 ${sec} 秒后重试`);
    expect((await mockGuard(page))?.fails).toBe(f);
    await page.clock.runFor(sec * 1000);
    await expect(page.locator('#lock-pw')).toBeEnabled();
  }

  // 第 10 次：停用主密码解锁（即使密码正确也拒绝）。
  await page.fill('#lock-pw', 'wrong-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText(LOCKED_ZH);
  await expect(page.locator('#lock-pw')).toBeDisabled();
  await expect(page.locator('#lock-btn')).toBeDisabled();
  await expect(page.locator('#lock-recover')).toBeEnabled();
  expect((await mockGuard(page))?.fails).toBe(10);
  const kdfLocked = (await mockState(page)).kdfCalls;
  expect(kdfLocked).toBe(10);

  // 表单直派正确密码：仍拒绝、不进入 KDF、不改变 fails。
  await page.evaluate(() => {
    const input = document.querySelector('#lock-pw') as HTMLInputElement;
    input.disabled = false;
    input.value = 'xinlock';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.disabled = true;
    (document.querySelector('#lock-form') as HTMLFormElement).requestSubmit();
  });
  await page.waitForTimeout(80);
  expect((await mockState(page)).kdfCalls).toBe(kdfLocked);
  expect((await mockGuard(page))?.fails).toBe(10);
  await expect(page.locator('#lock-error')).toHaveText(LOCKED_ZH);

  // 刷新 / 退出重开：停用态保持。
  await page.reload();
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#lock-error')).toHaveText(LOCKED_ZH);
  await expect(page.locator('#lock-pw')).toBeDisabled();
  await expect(page.locator('#lock-btn')).toBeDisabled();
  expect((await mockGuard(page))?.fails).toBe(10);

  // 恢复密钥重置 → 清零（guard 删除），新主密码可解锁，计数从 0 开始。
  await page.click('#lock-recover');
  await page.waitForSelector('#recover-key');
  await page.fill('#recover-key', E2E_RECOVERY_KEY);
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  await page.fill('#recover-pw1', 'brand-new-pw');
  await page.fill('#recover-pw2', 'brand-new-pw');
  await page.click('#recover-pw-form button[type="submit"]');
  await page.waitForSelector('#recshow-ack');
  expect(await mockGuard(page)).toBeNull();
  await page.check('#recshow-ack');
  await page.click('#recshow-continue');
  await page.waitForSelector('.cm-editor');
  expect(await mockGuard(page)).toBeNull();

  // 锁屏 → 新主密码解锁成功；随后错 1 次从 fails=1 开始。
  await page.click('#btn-lock');
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#lock-error')).toHaveText('');
  await page.fill('#lock-pw', 'brand-new-pw');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  expect(await mockGuard(page)).toBeNull();
  await page.click('#btn-lock');
  await page.waitForSelector('#lock-pw');
  await page.fill('#lock-pw', 'wrong-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
  expect((await mockGuard(page))?.fails).toBe(1);
  expect(errors).toEqual([]);
});

test('D-070 TC-324: no recovery key — 10th / 11th only 300s capped cooldown, never locks out; recovery entry says unset', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-12-30T12:00:00Z') });
  // 预置 fails=8（已过冷却）以直接覆盖第 9/10/11 次；这是 mock 的可控预置状态机制。
  await gotoUnlock(
    page,
    sampleSeed({ recoveryKey: null, lockGuard: { fails: 8, cooldownUntilMs: 0, cooldownSec: 300 } }),
  );

  // 恢复密钥入口：提示未设置。
  await page.click('#lock-recover');
  await expect(
    page.getByText('这本账册创建时没有设置恢复密钥。忘记主密码后将无法找回账册数据。'),
  ).toBeVisible();
  await page.locator('.modal-mask .m-actions button.btn').click();

  for (const f of [9, 10, 11]) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请 300 秒后重试');
    await expect(page.locator('#lock-pw')).toBeDisabled();
    const st = await mockState(page);
    expect(st.lockGuard?.fails).toBe(f);
    expect(st.lockGuard?.cooldownSec).toBe(300);
    // 未设恢复密钥：永不停用主密码。
    await expect(page.locator('#lock-error')).not.toHaveText(LOCKED_ZH);
    if (f < 11) {
      await page.clock.runFor(300_000);
      await expect(page.locator('#lock-pw')).toBeEnabled();
    }
  }
  await page.clock.runFor(300_000);
  await expect(page.locator('#lock-pw')).toBeEnabled();
  await page.fill('#lock-pw', 'xinlock');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  expect(await mockGuard(page)).toBeNull();
});

test('D-070 TC-325: 3 wrong → correct clears; next lock + 1 wrong starts fails at 1', async ({ page }) => {
  await gotoUnlock(page, sampleSeed());
  for (let f = 1; f <= 3; f++) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
    expect((await mockGuard(page))?.fails).toBe(f);
  }
  await page.fill('#lock-pw', 'xinlock');
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
  expect(await mockGuard(page)).toBeNull();

  await page.click('#btn-lock');
  await page.waitForSelector('#lock-pw');
  await page.fill('#lock-pw', 'wrong-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText('主密码不正确，请重试');
  expect((await mockGuard(page))?.fails).toBe(1);
});

test('D-070 TC-326: EN cooldown + locked copy exact, no Chinese residue', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-30T12:00:00Z') });
  await gotoUnlock(page, sampleSeed({ config: { lang: 'en' } }));
  await page.clock.pauseAt(new Date('2026-12-30T12:00:10Z'));
  for (let f = 1; f <= 4; f++) {
    await page.fill('#lock-pw', 'wrong-pw');
    await page.click('#lock-btn');
    await expect(page.locator('#lock-error')).toHaveText('Incorrect master password — try again');
  }
  await page.fill('#lock-pw', 'wrong-pw');
  await page.click('#lock-btn');
  await expect(page.locator('#lock-error')).toHaveText(
    'Incorrect master password — try again in 15 s',
  );
  expect(/[\u4e00-\u9fff]/.test(await errorText(page))).toBe(false);
  await expect(page.locator('#lock-pw')).toBeDisabled();
  await expect(page.locator('#lock-btn')).toBeDisabled();

  // 刷新后仍保持 EN 冷却文案（无中文残留）。
  await page.reload();
  await page.waitForSelector('#lock-pw');
  await expect(page.locator('#lock-error')).toHaveText(/^Incorrect master password — try again in \d+ s$/);
  expect(/[\u4e00-\u9fff]/.test(await errorText(page))).toBe(false);
  await expect(page.locator('#lock-pw')).toBeDisabled();

  await gotoUnlock(page, sampleSeed({ config: { lang: 'en' }, lockGuard: { fails: 10 } }));
  await expect(page.locator('#lock-error')).toHaveText(
    '10 incorrect attempts in a row — password unlock is disabled. Reset it with your recovery key.',
  );
  expect(/[\u4e00-\u9fff]/.test(await errorText(page))).toBe(false);
  await expect(page.locator('#lock-pw')).toBeDisabled();
  await expect(page.locator('#lock-btn')).toBeDisabled();
});
