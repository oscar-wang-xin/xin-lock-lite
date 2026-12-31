import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createEmptyLine,
  createVaultTab,
  moveTabInArray,
  neighborIndexAfterDelete,
  nextTabOrder,
  normalizeTabName,
  sortTabs,
  TAB_NAME_MAX,
} from '../src/features/tabs/model.ts';
import {
  nextMatchingTabId,
  searchHitsInText,
  searchState,
  searchVaultTabs,
} from '../src/features/search/store.ts';
import {
  addTab,
  clearOldLines,
  clearSearch,
  computeDocStats,
  deleteTab,
  getActiveTabId,
  getDoc,
  getTabList,
  moveTab,
  moveTabBy,
  renameTab,
  searchNext,
  searchPrev,
  setDoc,
  setSearchQuery,
  switchTab,
} from '../src/editor/session.ts';
import { createSampleDoc } from '../src/editor/doc.ts';

function text(id: string, value: string, old = false) {
  return { id, kind: 'text' as const, text: value, ...(old ? { old: true } : {}) };
}

function makeDoc() {
  return {
    schema: 1,
    activeTabId: 'b',
    updatedAt: '2026-12-28T00:00:00Z',
    customQuick: [],
    tabs: [
      { id: 'a', name: '购物', order: 0, lines: [text('a1', '京东 购物'), text('a2', '旧账号：京东', true), { id: 'ad', kind: 'divider' as const }, text('a3', 'XiaoMan_88')] },
      { id: 'b', name: '服务器', order: 1, lines: [text('b1', '密码：Abc123!@#'), text('b2', '密码：123456'), text('b3', '备用码：abc123!')] },
      { id: 'c', name: '邮箱', order: 2, lines: [text('c1', 'XIAOMAN@example.com'), text('c2', '另一个京东')] },
    ],
  };
}

beforeEach(() => {
  setDoc(createSampleDoc(), { clean: true, emit: false });
  clearSearch();
});

afterEach(() => {
  setDoc(createSampleDoc(), { clean: true, emit: false });
  clearSearch();
});

describe('W3a tabs model', () => {
  it('normalizes tab names: trim, max 16 chars, empty rejected', () => {
    expect(TAB_NAME_MAX).toBe(16);
    expect(normalizeTabName('  银行卡  ')).toBe('银行卡');
    expect(normalizeTabName('一二三四五六七八九十一二三四五六七八')).toHaveLength(16);
    expect(normalizeTabName('   ')).toBeNull();
    expect(normalizeTabName(null)).toBeNull();
  });

  it('creates an empty tab with one text line', () => {
    const tab = createVaultTab('邮箱', { id: 't1', order: 3, now: '2026-12-28T01:02:03Z' });
    expect(tab).toMatchObject({ id: 't1', name: '邮箱', order: 3 });
    expect(tab.lines).toHaveLength(1);
    expect(tab.lines[0]).toMatchObject({ kind: 'text', text: '', createdAt: '2026-12-28T01:02:03Z' });
    expect(createVaultTab('   ').name).toBe('我的密码');
  });

  it('sorts by order, computes next order, moves and reindexes', () => {
    const tabs = [
      { id: 'x', name: 'X', order: 5, lines: [] },
      { id: 'y', name: 'Y', order: 2, lines: [] },
      { id: 'z', name: 'Z', order: 2, lines: [] },
    ];
    expect(sortTabs(tabs).map((t) => t.id)).toEqual(['y', 'z', 'x']);
    expect(nextTabOrder(tabs)).toBe(6);
    expect(nextTabOrder([])).toBe(0);
    const ordered = [tabs[1], tabs[2], tabs[0]];
    const moved = moveTabInArray(ordered, 'x', 0);
    expect(moved?.map((t) => t.id)).toEqual(['x', 'y', 'z']);
    expect(moved?.map((t) => t.order)).toEqual([0, 1, 2]);
    const clamped = moveTabInArray(ordered, 'y', 99);
    expect(clamped?.map((t) => t.id)).toEqual(['z', 'x', 'y']);
    expect(moveTabInArray(ordered, 'x', 2)).toBeNull();
    expect(moveTabInArray(ordered, 'missing', 0)).toBeNull();
    expect(neighborIndexAfterDelete(0, 3)).toBe(0);
    expect(neighborIndexAfterDelete(2, 3)).toBe(1);
    expect(neighborIndexAfterDelete(0, 1)).toBe(0);
  });
});

