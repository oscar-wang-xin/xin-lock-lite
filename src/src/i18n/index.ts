import { ref } from 'vue';
import { zh } from './zh.ts';
import { en } from './en.ts';

export type Lang = 'zh' | 'en';

export const dictionaries = { zh, en } as const;

/** Reactive UI language. Defaults to Chinese. */
export const lang = ref<Lang>('zh');

export function getLang(): Lang {
  return lang.value;
}

/** Update the reactive language and `<html lang>` / `data-lang`. */
export function setLang(next: Lang): void {
  lang.value = next === 'en' ? 'en' : 'zh';
  applyDocumentLang(lang.value);
}

export function applyDocumentLang(value: Lang = lang.value): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = value === 'en' ? 'en' : 'zh-CN';
    document.documentElement.setAttribute('data-lang', value === 'en' ? 'en' : 'zh');
  }
}

export function dictFor(value: Lang = lang.value): Record<string, string> {
  return value === 'en' ? en : zh;
}

/** Translate a dictionary key. Supports `{name}` / `{0}` interpolation. */
export function t(key: string, params?: Record<string, string | number>): string {
  const primary = lang.value === 'en' ? en : zh;
  let s = primary[key];
  if (s === undefined) s = zh[key];
  if (s === undefined) s = key;
  if (params) {
    s = s.replace(/\{(\w+)\}/g, (whole, name: string) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
    );
  }
  return s;
}

function enOf(zhText: string): string {
  return Object.prototype.hasOwnProperty.call(en, zhText) ? en[zhText] : zhText;
}

export type DynamicRule = [RegExp, string | ((m: RegExpExecArray) => string)];

/** Pattern-based English rules for runtime-built strings. */
export const I18N_EN_RE: DynamicRule[] = [
  [/^(\S+) 搜索 ｜ (\S+) 划掉续行 ｜ (\S+) 分隔线 ｜ Ctrl\+Enter 新行 ｜ 双击标签改名$/, '$1 Search · $2 Strike/continue · $3 Divider · Ctrl+Enter new line · Double-click tab: rename'],
  [/^已保存 (\d{1,2}:\d{2}(?::\d{2})?)$/, 'Saved $1'],
  [/^(\d+) 处 · (\d+) 个标签页$/, '$1 matches · $2 tabs'],
  [/^(\d+) 分钟锁定$/, 'Lock in $1 min'],
  [/^闲置 (\d+) 分钟后自动锁定 · 点击立即锁定$/, 'Auto-locks after $1 min idle · click to lock now'],
  [/^已闲置 (\d+) 分钟，自动锁定$/, 'Idle for $1 min — locked automatically'],
  [/^插入 (.+)$/, (m) => `Insert ${enOf(m[1])}`],
  [/^已插入「(.+)」模版$/, (m) => `Inserted the “${enOf(m[1])}” template`],
  [/^(.+)：先选中文字则只作用于选区，否则作用于整行$/, (m) => `${enOf(m[1])}: applies to the selection if any, otherwise the whole line`],
  [/^(字母\+数字\+符号|字母\+数字|纯数字|纯字母|其他) (\d+)$/, (m) => `${enOf(m[1])} ${m[2]}`],
  [/^快捷命令 \/(.*)$/, 'Quick commands /$1'],
  [/^先写点内容，再用(.+)$/, (m) => `Write something first, then use ${enOf(m[1])}`],
  [/^今天 (\d.+)$/, 'Today $1'],
  [/^昨天 (.+)$/, 'Yesterday $1'],
  [/^已清除 (\d+) 行旧行$/, 'Cleared $1 old lines'],
  [/^删除「(.+)」？$/, 'Delete “$1”?'],
  [/^将删除「(.+)」中 (\d+) 行划线旧行，保留当前有效内容。此操作可用 Ctrl\+Z 撤销。$/, 'Deletes $2 struck-through old lines in “$1” and keeps the current content. Undo with Ctrl+Z.'],
  [/^清除划线旧行（(\d+)）$/, 'Clear old lines ($1)'],
  [/^删除标签页 (.+)$/, (m) => `Delete tab ${enOf(m[1])}`],
  [/^字色：(.+)$/, (m) => `Ink: ${enOf(m[1])}`],
  [/^本页密码统计：密码 (.+)$/, (m) => `Password stats on this page: ${m[1].split('，').map((p) => {
    const mm = /^(.+?) (\d+)$/.exec(p);
    return mm ? `${enOf(mm[1])} ${mm[2]}` : enOf(p);
  }).join(', ')}`],
  [/^本页匹配 (\d+) 处$/, '$1 matches on this page'],
  [/^(.+) 是固定快捷键，换一个$/, '$1 is a fixed shortcut — pick another'],
  [/^与「(.+)」冲突，请换一个$/, (m) => `Conflicts with “${enOf(m[1])}” — pick another`],
  [/^快捷键已更新：(.+) → (.+)$/, (m) => `Shortcut updated: ${enOf(m[1])} → ${m[2]}`],
  [/^(.+)（双击改名 · 右键更多）$/, (m) => `${enOf(m[1])} (double-click to rename · right-click for more)`],
  [/^主密码不正确，请 (\d+) 秒后重试$/, 'Incorrect master password — try again in $1 s'],
  [/^已划掉旧行，续一行「(.+)」$/, (m) => `Old line struck through; continue on a new line after “${enOf(m[1])}”`],
];

/** Translate a runtime-built Chinese string: zh passes through; en checks the dictionary, then I18N_EN_RE. */
export function tDynamic(raw: string, value: Lang = lang.value): string {
  if (value !== 'en') return raw;
  if (Object.prototype.hasOwnProperty.call(en, raw)) return en[raw];
  for (const [re, rep] of I18N_EN_RE) {
    const m = re.exec(raw);
    if (!m) continue;
    if (typeof rep === 'string') return raw.replace(re, rep);
    return rep(m);
  }
  return raw;
}

export { zh, en };
