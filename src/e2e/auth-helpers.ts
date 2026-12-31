import { expect, type Page } from '@playwright/test';
import { createSampleDoc } from '../src/editor/doc.ts';

export const E2E_PASSWORD = 'xinlock';
export const E2E_RECOVERY_KEY = '0123-4567-89AB-CDEF-GHJK-MNMT';
export const E2E_RECOVERY_KEY_NORM = '0123456789ABCDEFGHJKMNMT';
export const E2E_RECOVERY_KEY_B = 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZWB';

export interface E2ESeed {
  [key: string]: unknown;
}

export function sampleSeed(overrides: E2ESeed = {}): E2ESeed {
  return {
    exists: true,
    password: E2E_PASSWORD,
    recoveryKey: E2E_RECOVERY_KEY,
    doc: createSampleDoc(),
    ...overrides,
  };
}

/** Install `window.__XINLOCK_LITE_MOCK_SEED__` before page scripts (mock bridge reads it at module load). */
export async function installMockSeed(page: Page, seed: E2ESeed): Promise<void> {
  await page.addInitScript((s) => {
    (window as unknown as Record<string, unknown>).__XINLOCK_LITE_MOCK_SEED__ = s;
  }, seed);
}

export async function gotoUnlock(page: Page, seed: E2ESeed = sampleSeed(), path = '/'): Promise<void> {
  await installMockSeed(page, seed);
  await page.goto(path);
  await page.waitForSelector('#lock-pw');
}

export async function unlockViaUi(page: Page, password = E2E_PASSWORD): Promise<void> {
  await page.fill('#lock-pw', password);
  await page.click('#lock-btn');
  await page.waitForSelector('.cm-editor');
}

/** Seed a normal vault + sample doc, open the app and unlock through the real unlock screen. */
export async function gotoSeededApp(page: Page, path = '/'): Promise<void> {
  await gotoUnlock(page, sampleSeed(), path);
  await unlockViaUi(page);
}

/** Collect console errors / page errors for the duration of a test. */
export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  return errors;
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const m = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    bodyScroll: document.body.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(m.docScroll).toBeLessThanOrEqual(m.innerWidth);
  expect(m.bodyScroll).toBeLessThanOrEqual(m.innerWidth);
}