describe('W3b search engine (pure)', () => {
  it('searches all tabs, includes old lines, excludes dividers, case-insensitive', () => {
    const doc = makeDoc();
    const res = searchVaultTabs(doc.tabs, '京东');
    expect(res.total).toBe(3);
    expect(res.tabsWith).toBe(2);
    expect(res.perTab).toEqual({ a: 2, b: 0, c: 1 });
    expect(res.matchesByTab.a.map((m) => m.line)).toEqual([0, 1]);
    const lower = searchVaultTabs(doc.tabs, 'xiaoman');
    expect(lower.total).toBe(2);
    expect(lower.perTab).toEqual({ a: 1, b: 0, c: 1 });
    expect(searchVaultTabs(doc.tabs, '---').total).toBe(0);
    expect(searchVaultTabs(doc.tabs, '密码：').total).toBe(2);
  });

  it('matches literally, non-overlapping, and empty query yields zero', () => {
    expect(searchHitsInText('.*+?()[]\\#：', '.*+?')).toEqual([{ s: 0, e: 4 }]);
    expect(searchHitsInText('aaaa', 'aa')).toEqual([
      { s: 0, e: 2 },
      { s: 2, e: 4 },
    ]);
    expect(searchHitsInText('abc', '')).toEqual([]);
    // U+0130 lowercases to two code units; offsets must still refer to the original string.
    expect(searchHitsInText('aİb', 'b')).toEqual([{ s: 2, e: 3 }]);
    expect(searchHitsInText('aİb', 'İ')).toEqual([{ s: 1, e: 2 }]);
    expect(searchHitsInText('İ', 'i')).toEqual([{ s: 0, e: 1 }]);
    expect(searchVaultTabs(makeDoc().tabs, '').total).toBe(0);
  });

  it('finds next/previous matching tab with wrap-around', () => {
    const doc = makeDoc();
    const res = searchVaultTabs(doc.tabs, '京东');
    expect(nextMatchingTabId(doc.tabs, res.matchesByTab, 'b', 1)).toBe('c');
    expect(nextMatchingTabId(doc.tabs, res.matchesByTab, 'c', 1)).toBe('a');
    expect(nextMatchingTabId(doc.tabs, res.matchesByTab, 'a', -1)).toBe('c');
    expect(nextMatchingTabId(doc.tabs, res.matchesByTab, 'c', -1)).toBe('a');
  });
});

