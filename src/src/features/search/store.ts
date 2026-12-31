/**
 * 全局搜索：跨全部标签页的字面量、大小写不敏感匹配与计数。
 * 纯计算部分与 Vue 解耦；reactive `searchState` 由会话层刷新，SearchBar / TabStrip 读取。
 */
import { reactive } from 'vue';
import type { VaultTab } from '../../editor/doc.ts';
import type { SearchMatch } from '../../editor/model.ts';

export interface SearchComputation {
  /** tabId -> 命中次数 */
  perTab: Record<string, number>;
  /** tabId -> 命中位置（行索引 / 起止列，模型坐标） */
  matchesByTab: Record<string, SearchMatch[]>;
  total: number;
  tabsWith: number;
}

export interface SearchState {
  query: string;
  perTab: Record<string, number>;
  total: number;
  tabsWith: number;
  /** 当前命中所在标签页；无命中时为 null */
  hitTabId: string | null;
  /** 当前命中在该标签页内的序号（0-based，-1 表示无） */
  hitIndex: number;
}

export const searchState = reactive<SearchState>({
  query: '',
  perTab: {},
  total: 0,
  tabsWith: 0,
  hitTabId: null,
  hitIndex: -1,
});

export function resetSearchState(): void {
  searchState.query = '';
  searchState.perTab = {};
  searchState.total = 0;
  searchState.tabsWith = 0;
  searchState.hitTabId = null;
  searchState.hitIndex = -1;
}

/** 单行内全部字面量命中（大小写不敏感、非重叠，与编辑器高亮同一算法）。 */
export function searchHitsInText(text: string, query: string): Array<{ s: number; e: number }> {
  const rawQuery = String(query ?? '');
  const q = rawQuery.toLowerCase();
  const out: Array<{ s: number; e: number }> = [];
  if (!q) return out;
  let low = text.toLowerCase();
  // Lowercasing can change length (e.g. U+0130), so offsets need a map back to the original text.
  let map: number[] | null = null;
  if (low.length !== text.length) {
    low = '';
    map = [];
    let offset = 0;
    for (const ch of text) {
      const lc = ch.toLowerCase();
      low += lc;
      for (let k = 0; k < lc.length; k++) map.push(offset);
      offset += ch.length;
    }
  }
  let from = 0;
  while (from <= low.length - q.length) {
    const j = low.indexOf(q, from);
    if (j < 0) break;
    if (map) {
      out.push({ s: map[j], e: map[j + q.length - 1] + 1 });
    } else {
      out.push({ s: j, e: j + q.length });
    }
    from = j + q.length;
  }
  return out;
}

/**
 * 跨标签页搜索：只搜 text 行（含划线旧行，不含分隔线），大小写不敏感，特殊字符按字面。
 * `tabs` 应按显示顺序传入（按显示顺序）。
 */
// 按标签页行数组引用缓存命中结果（query + 数组引用不变即复用）；
// docState 每次编辑只为当前标签页替换新数组，其他标签页无需每键重扫。
const tabMatchesCache = new WeakMap<object, { query: string; matches: SearchMatch[] }>();

function matchesForTab(lines: VaultTab['lines'], q: string): SearchMatch[] {
  const key = lines as unknown as object;
  const hit = tabMatchesCache.get(key);
  if (hit && hit.query === q) return hit.matches;
  const matches: SearchMatch[] = [];
  if (q) {
    lines.forEach((line, lineIndex) => {
      if (line.kind !== 'text') return;
      for (const m of searchHitsInText(line.text ?? '', q)) {
        matches.push({ line: lineIndex, s: m.s, e: m.e });
      }
    });
  }
  tabMatchesCache.set(key, { query: q, matches });
  return matches;
}

export function searchVaultTabs(tabs: readonly VaultTab[], query: string): SearchComputation {
  const q = String(query ?? '').toLowerCase();
  const perTab: Record<string, number> = {};
  const matchesByTab: Record<string, SearchMatch[]> = {};
  let total = 0;
  let tabsWith = 0;
  for (const tab of tabs) {
    const matches = matchesForTab(tab.lines, q);
    matchesByTab[tab.id] = matches;
    perTab[tab.id] = matches.length;
    if (matches.length > 0) {
      total += matches.length;
      tabsWith += 1;
    }
  }
  return { perTab, matchesByTab, total, tabsWith };
}

/** 在按显示顺序排列的标签页中，寻找相对 `fromTabId` 的下/上一个有命中标签页（首尾循环）。 */
export function nextMatchingTabId(
  tabs: readonly VaultTab[],
  matchesByTab: Record<string, SearchMatch[]>,
  fromTabId: string | null,
  dir: 1 | -1,
): string | null {
  const ids = tabs.map((t) => t.id);
  if (!ids.length) return null;
  let start = fromTabId ? ids.indexOf(fromTabId) : -1;
  if (start < 0) start = dir > 0 ? -1 : ids.length;
  for (let step = 1; step <= ids.length; step += 1) {
    const idx = (start + dir * step + ids.length * 1000) % ids.length;
    const id = ids[idx];
    if ((matchesByTab[id]?.length ?? 0) > 0) return id;
  }
  return null;
}
