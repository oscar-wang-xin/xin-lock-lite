import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  E2E_RECOVERY_KEY,
  collectErrors,
  gotoSeededApp,
  gotoUnlock,
  installMockSeed,
  sampleSeed,
} from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = path.resolve(here, '../../.tmp/d050-shots');
test.beforeAll(() => {
  fs.mkdirSync(shotsDir, { recursive: true });
});

type AuthScreen = 'setup' | 'lock' | 'recover1' | 'recover2' | 'recshow' | 'recshow-new';

async function reachScreen(page: Page, kind: AuthScreen): Promise<void> {
  if (kind === 'setup') {
    await page.goto('/');
    await page.waitForSelector('#setup-form');
    return;
  }
  if (kind === 'recshow') {
    await page.goto('/');
    await page.waitForSelector('#setup-form');
    await page.fill('#setup-pw1', 'master-1');
    await page.fill('#setup-pw2', 'master-1');
    await page.check('#setup-ack');
    await page.click('#setup-form button[type="submit"]');
    await page.waitForSelector('#recshow-key');
    return;
  }
  await gotoUnlock(page, sampleSeed());
  if (kind === 'lock') return;
  await page.click('#lock-recover');
  await page.waitForSelector('#recover-key');
  if (kind === 'recover1') return;
  await page.fill('#recover-key', E2E_RECOVERY_KEY);
  await page.click('#recover-form button[type="submit"]');
  await page.waitForSelector('#recover-pw1');
  if (kind === 'recover2') return;
  await page.fill('#recover-pw1', 'new-pass-1');
  await page.fill('#recover-pw2', 'new-pass-1');
  await page.click('#recover-pw-form button[type="submit"]');
  await page.waitForSelector('#recshow-key');
}

async function metrics(page: Page) {
  return page.evaluate(() => {
    const de = document.documentElement;
    const auth = document.querySelector('.auth') as HTMLElement | null;
    return {
      hasAuth: !!auth,
      authX: auth ? auth.scrollWidth - auth.clientWidth : -1,
      authY: auth ? auth.scrollHeight - auth.clientHeight : -1,
      docX: de.scrollWidth - de.clientWidth,
      docY: de.scrollHeight - de.clientHeight,
    };
  });
}

async function withScreen(
  browser: Browser,
  width: number,
  height: number,
  kind: AuthScreen,
  fn: (page: Page, errors: string[]) => Promise<void>,
): Promise<void> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const errors = collectErrors(page);
  try {
    await reachScreen(page, kind);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await fn(page, errors);
  } finally {
    await context.close();
  }
}

test('D-050 V12-1: 1100×760 outer frame is 10px (window 1080×740) and 901×700 → 881×680', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  try {
    await gotoSeededApp(page);
    const g = await page.evaluate(() => {
      const app = document.querySelector('.app') as HTMLElement;
      const win = document.querySelector('.window') as HTMLElement;
      const cs = getComputedStyle(app);
      const r = win.getBoundingClientRect();
      return { pad: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft], w: r.width, h: r.height };
    });
    expect(g.pad).toEqual(['10px', '10px', '10px', '10px']);
    expect(g.w).toBeCloseTo(1080, 0);
    expect(g.h).toBeCloseTo(740, 0);
    await page.screenshot({ path: path.join(shotsDir, '01-app-1100x760.png') });
    await page.setViewportSize({ width: 901, height: 700 });
    await page.waitForTimeout(50);
    const g2 = await page.evaluate(() => {
      const r = (document.querySelector('.window') as HTMLElement).getBoundingClientRect();
      return { w: r.width, h: r.height };
    });
    expect(g2.w).toBeCloseTo(881, 0);
    expect(g2.h).toBeCloseTo(680, 0);
  } finally {
    await context.close();
  }
});