describe('W3a session tabs', () => {
  it('lists tabs in order and switches active tab with fresh stats', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    expect(getTabList().map((t) => [t.id, t.name, t.order, t.active])).toEqual([
      ['a', '购物', 0, false],
      ['b', '服务器', 1, true],
      ['c', '邮箱', 2, false],
    ]);
    expect(getActiveTabId()).toBe('b');
    expect(computeDocStats(getDoc().tabs[1].lines).total).toBe(2);

    expect(switchTab('c')).toBe(true);
    expect(getActiveTabId()).toBe('c');
    expect(getDoc().activeTabId).toBe('c');
    expect(getTabList().find((t) => t.active)?.id).toBe('c');
    expect(getDoc().tabs.find((t) => t.id === 'c')?.lines[0].text).toBe('XIAOMAN@example.com');
    expect(switchTab('c')).toBe(false);
    expect(switchTab('missing')).toBe(false);
  });

  it('adds a localized blank tab, clears search, and activates it at the end', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    setSearchQuery('京东');
    const id = addTab();
    expect(id).toBeTruthy();
    expect(getActiveTabId()).toBe(id);
    expect(searchState.query).toBe('');
    expect(searchState.total).toBe(0);
    const tabs = getDoc().tabs;
    expect(tabs).toHaveLength(4);
    expect(tabs[3].id).toBe(id);
    expect(tabs[3].name).toBe('我的密码');
    expect(tabs[3].order).toBe(3);
    expect(tabs[3].lines).toEqual([expect.objectContaining({ kind: 'text', text: '' })]);
  });

  it('renames tabs: trim + max 16 + empty revert + duplicate allowed', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    expect(renameTab('b', '  新名字  ')).toBe(true);
    expect(getDoc().tabs.find((t) => t.id === 'b')?.name).toBe('新名字');
    expect(renameTab('b', '   ')).toBe(false);
    expect(getDoc().tabs.find((t) => t.id === 'b')?.name).toBe('新名字');
    expect(renameTab('b', '新名字')).toBe(false);
    expect(renameTab('b', '一二三四五六七八九十一二三四五六七八')).toBe(true);
    expect(getDoc().tabs.find((t) => t.id === 'b')?.name).toHaveLength(16);
    expect(renameTab('c', '新名字')).toBe(true);
    expect(getDoc().tabs.find((t) => t.id === 'c')?.name).toBe('新名字');
    expect(getDoc().tabs.find((t) => t.id === 'b')?.name).toHaveLength(16);
  });

  it('moves tabs by absolute index / delta and preserves active tab', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    expect(moveTabBy('a', 1)).toBe(true);
    expect(getDoc().tabs.map((t) => t.id)).toEqual(['b', 'a', 'c']);
    expect(getDoc().tabs.map((t) => t.order)).toEqual([0, 1, 2]);
    expect(getActiveTabId()).toBe('b');
    expect(moveTab('c', 0)).toBe(true);
    expect(getDoc().tabs.map((t) => t.id)).toEqual(['c', 'b', 'a']);
    expect(moveTab('c', 0)).toBe(false);
    expect(moveTabBy('c', -1)).toBe(false);
    expect(moveTab('missing', 1)).toBe(false);
  });

  it('deletes active/non-active/last tab and switches to a neighbor', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    // non-active delete keeps active
    expect(deleteTab('a')).toBe(true);
    expect(getDoc().tabs.map((t) => t.id)).toEqual(['b', 'c']);
    expect(getDoc().tabs.map((t) => t.order)).toEqual([0, 1]);
    expect(getActiveTabId()).toBe('b');
    // active delete picks adjacent tab
    expect(deleteTab('b')).toBe(true);
    expect(getActiveTabId()).toBe('c');
    expect(getDoc().activeTabId).toBe('c');
    expect(getDoc().tabs).toHaveLength(1);
    // last delete creates a blank tab
    expect(deleteTab('c')).toBe(true);
    const tabs = getDoc().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].name).toBe('我的密码');
    expect(getActiveTabId()).toBe(tabs[0].id);
    expect(tabs[0].lines).toEqual([expect.objectContaining({ kind: 'text', text: '' })]);
    expect(deleteTab('missing')).toBe(false);
  });

  it('clears old lines only, preserves other lines, and replaces with blank when all are old', () => {
    setDoc(
      {
        schema: 1,
        activeTabId: 't',
        updatedAt: '2026-12-28T00:00:00Z',
        customQuick: [],
        tabs: [
          {
            id: 't',
            name: '页',
            order: 0,
            lines: [text('1', '账号：a', true), text('2', '账号：b'), { id: '3', kind: 'divider' }, text('4', '密码：c', true)],
          },
        ],
      },
      { clean: true, emit: false },
    );
    expect(clearOldLines('t')).toBe(2);
    expect(getDoc().tabs[0].lines.map((l) => [l.kind, l.text, l.old])).toEqual([
      ['text', '账号：b', undefined],
      ['divider', undefined, undefined],
    ]);
    expect(getDoc().tabs[0].lines[0].id).toBe('2');
    expect(clearOldLines('t')).toBe(0);

    setDoc(
      {
        schema: 1,
        activeTabId: 't',
        updatedAt: '2026-12-28T00:00:00Z',
        customQuick: [],
        tabs: [{ id: 't', name: '页', order: 0, lines: [text('1', 'x', true)] }],
      },
      { clean: true, emit: false },
    );
    expect(clearOldLines('t')).toBe(1);
    expect(getDoc().tabs[0].lines).toHaveLength(1);
    expect(getDoc().tabs[0].lines[0]).toMatchObject({ kind: 'text', text: '' });
  });
});

