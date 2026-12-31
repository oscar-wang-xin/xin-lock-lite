/**
 * 多标签页纯模型：标签名规则、空标签构造、排序 / 移动。
 * 不依赖 Vue / DOM，便于单测；会话层（editor/session.ts）负责与编辑器、文档同步。
 */
import { makeId, utcSeconds, type VaultLine, type VaultTab } from '../../editor/doc.ts';
import { t } from '../../i18n/index.ts';

export const TAB_NAME_MAX = 16;
/** New-tab default name (also the fallback for invalid names in `createVaultTab`). */
export const TAB_NAME_KEY = '我的密码';

/**
 * 系统预置默认页名（中 / 英）→ 词典 key；显示时随界面语言翻译，不作为用户自定义名称翻译。
 * 覆盖 6 个系统预置名：密码本 / Password Book、我的密码 / My Passwords、legacy 新页面 / New page。
 */
const DEFAULT_TAB_NAMES: Record<string, string> = {
  密码本: '密码本',
  'Password Book': '密码本',
  我的密码: '我的密码',
  'My Passwords': '我的密码',
  新页面: '新页面',
  'New page': '新页面',
};

/** Whether `name` is one of the 6 system preset tab names (localized display, not user data). */
export function isDefaultTabName(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(DEFAULT_TAB_NAMES, name);
}

/** Display name for a tab: preset names follow the UI language; custom names are returned as-is. */
export function displayTabName(name: string): string {
  const key = DEFAULT_TAB_NAMES[name];
  return key ? t(key) : name;
}

/** 清理 / 截断标签名；空名返回 null（由调用方回退原名）。 */
export function normalizeTabName(raw: unknown): string | null {
  const s = String(raw ?? '').trim().slice(0, TAB_NAME_MAX);
  return s ? s : null;
}

export function createEmptyLine(now: string = utcSeconds()): VaultLine {
  return { id: makeId('l'), kind: 'text', text: '', createdAt: now };
}

export interface CreateTabOptions {
  id?: string;
  order?: number;
  now?: string;
}

export function createVaultTab(name: string, opts: CreateTabOptions = {}): VaultTab {
  const now = opts.now ?? utcSeconds();
  return {
    id: opts.id ?? makeId('tab'),
    name: normalizeTabName(name) ?? TAB_NAME_KEY,
    order: opts.order ?? 0,
    lines: [createEmptyLine(now)],
  };
}

export function findTabById(tabs: readonly VaultTab[], id: string | null | undefined): VaultTab | undefined {
  if (!id) return undefined;
  return tabs.find((t) => t.id === id);
}

/** 按 `order` 升序（稳定排序），返回新数组；文档 normalize 后顺序通常已一致。 */
export function sortTabs(tabs: readonly VaultTab[]): VaultTab[] {
  return tabs
    .map((tab, index) => ({ tab, index }))
    .sort((a, b) => (Number(a.tab.order) || 0) - (Number(b.tab.order) || 0) || a.index - b.index)
    .map((x) => x.tab);
}

export function nextTabOrder(tabs: readonly VaultTab[]): number {
  let max = -1;
  for (const tab of tabs) {
    const n = Number(tab.order);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

/** 将 `tabs` 重新排为 0..n-1 的 order；原地修改（用于 reactive VaultDoc）。 */
export function reindexTabOrders(tabs: VaultTab[]): void {
  tabs.forEach((tab, index) => {
    tab.order = index;
  });
}

/**
 * 把 `id` 移到 `toIndex`（0-based，已按最终位置解释）；越界夹取。
 * 返回新数组并刷新 order；没有变化时返回 null。
 */
export function moveTabInArray(tabs: readonly VaultTab[], id: string, toIndex: number): VaultTab[] | null {
  const list = tabs.map((tab) => ({ ...tab }));
  const from = list.findIndex((t) => t.id === id);
  if (from < 0) return null;
  const target = Math.max(0, Math.min(list.length - 1, Math.trunc(toIndex)));
  if (target === from) return null;
  const [item] = list.splice(from, 1);
  list.splice(target, 0, item);
  reindexTabOrders(list);
  return list;
}

/** 删除标签页后的相邻页索引（删除前数组索引 -> 删除后应激活的索引）。 */
export function neighborIndexAfterDelete(fromIndex: number, countBefore: number): number {
  const remaining = countBefore - 1;
  if (remaining <= 0) return 0;
  return Math.min(fromIndex, remaining - 1);
}