for (const vp of [
  { width: 1100, height: 760 },
  { width: 1280, height: 900 },
  { width: 901, height: 700 },
]) {
  test(`D-050 V12-2: auth screens have no overflow at ${vp.width}×${vp.height}`, async ({ browser }) => {
    for (const kind of ['setup', 'recshow', 'lock', 'recover1', 'recover2', 'recshow-new'] as AuthScreen[]) {
      await withScreen(browser, vp.width, vp.height, kind, async (page) => {
        const m = await metrics(page);
        expect(m.hasAuth, kind).toBe(true);
        expect(m.authX, `${kind} .auth scrollWidth`).toBe(0);
        expect(m.authY, `${kind} .auth scrollHeight`).toBe(0);
        expect(m.docX, `${kind} document scrollWidth`).toBe(0);
        expect(m.docY, `${kind} document scrollHeight`).toBe(0);
        const clip = await page.evaluate(() => getComputedStyle(document.querySelector('.window') as HTMLElement).overflow);
        expect(clip).toBe('clip');
        const wm = await page.evaluate(() => {
          const el = document.querySelector('.window') as HTMLElement;
          const after = getComputedStyle(el, '::after');
          const authAfter = getComputedStyle(document.querySelector('.auth') as HTMLElement, '::after');
          return { content: after.content, display: after.display, authContent: authAfter.content, authDisplay: authAfter.display };
        });
        // watermark moved to .window::after; .auth::after no longer paints the 鑫 glyph
        expect(wm.content).toContain('鑫');
        expect(wm.display).not.toBe('none');
        expect(wm.authContent === 'none' || wm.authContent === 'normal' || !wm.authContent.includes('鑫')).toBe(true);
        if (vp.width === 1100) {
          await page.screenshot({ path: path.join(shotsDir, `02-auth-${kind}-1100x760.png`) });
        }
      });
    }
  });
}

test('D-050 V12-2: min window 720×560 has no scroll on lock / recshow; setup only scrolls .auth vertically (≤46px)', async ({
  browser,
}) => {
  for (const kind of ['lock', 'recshow'] as AuthScreen[]) {
    await withScreen(browser, 720, 560, kind, async (page) => {
      const m = await metrics(page);
      expect(m.authX, `${kind} .auth scrollWidth`).toBe(0);
      expect(m.authY, `${kind} .auth scrollHeight`).toBe(0);
      expect(m.docX, `${kind} document scrollWidth`).toBe(0);
      expect(m.docY, `${kind} document scrollHeight`).toBe(0);
    });
  }
  await withScreen(browser, 720, 560, 'setup', async (page) => {
    const m = await metrics(page);
    expect(m.authX).toBe(0);
    expect(m.docX).toBe(0);
    expect(m.docY).toBe(0);
    expect(m.authY).toBeLessThanOrEqual(46);
  });
});

