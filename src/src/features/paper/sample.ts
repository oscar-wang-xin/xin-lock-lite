// default-screen sample document (visual baseline only; replaces with vault data).
import type { SampleLine, StyleRange } from './decorate.ts';

function styleOf(text: string, needle: string, k: 'b' | 'i' | 's'): StyleRange {
  const s = text.indexOf(needle);
  return s >= 0 ? { k, s, e: s + needle.length } : { k, s: 0, e: 0 };
}

const boldText = '加粗示例：重点内容';
const italicText = '斜体示例：Italic text';
const strikeText = '删除线示例：已作废条目';

export const SAMPLE_TAB_NAME = '密码本';

export const SAMPLE_LINES: SampleLine[] = [
  { id: 'l1', kind: 'text', text: '2026-12-28 京东 · 家用日常' },
  { id: 'l2', kind: 'text', text: '网址：https://www.jd.com' },
  { id: 'l3', kind: 'text', text: '账号：138 0000 0028' },
  { id: 'l4', kind: 'text', text: '密码：Jd#2026-spring!' },
  { id: 'l5', kind: 'text', text: '备注：京东 PLUS 会员，2026-08 到期' },
  { id: 'l6', kind: 'divider' },
  { id: 'l7', kind: 'text', text: '2026-10-17 淘宝' },
  { id: 'l8', kind: 'text', text: '网址：https://www.taobao.com' },
  { id: 'l9', kind: 'text', text: '账号：xiaoman_88', old: true },
  { id: 'l10', kind: 'text', text: '账号：xiaoman_2026' },
  { id: 'l11', kind: 'text', text: '密码：Taobao2026' },
  { id: 'l12', kind: 'text', text: boldText, styles: [styleOf(boldText, '重点内容', 'b')] },
  { id: 'l13', kind: 'text', text: italicText, styles: [styleOf(italicText, 'Italic text', 'i')] },
  { id: 'l14', kind: 'text', text: strikeText, styles: [styleOf(strikeText, '已作废条目', 's')] },
];

/** Password classification: ASCII-only classes for 密码： lines. */
export function classifyPassword(v: string): string {
  if (/[^\x21-\x7E]/.test(v)) return '其他';
  const hasLetter = /[A-Za-z]/.test(v);
  const hasDigit = /[0-9]/.test(v);
  const hasSymbol = /[^A-Za-z0-9]/.test(v);
  if (hasLetter && hasDigit && hasSymbol) return '字母+数字+符号';
  if (hasLetter && hasDigit && !hasSymbol) return '字母+数字';
  if (!hasLetter && hasDigit && !hasSymbol) return '纯数字';
  if (hasLetter && !hasDigit && !hasSymbol) return '纯字母';
  return '其他';
}

export const PASSWORD_CLASS_ORDER = ['字母+数字+符号', '字母+数字', '纯数字', '纯字母', '其他'] as const;

export interface PasswordStats {
  total: number;
  parts: Array<{ label: string; count: number }>;
}

/** Count non-old 密码：/Password: lines in the current tab (empty values excluded). */
export function computePasswordStats(lines: SampleLine[]): PasswordStats {
  const counts: Record<string, number> = {};
  let total = 0;
  const tagRe = /^([^\s：:/\\.]{1,8})([：:])(?!\/\/)([\s\S]*)$/;
  for (const l of lines) {
    if (l.kind !== 'text' || l.old) continue;
    const m = tagRe.exec(l.text || '');
    if (!m || (m[1] !== '密码' && m[1] !== 'Password')) continue;
    const v = m[3].trim();
    if (!v) continue;
    total++;
    const c = classifyPassword(v);
    counts[c] = (counts[c] || 0) + 1;
  }
  const parts = PASSWORD_CLASS_ORDER.filter((k) => counts[k]).map((k) => ({ label: k, count: counts[k] }));
  return { total, parts };
}