describe('W3b session global search', () => {
  it('computes global counts and steps within a tab then across tabs', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    setSearchQuery('京东');
    expect(searchState.total).toBe(3);
    expect(searchState.tabsWith).toBe(2);
    expect(searchState.perTab).toEqual({ a: 2, b: 0, c: 1 });
    // active tab b has no hits yet -> next jumps to c (first tab after b with hits)
    expect(searchState.hitTabId).toBeNull();
    expect(searchNext()).toBe(true);
    expect(getActiveTabId()).toBe('c');
    expect(searchState.hitTabId).toBe('c');
    expect(searchState.hitIndex).toBe(0);
    // next from c wraps to a, first hit
    expect(searchNext()).toBe(true);
    expect(getActiveTabId()).toBe('a');
    expect(searchState.hitIndex).toBe(0);
    // next within a -> hit 2
    expect(searchNext()).toBe(true);
    expect(getActiveTabId()).toBe('a');
    expect(searchState.hitIndex).toBe(1);
    // next leaves a -> c
    expect(searchNext()).toBe(true);
    expect(getActiveTabId()).toBe('c');
    expect(searchState.hitIndex).toBe(0);
    // prev from c -> a last hit
    expect(searchPrev()).toBe(true);
    expect(getActiveTabId()).toBe('a');
    expect(searchState.hitIndex).toBe(1);
  });

  it('keeps query when switching tabs and clears cleanly', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    setSearchQuery('京东');
    expect(switchTab('a')).toBe(true);
    expect(searchState.query).toBe('京东');
    expect(searchState.hitTabId).toBe('a');
    expect(searchState.hitIndex).toBe(0);
    expect(switchTab('b')).toBe(true);
    expect(searchState.query).toBe('京东');
    expect(searchState.hitTabId).toBeNull();
    expect(searchState.total).toBe(3);
    clearSearch();
    expect(searchState).toMatchObject({ query: '', total: 0, tabsWith: 0, hitTabId: null, hitIndex: -1 });
  });

  it('updates counts when tabs change / doc replaced and clears on addTab', () => {
    setDoc(makeDoc(), { clean: true, emit: false });
    setSearchQuery('京东');
    expect(deleteTab('c')).toBe(true);
    expect(searchState.total).toBe(2);
    expect(searchState.tabsWith).toBe(1);
    expect(getActiveTabId()).toBe('b');
    setDoc(makeDoc(), { clean: true, emit: false });
    expect(searchState.query).toBe('');
    expect(searchState.total).toBe(0);
  });
});

describe('W3c password format stats', () => {
  it('classifies current tab un-old password lines only, excluding empty/non-password/divider', () => {
    const stats = computeDocStats([
      text('1', '密码：Abc123!@#'),
      text('2', '密码：Abc123'),
      text('3', '密码：123456'),
      text('4', '密码：abcdef'),
      text('5', '密码：密码@'),
      text('6', '密码：'),
      text('7', '密码：a1!', true),
      text('8', '备用码：Abc123!'),
      { id: '9', kind: 'divider' },
    ]);
    expect(stats.total).toBe(5);
    expect(stats.parts).toEqual([
      { label: '字母+数字+符号', count: 1 },
      { label: '字母+数字', count: 1 },
      { label: '纯数字', count: 1 },
      { label: '纯字母', count: 1 },
      { label: '其他', count: 1 },
    ]);
    expect(stats.textLines).toBe(8);
    expect(createEmptyLine('2026-12-28T00:00:00Z')).toMatchObject({ kind: 'text', text: '' });
  });
});