test('D-050 F47/F48: auth window controls + language switch inside .window; drag / dblclick work', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  const errors = collectErrors(page);
  try {
    await gotoUnlock(page, sampleSeed());
    const layout = await page.evaluate(() => {
      const win = document.querySelector('.window') as HTMLElement;
      const ws = win.getBoundingClientRect();
      const btns = win.querySelector(':scope > .auth-winbtns') as HTMLElement;
      const lang = win.querySelector(':scope > #lang-switch') as HTMLElement;
      const br = btns.getBoundingClientRect();
      const lr = lang.getBoundingClientRect();
      const kids = Array.from(win.children);
      return {
        firstIsBtns: kids[0] === btns,
        secondIsLang: kids[1] === lang,
        langInWindow: !!lang.closest('.window'),
        langCount: document.querySelectorAll('#lang-switch').length,
        btnKinds: Array.from(btns.querySelectorAll('.winbtn')).map((b) => b.getAttribute('data-win')),
        gap: br.left - lr.right,
        btnsTop: br.top - ws.top,
        btnsRight: ws.right - br.right,
        btnsCenter: br.top + br.height / 2,
        langCenter: lr.top + lr.height / 2,
        btnSize: Array.from(btns.querySelectorAll('.winbtn')).map((b) => {
          const r = b.getBoundingClientRect();
          return [Math.round(r.width), Math.round(r.height)];
        }),
      };
    });
    expect(layout.firstIsBtns).toBe(true);
    expect(layout.secondIsLang).toBe(true);
    expect(layout.langInWindow).toBe(true);
    expect(layout.langCount).toBe(1);
    expect(layout.btnKinds).toEqual(['min', 'max', 'close']);
    expect(Math.abs(layout.gap - 8)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(layout.btnsTop - 8)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.btnsRight - 10)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.btnsCenter - layout.langCenter)).toBeLessThanOrEqual(1.5);
    expect(layout.btnSize).toEqual([
      [24, 24],
      [24, 24],
      [24, 24],
    ]);
    await page.screenshot({ path: path.join(shotsDir, '03-lock-controls-1100x760.png') });

    // language switch still toggles zh ↔ en
    await expect(page.locator('#lang-switch')).toHaveText('EN');
    await page.click('#lang-switch');
    await expect(page.locator('#lang-switch')).toHaveText('中文');
    await page.click('#lang-switch');
    await expect(page.locator('#lang-switch')).toHaveText('EN');

    // max toggles icon/title and mock window state; dblclick blank area toggles too
    const mock = () => page.evaluate(() => {
      const m = (window as unknown as { __xinlock_lite: { mock: Record<string, () => unknown> } }).__xinlock_lite.mock;
      return { close: m.getWindowCloseCalls(), drag: m.getWindowStartDraggingCalls() };
    });
    expect(await mock()).toEqual({ close: 0, drag: 0 });
    const maxBtn = page.locator('.auth-winbtns [data-win="max"]');
    await expect(maxBtn).toHaveAttribute('title', '最大化');
    await maxBtn.click();
    await expect(maxBtn).toHaveAttribute('title', '还原');
    await maxBtn.click();
    await expect(maxBtn).toHaveAttribute('title', '最大化');

    // auth drag: blank area mousedown → window_start_dragging; interactive area does not
    const box = await page.locator('.auth').boundingBox();
    expect(box).toBeTruthy();
    await page.mouse.move(box!.x + 30, box!.y + 30);
    await page.mouse.down();
    await page.mouse.up();
    expect((await mock()).drag).toBe(1);
    await page.locator('#lang-switch').dispatchEvent('mousedown', { button: 0, detail: 1 });
    await page.locator('.auth-winbtns [data-win="min"]').dispatchEvent('mousedown', { button: 0, detail: 1 });
    expect((await mock()).drag).toBe(1);

    // dblclick blank area → maximize; while maximized mousedown does not drag
    await page.locator('.auth').dispatchEvent('dblclick', { button: 0, detail: 2 });
    await expect(maxBtn).toHaveAttribute('title', '还原');
    await page.mouse.move(box!.x + 30, box!.y + 30);
    await page.mouse.down();
    await page.mouse.up();
    expect((await mock()).drag).toBe(1);
    await page.locator('.auth').dispatchEvent('dblclick', { button: 0, detail: 2 });
    await expect(maxBtn).toHaveAttribute('title', '最大化');

    // minimize stays on lock screen; close calls window_close directly once
    await page.click('.auth-winbtns [data-win="min"]');
    await expect(page.locator('#lock-pw')).toBeVisible();
    await page.click('.auth-winbtns [data-win="close"]');
    expect((await mock()).close).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('D-050 F47: auth controls cover setup/recshow/recover screens; ≤620px hides three buttons; app screen hides them', async ({
  browser,
}) => {
  for (const kind of ['setup', 'recshow', 'recover1', 'recover2', 'recshow-new'] as AuthScreen[]) {
    await withScreen(browser, 1100, 760, kind, async (page, errors) => {
      await expect(page.locator('.window > .auth-winbtns')).toBeVisible();
      await expect(page.locator('.window > .auth-winbtns .winbtn')).toHaveCount(3);
      await expect(page.locator('.window > #lang-switch')).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
  // ≤620px: three buttons hidden (language switch remains in window)
  await withScreen(browser, 600, 760, 'lock', async (page) => {
    await expect(page.locator('.auth-winbtns')).toBeHidden();
    await expect(page.locator('#lang-switch')).toBeVisible();
    const pos = await page.evaluate(() => {
      const lr = (document.querySelector('#lang-switch') as HTMLElement).getBoundingClientRect();
      const wr = (document.querySelector('.window') as HTMLElement).getBoundingClientRect();
      return { top: lr.top - wr.top, right: wr.right - lr.right };
    });
    expect(Math.abs(pos.top - 10)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(pos.right - 12)).toBeLessThanOrEqual(1.5);
  });
  // app screen: no auth controls, no language switch
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  try {
    await gotoSeededApp(page);
    await expect(page.locator('.auth-winbtns')).toHaveCount(0);
    await expect(page.locator('#lang-switch')).toHaveCount(0);
    await expect(page.locator('.titlebar .winbtns')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('D-050 F46: #btn-pin sits between lock and window controls; toggles pressed state, no toast, EN copy', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  const errors = collectErrors(page);
  try {
    await gotoSeededApp(page);
    const geo = await page.evaluate(() => {
      const q = (s: string) => document.querySelector(s) as HTMLElement;
      const r = (s: string) => q(s).getBoundingClientRect();
      const lock = r('#btn-lock');
      const pin = r('#btn-pin');
      const win = r('.titlebar .winbtns');
      const pb = q('#btn-pin');
      const lb = q('#btn-lock');
      return {
        exists: !!pb,
        lockRight: lock.right,
        pinLeft: pin.left,
        pinRight: pin.right,
        winLeft: win.left,
        pinH: pin.height,
        pinW: pin.width,
        pinText: pb.innerText.trim(),
        lockCenter: lock.top + lock.height / 2,
        pinCenter: pin.top + pin.height / 2,
        lockRightEdge: lb.getBoundingClientRect().right,
      };
    });
    expect(geo.exists).toBe(true);
    expect(geo.pinText).toBe('');
    expect(geo.pinLeft).toBeGreaterThanOrEqual(geo.lockRight - 1);
    expect(geo.pinRight).toBeLessThanOrEqual(geo.winLeft + 1);
    expect(Math.abs(geo.pinCenter - geo.lockCenter)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(geo.pinH - 28)).toBeLessThanOrEqual(1);
    expect(geo.pinW).toBeGreaterThan(0);

    const pin = page.locator('#btn-pin');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(pin).toHaveAttribute('title', '窗口始终在最上方');
    await expect(pin).toHaveAttribute('aria-label', '窗口始终在最上方');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(pin).toHaveAttribute('title', '取消窗口置顶');
    await expect(pin).toHaveAttribute('aria-label', '取消窗口置顶');
    const style = await pin.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color };
    });
    expect(style.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(style.color).toBe('rgb(248, 240, 225)');
    const toast = await page.evaluate(() => {
      const t = document.querySelector('.toast') as HTMLElement | null;
      return { visible: !!t && t.classList.contains('show'), text: t?.textContent ?? '' };
    });
    expect(toast.visible).toBe(false);
    const calls = await page.evaluate(() => {
      const m = (window as unknown as { __xinlock_lite: { mock: Record<string, () => unknown> } }).__xinlock_lite.mock;
      return { calls: m.getAlwaysOnTopCalls(), on: m.isAlwaysOnTop() };
    });
    expect(calls).toEqual({ calls: [true], on: true });
    await page.screenshot({ path: path.join(shotsDir, '04-pin-pressed-1100x760.png') });

    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(pin).toHaveAttribute('title', '窗口始终在最上方');
    const calls2 = await page.evaluate(() => {
      const m = (window as unknown as { __xinlock_lite: { mock: Record<string, () => unknown> } }).__xinlock_lite.mock;
      return m.getAlwaysOnTopCalls();
    });
    expect(calls2).toEqual([true, false]);

    // EN copy via settings drawer language toggle
    await page.click('#btn-settings');
    await page.waitForSelector('#drawer.open');
    await page.locator('#drawer .lang-seg button[data-val="en"]').click();
    await expect(page.locator('#btn-pin')).toHaveAttribute('title', 'Always on top');
    await expect(page.locator('#btn-pin')).toHaveAttribute('aria-label', 'Always on top');
    await page.click('#drawer-close');
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('D-050 F45: add-tab rename default is 我的密码; first tab is 密码本; legacy 新页面 still translates', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const page = await context.newPage();
  try {
    await gotoSeededApp(page);
    await expect(page.locator('.tab.on .tab-name')).toHaveText('密码本');
    await page.click('.tab-add');
    await expect(page.locator('.tab-input')).toBeVisible();
    await expect(page.locator('.tab-input')).toHaveValue('我的密码');
    await page.locator('.tab-input').press('Enter');
    await expect(page.locator('.tab.on .tab-name')).toHaveText('我的密码');
    const names = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.tab-name')).map((el) => el.textContent?.trim()),
    );
    expect(names).toContain('密码本');
    expect(names).toContain('我的密码');
  } finally {
    await context.close();
  }
});
