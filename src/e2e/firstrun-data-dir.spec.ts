import { expect, test, type Page } from '@playwright/test';
import { collectErrors, gotoUnlock, sampleSeed, unlockViaUi } from './auth-helpers.ts';

test.use({ viewport: { width: 1280, height: 900 } });

const DEFAULT_DIR = 'D:\\DOCS\\xin-lock-lite\\data\\';
const CUSTOM_DIR = 'D:\\xin-lock-lite-data\\';

type X = { __xinlock_lite: any };

async function mockState(page: Page): Promise<any> {
  return page.evaluate(() => (window as unknown as X).__xinlock_lite.mock.state());
}

async function gotoFirstRun(page: Page, seed: Record<string, unknown>): Promise<void> {
  await page.addInitScript((s) => {
    (window as unknown as Record<string, unknown>).__XINLOCK_LITE_MOCK_SEED__ = s;
  }, seed);
  await page.goto('/');
  await page.waitForSelector('#firstrun-datadir');
}

const baseFresh = {
  exists: false,
  firstRun: true,
  defaultDataDir: DEFAULT_DIR,
};

test.describe('D-064 / D-066 (v0.17) first-run data folder chooser', () => {
  test('default modal (v0.17): title/copy, no label/hint/skip, input+browse same row, Default/Confirm, focus, Esc and mask do not close', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await gotoFirstRun(page, baseFresh);

    // 模态挂在首设屏之上；底层首设屏仍在。
    await expect(page.locator('#setup-form')).toHaveCount(1);
    await expect(page.locator('.auth-foot')).toHaveText('无需联网 · 加密存储');
    await expect(page.locator('body')).not.toContainText('无后门');
    await expect(page.locator('body')).not.toContainText('不保存主密码');

    const dialog = page.locator('#firstrun-data-dir-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute('role', 'dialog');
    await expect(dialog).toHaveAttribute('aria-modal', 'true');
    await expect(dialog).toHaveAttribute('aria-labelledby', 'firstrun-data-dir-title');
    await expect(dialog.locator('h2')).toHaveText('选择数据存放目录');
    await expect(dialog.locator('.modal-body > p')).toHaveCount(1);
    await expect(dialog.locator('.modal-body > p')).toHaveText('可在「配置」中修改');

    // v0.17 删除了「保存位置」字段标签、底部默认说明整段、「跳过」按钮。
    await expect(dialog.locator('.field')).toHaveCount(0);
    await expect(dialog.locator('.fdir-hint')).toHaveCount(0);
    await expect(dialog.locator('#firstrun-skip')).toHaveCount(0);
    const text = await dialog.innerText();
    expect(text).not.toContain('保存位置');
    expect(text).not.toContain('跳过');
    expect(text).not.toContain('默认：系统');
    expect(text).not.toContain('确定');

    const input = dialog.locator('#firstrun-datadir');
    await expect(input).toHaveValue(DEFAULT_DIR);
    await expect(input).toHaveAttribute('spellcheck', 'false');
    await expect(input).toHaveAttribute('autocomplete', 'off');
    const browse = dialog.locator('#firstrun-browse');
    await expect(browse).toHaveText('浏览…');
    await expect(browse).toHaveClass(/fdir-browse/);
    await expect(dialog.locator('#firstrun-default')).toHaveText('默认');
    await expect(dialog.locator('#firstrun-confirm')).toHaveText('确认');
    await expect(dialog.locator('#firstrun-confirm')).toHaveClass(/btn-primary/);
    await expect(dialog.locator('#firstrun-error')).toHaveCount(0);

    // 输入框与「浏览…」同行：y 一致、高度约 40px、「浏览…」紧跟在输入框右侧。
    const ib = await input.boundingBox();
    const bb = await browse.boundingBox();
    expect(ib).not.toBeNull();
    expect(bb).not.toBeNull();
    if (ib && bb) {
      expect(Math.abs(ib.y - bb.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(ib.height - 40)).toBeLessThanOrEqual(1);
      expect(Math.abs(bb.height - 40)).toBeLessThanOrEqual(1);
      expect(bb.x).toBeGreaterThanOrEqual(ib.x + ib.width - 0.5);
      expect(bb.x - (ib.x + ib.width)).toBeLessThanOrEqual(16);
      expect(ib.width).toBeGreaterThan(bb.width * 2);
    }

    // 焦点在路径输入框。
    await expect(input).toBeFocused();
    await expect(dialog).toHaveAttribute('aria-busy', 'false');

    // Esc 不关闭。
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    // 点遮罩不关闭。
    await page.locator('.modal-mask').click({ position: { x: 8, y: 8 } });
    await expect(dialog).toBeVisible();
    // 未发任何确认调用。
    expect((await mockState(page)).confirmFirstRunCalls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('Default button restores the default path, focuses the input, clears errors, keeps modal, does not submit', async ({
    page,
  }) => {
    await gotoFirstRun(page, baseFresh);
    const dialog = page.locator('#firstrun-data-dir-dialog');

    await page.fill('#firstrun-datadir', 'relative');
    await expect(page.locator('#firstrun-datadir')).toHaveValue('relative');
    await page.click('#firstrun-default');
    await expect(page.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    await expect(page.locator('#firstrun-datadir')).toBeFocused();
    await expect(dialog).toBeVisible();
    expect((await mockState(page)).confirmFirstRunCalls).toEqual([]);

    // 出错后点「默认」：清错、恢复路径、留模态、不提交。
    await page.fill('#firstrun-datadir', 'relative');
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-error')).toHaveCount(1);
    await page.click('#firstrun-default');
    await expect(page.locator('#firstrun-error')).toHaveCount(0);
    await expect(page.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    await expect(page.locator('#firstrun-datadir')).toBeFocused();
    await expect(dialog).toBeVisible();
    expect((await mockState(page)).confirmFirstRunCalls).toEqual(['relative']);
  });

  test('browse: fills picked folder and clears errors', async ({ page }) => {
    await gotoFirstRun(page, { ...baseFresh, pickFolderResult: 'D:\\xin-lock-lite-Pick\\' });
    await page.click('#firstrun-browse');
    await expect(page.locator('#firstrun-datadir')).toHaveValue('D:\\xin-lock-lite-Pick\\');
    const st = await mockState(page);
    expect(st.pickFolderCalls).toBe(1);
    expect(st.confirmFirstRunCalls).toEqual([]);
    await expect(page.locator('#firstrun-error')).toHaveCount(0);
    await expect(page.locator('#firstrun-datadir')).toBeFocused();
  });

  test('browse: cancel (null) is a no-op', async ({ page }) => {
    await gotoFirstRun(page, { ...baseFresh, pickFolderResult: null });
    await page.click('#firstrun-browse');
    await expect(page.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    expect((await mockState(page)).pickFolderCalls).toBe(1);
    await expect(page.locator('#firstrun-error')).toHaveCount(0);
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
  });

  test('browse: picker throws → toast 无法打开文件夹选择框, modal stays, no inline error', async ({
    page,
  }) => {
    await gotoFirstRun(page, { ...baseFresh, failPickFolder: true });
    await page.click('#firstrun-browse');
    await expect(page.locator('.toast.show')).toHaveText('无法打开文件夹选择框');
    await expect(page.locator('#firstrun-error')).toHaveCount(0);
    await expect(page.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
    await expect(page.locator('#firstrun-browse')).toBeEnabled();
  });

  test('confirm default (prefilled) via 确认 → mode default, no pointer, focus #setup-pw1, can finish setup', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await gotoFirstRun(page, baseFresh);

    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('#setup-pw1')).toBeFocused();

    const st = await mockState(page);
    expect(st.confirmFirstRunCalls).toEqual([DEFAULT_DIR]);
    expect(st.firstRun).toBe(false);
    expect(st.isCustom).toBe(false);
    expect(st.dataDir).toBe(DEFAULT_DIR);

    // 首设屏可继续完成建账册并进入 app（带恢复密钥）。
    await page.fill('#setup-pw1', 'master-dir');
    await page.fill('#setup-pw2', 'master-dir');
    await page.check('#setup-ack');
    await page.click('#setup-form button[type="submit"]');
    await page.waitForSelector('#recshow-key');
    await page.check('#recshow-ack');
    await page.click('#recshow-continue');
    await page.waitForSelector('.cm-editor');
    expect(errors).toEqual([]);
  });

  test('confirm default via Enter in the input', async ({ page }) => {
    await gotoFirstRun(page, baseFresh);
    await page.locator('#firstrun-datadir').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('#setup-pw1')).toBeFocused();
    const st = await mockState(page);
    expect(st.confirmFirstRunCalls).toEqual([DEFAULT_DIR]);
    expect(st.firstRun).toBe(false);
    expect(st.isCustom).toBe(false);
    expect(st.dataDir).toBe(DEFAULT_DIR);
  });

  test('confirm custom folder (typed) → mode custom, isCustom true, focus #setup-pw1', async ({
    page,
  }) => {
    await gotoFirstRun(page, baseFresh);
    await page.fill('#firstrun-datadir', CUSTOM_DIR);
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('#setup-pw1')).toBeFocused();
    const st = await mockState(page);
    expect(st.confirmFirstRunCalls).toEqual([CUSTOM_DIR]);
    expect(st.firstRun).toBe(false);
    expect(st.isCustom).toBe(true);
    expect(st.dataDir).toBe('D:\\xin-lock-lite-data');
  });

  test('confirm custom via Enter in the input', async ({ page }) => {
    await gotoFirstRun(page, baseFresh);
    await page.fill('#firstrun-datadir', CUSTOM_DIR);
    await page.locator('#firstrun-datadir').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('#setup-pw1')).toBeFocused();
    const st = await mockState(page);
    expect(st.isCustom).toBe(true);
    expect(st.dataDir).toBe('D:\\xin-lock-lite-data');
  });

  test('relative path → localized error, stays in modal; fix to valid path then succeeds', async ({
    page,
  }) => {
    await gotoFirstRun(page, baseFresh);
    await page.fill('#firstrun-datadir', 'relative\\dir');
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-error')).toHaveText(
      '请输入完整的目录路径（例如 D:\\xin-lock-lite-data）',
    );
    await expect(page.locator('#firstrun-error')).toHaveAttribute('role', 'alert');
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
    await expect(page.locator('#setup-pw1')).not.toBeFocused();
    let st = await mockState(page);
    expect(st.firstRun).toBe(true);
    expect(st.isCustom).toBe(false);
    expect(st.confirmFirstRunCalls).toEqual(['relative\\dir']);

    // 改合法路径后重试成功。
    await page.fill('#firstrun-datadir', CUSTOM_DIR);
    await expect(page.locator('#firstrun-error')).toHaveCount(0);
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('#setup-pw1')).toBeFocused();
    st = await mockState(page);
    expect(st.firstRun).toBe(false);
    expect(st.isCustom).toBe(true);
    expect(st.dataDir).toBe('D:\\xin-lock-lite-data');
  });

  test('empty input confirms as default (no pointer)', async ({ page }) => {
    await gotoFirstRun(page, baseFresh);
    await page.fill('#firstrun-datadir', '   ');
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    const st = await mockState(page);
    expect(st.confirmFirstRunCalls).toEqual([null]);
    expect(st.isCustom).toBe(false);
    expect(st.dataDir).toBe(DEFAULT_DIR);
  });

  test('confirmation failure keeps modal, shows generic error, buttons re-enabled (Default/Confirm/Browse)', async ({
    page,
  }) => {
    await gotoFirstRun(page, { ...baseFresh, failConfirmFirstRunDataDir: true });
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-error')).toHaveText(
      '无法使用该目录，请检查路径和写入权限后重试',
    );
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
    await expect(page.locator('#firstrun-datadir')).toBeEnabled();
    await expect(page.locator('#firstrun-browse')).toBeEnabled();
    await expect(page.locator('#firstrun-default')).toBeEnabled();
    await expect(page.locator('#firstrun-confirm')).toBeEnabled();
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveAttribute('aria-busy', 'false');
    const st = await mockState(page);
    expect(st.firstRun).toBe(true);
    expect(st.confirmFirstRunCalls).toEqual([DEFAULT_DIR]);
    // 改路径再确认仍失败（留模态）；点「默认」恢复默认路径。
    await page.fill('#firstrun-datadir', CUSTOM_DIR);
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
    expect((await mockState(page)).confirmFirstRunCalls).toEqual([DEFAULT_DIR, CUSTOM_DIR]);
    await page.click('#firstrun-default');
    await expect(page.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
  });

  test('adopted: chosen folder already has a vault → jumps to unlock screen and unlocks', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await gotoFirstRun(page, {
      ...sampleSeed(),
      exists: false,
      firstRun: true,
      defaultDataDir: DEFAULT_DIR,
      existingVaultDirs: ['D:\\OTHER-VAULT\\'],
    });
    await page.fill('#firstrun-datadir', 'D:\\OTHER-VAULT');
    await page.click('#firstrun-confirm');
    await page.waitForSelector('#lock-pw');
    await expect(page.locator('#firstrun-data-dir-dialog')).toHaveCount(0);
    await expect(page.locator('.auth-foot')).toHaveText('无需联网 · 加密存储');
    let st = await mockState(page);
    expect(st.confirmFirstRunCalls).toEqual(['D:\\OTHER-VAULT']);
    expect(st.firstRun).toBe(false);
    expect(st.isCustom).toBe(true);
    expect(st.dataDir).toBe('D:\\OTHER-VAULT');
    await unlockViaUi(page);
    await expect(page.locator('.cm-editor')).toBeVisible();
    st = await mockState(page);
    expect(st.unlocked).toBe(true);
    expect(errors).toEqual([]);
  });

  test('English (v0.17): modal, Default button, toast error and footnote are fully English', async ({
    page,
  }) => {
    await gotoFirstRun(page, { ...baseFresh, config: { lang: 'en' } });
    const dialog = page.locator('#firstrun-data-dir-dialog');
    await expect(page.locator('.auth-foot')).toHaveText('Works offline · encrypted storage');
    await expect(dialog.locator('h2')).toHaveText('Choose data storage folder');
    await expect(dialog.locator('.modal-body > p')).toHaveCount(1);
    await expect(dialog.locator('.modal-body > p')).toHaveText(
      'You can change it later in Settings.',
    );
    await expect(dialog.locator('.field')).toHaveCount(0);
    await expect(dialog.locator('.fdir-hint')).toHaveCount(0);
    await expect(dialog.locator('#firstrun-skip')).toHaveCount(0);
    await expect(dialog.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    await expect(dialog.locator('#firstrun-browse')).toHaveText('Browse…');
    await expect(dialog.locator('#firstrun-default')).toHaveText('Default');
    await expect(dialog.locator('#firstrun-confirm')).toHaveText('Confirm');
    const text = await dialog.innerText();
    expect(text).not.toMatch(/[\u4e00-\u9fff]/);

    // Default 按钮在 EN 下同样工作。
    await page.fill('#firstrun-datadir', 'D:\\TMP-EN');
    await page.click('#firstrun-default');
    await expect(dialog.locator('#firstrun-datadir')).toHaveValue(DEFAULT_DIR);
    await expect(dialog.locator('#firstrun-datadir')).toBeFocused();
    await expect(dialog).toBeVisible();

    await page.fill('#firstrun-datadir', 'relative');
    await page.click('#firstrun-confirm');
    await expect(page.locator('#firstrun-error')).toHaveText(
      'Enter a full folder path (for example D:\\xin-lock-lite-data).',
    );
    expect(await page.locator('#firstrun-error').innerText()).not.toMatch(/[\u4e00-\u9fff]/);
  });

  test('English (v0.17): picker failure toast is fully English', async ({ page }) => {
    await gotoFirstRun(page, { ...baseFresh, config: { lang: 'en' }, failPickFolder: true });
    await page.click('#firstrun-browse');
    await expect(page.locator('.toast.show')).toHaveText('Can’t open the folder picker.');
    await expect(page.locator('#firstrun-data-dir-dialog')).toBeVisible();
  });

  test('English: app drawer data section and reset modal use the new default path wording', async ({
    page,
  }) => {
    await gotoUnlock(
      page,
      sampleSeed({
        config: { lang: 'en' },
        dataDir: 'D:\\xin-lock-lite-data',
        defaultDataDir: DEFAULT_DIR,
        isCustom: true,
      }),
    );
    await unlockViaUi(page);
    await page.locator('#btn-settings').click();
    const drawer = page.locator('#drawer');
    await expect(drawer).toHaveClass(/open/);
    await expect(drawer.locator('.data-dir')).toHaveText('D:\\xin-lock-lite-data');
    await expect(drawer).toContainText('Custom folder');
    await drawer.locator('#btn-reset-data').click();
    const dialog = page.locator('#reset-data-dir-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h2')).toHaveText('Restore default data folder');
    await expect(dialog.locator('.modal-body')).toHaveText(
      `Restore the data folder to the default “${DEFAULT_DIR}”. If the default folder has no vault, the current vault, settings and backups are copied there; the original folder is kept untouched. The app restarts to apply.`,
    );
    await dialog.locator('#reset-data-dir-cancel').click();
    await expect(dialog).toHaveCount(0);
  });

  test('English: change data folder modal is fully English (no Chinese leftovers)', async ({
    page,
  }) => {
    await gotoUnlock(
      page,
      sampleSeed({
        config: { lang: 'en' },
        dataDir: 'D:\\xin-lock-lite-data',
        defaultDataDir: DEFAULT_DIR,
        isCustom: true,
        pickFolderResult: 'D:\\xin-lock-lite-New\\',
      }),
    );
    await unlockViaUi(page);
    await page.locator('#btn-settings').click();
    const drawer = page.locator('#drawer');
    await expect(drawer).toHaveClass(/open/);
    await drawer.locator('#btn-change-data').click();
    const dialog = page.locator('#change-data-dir-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('h2')).toHaveText('Change data folder');
    await expect(dialog.locator('.mdir span')).toHaveText('Selected folder');
    await expect(dialog.locator('.mdir code')).toHaveText('D:\\xin-lock-lite-New\\');
    await expect(dialog.locator('#change-data-dir-cancel')).toHaveText('Cancel');
    await expect(dialog.locator('#change-data-dir-confirm')).toHaveText('Confirm change');
    const text = await dialog.innerText();
    expect(text).not.toMatch(/[\u4e00-\u9fff]/);
    await dialog.locator('#change-data-dir-cancel').click();
    await expect(dialog).toHaveCount(0);
  });

  test('Chinese: reset modal body mentions the default path; first-run and unlock footnotes use D-065 copy', async ({
    page,
  }) => {
    await gotoUnlock(
      page,
      sampleSeed({
        dataDir: 'D:\\xin-lock-lite-data',
        defaultDataDir: DEFAULT_DIR,
        isCustom: true,
      }),
    );
    await expect(page.locator('.auth-foot')).toHaveText('无需联网 · 加密存储');
    await unlockViaUi(page);
    await expect(page.locator('.auth-foot')).toHaveCount(0);
    await page.locator('#btn-settings').click();
    const drawer = page.locator('#drawer');
    await expect(drawer).toHaveClass(/open/);
    await drawer.locator('#btn-reset-data').click();
    const dialog = page.locator('#reset-data-dir-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('.modal-body')).toHaveText(
      `将把数据目录恢复为默认的「${DEFAULT_DIR}」。若默认目录没有账册，会把当前账册、设置与备份复制过去；原目录保留不动。切换后重启应用生效。`,
    );
  });
});
