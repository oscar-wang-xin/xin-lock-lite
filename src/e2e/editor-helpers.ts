import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { gotoSeededApp } from './auth-helpers.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

/** screenshots go to `<repo>/test-results/`. */
export const SHOTS = path.resolve(here, '../../.tmp/w2-shots');

export interface E2ELine {
  id?: string;
  kind: 'text' | 'divider';
  text?: string;
  styles?: { s: number; e: number; k: 'b' | 'i' | 's' }[];
  old?: boolean;
}

export function tl(text: string, extra: Partial<E2ELine> = {}): E2ELine {
  return { kind: 'text', text, ...extra };
}

export function dv(): E2ELine {
  return { kind: 'divider' };
}

export async function openApp(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  await gotoSeededApp(page);
  await page.waitForFunction(() => Boolean((window as unknown as { __xinlock_lite?: unknown }).__xinlock_lite));
  await page.waitForSelector('.cm-editor');
  return errors;
}

export async function setLines(page: Page, lines: E2ELine[], focus = true): Promise<void> {
  await page.evaluate(
    ([ls, f]) => {
      const s = (window as unknown as { __xinlock_lite: any }).__xinlock_lite;
      s.setLines(ls);
      if (f) s.focus();
    },
    [lines, focus] as const,
  );
  await page.waitForTimeout(25);
}

/** 清空为单个空行并聚焦（最常用起点）。 */
export async function resetEmpty(page: Page): Promise<void> {
  await setLines(page, [tl('')]);
}

export async function state(page: Page): Promise<any> {
  return page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.editorState());
}

export async function toastText(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getToast().text);
}

export async function slashState(page: Page): Promise<any> {
  return page.evaluate(() => (window as unknown as { __xinlock_lite: any }).__xinlock_lite.getSlash());
}

export async function setConfig(page: Page, patch: Record<string, unknown>): Promise<void> {
  await page.evaluate((p) => {
    const w = window as unknown as { __xinlock_lite?: { setConfig?: (x: Record<string, unknown>) => unknown } };
    if (!w.__xinlock_lite || typeof w.__xinlock_lite.setConfig !== 'function') throw new Error('window.__xinlock_lite.setConfig hook missing');
    w.__xinlock_lite.setConfig(p);
  }, patch);
  await page.waitForTimeout(60);
}

export function todayYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export async function sleep(page: Page, ms: number): Promise<void> {
  await page.waitForTimeout(ms);
}

export async function readClipboard(page: Page): Promise<string> {
  return page.evaluate(() => navigator.clipboard.readText());
}

export async function blurEditor(page: Page): Promise<void> {
  await page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el) el.blur();
  });
  await page.waitForTimeout(20);
}

export async function lineGeometry(page: Page): Promise<any> {
  return page.evaluate(() => {
    const paper = document.querySelector('.paper') as HTMLElement;
    const scroller = document.querySelector('.cm-scroller') as HTMLElement;
    const content = document.querySelector('.cm-content') as HTMLElement;
    const pr = paper.getBoundingClientRect();
    const cr = content.getBoundingClientRect();
    const lines = Array.from(document.querySelectorAll('.cm-line')).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        text: (el as HTMLElement).innerText.slice(0, 40),
        top: r.top,
        bottom: r.bottom,
        height: r.height,
        left: r.left,
        width: r.width,
      };
    });
    const cs = getComputedStyle(content);
    const ss = getComputedStyle(scroller);
    const rootStyle = getComputedStyle(document.documentElement);
    return {
      paperLeft: pr.left,
      paperRight: pr.right,
      contentLeft: cr.left,
      paddingLeft: parseFloat(cs.paddingLeft),
      paddingRight: parseFloat(cs.paddingRight),
      lineHeightVar: parseFloat(rootStyle.getPropertyValue('--lh')),
      fontSizeVar: parseFloat(rootStyle.getPropertyValue('--fs')),
      rule: paper.dataset.rule,
      scrollerTop: scroller.getBoundingClientRect().top,
      scrollerScrollWidth: scroller.scrollWidth,
      scrollerClientWidth: scroller.clientWidth,
      scrollerPaddingTop: parseFloat(ss.paddingTop),
      lines,
    };
  });
}
