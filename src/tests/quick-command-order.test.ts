import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUICK_ORDER,
  DEFAULT_TOKENS,
  FORMATS,
  TEMPLATES,
  filterSlash,
  normalizeQuickOrder,
  quickCommands,
  slashItems,
} from '../src/editor/commands.ts';
import { DEFAULT_CONFIG, cloneConfig, normalizeConfig } from '../src/features/settings/index.ts';

const EXPECTED_DEFAULT = [
  'token:newline',
  'token:date',
  'token:url',
  'token:user',
  'token:pwd',
  'token:note',
  'token:divider',
  'tpl:ai',
  'fmt:b',
  'fmt:i',
  'fmt:s',
];

describe('quick command order', () => {
  it('default order covers every token, template and format', () => {
    expect(DEFAULT_QUICK_ORDER).toEqual(EXPECTED_DEFAULT);
    expect(DEFAULT_QUICK_ORDER).toHaveLength(DEFAULT_TOKENS.length + TEMPLATES.length + FORMATS.length);
  });

  it('normalizeQuickOrder keeps a custom prefix and appends missing commands', () => {
    const order = normalizeQuickOrder(['fmt:b', 'unknown', 'token:date', 42, 'fmt:b']);
    expect(order.slice(0, 2)).toEqual(['fmt:b', 'token:date']);
    expect(order).toHaveLength(EXPECTED_DEFAULT.length);
    expect(new Set(order).size).toBe(order.length);
    expect(order.slice(2)).toEqual(
      EXPECTED_DEFAULT.filter((id) => id !== 'fmt:b' && id !== 'token:date'),
    );
  });

  it('normalizeQuickOrder falls back to the default order for bad input', () => {
    expect(normalizeQuickOrder(undefined)).toEqual(EXPECTED_DEFAULT);
    expect(normalizeQuickOrder(null)).toEqual(EXPECTED_DEFAULT);
    expect(normalizeQuickOrder('fmt:b')).toEqual(EXPECTED_DEFAULT);
    expect(normalizeQuickOrder(['unknown'])).toEqual(EXPECTED_DEFAULT);
    const sparse = normalizeQuickOrder([]);
    expect(sparse).toEqual(EXPECTED_DEFAULT);
    expect(sparse).not.toBe(DEFAULT_QUICK_ORDER);
  });

  it('quickCommands resolves ordered items back to their definitions', () => {
    const items = quickCommands(['fmt:s', 'token:divider', 'tpl:ai']);
    expect(items.slice(0, 3).map((it) => it.id)).toEqual(['fmt:s', 'token:divider', 'tpl:ai']);
    expect(items[0].kind).toBe('format');
    expect(items[1].kind).toBe('token');
    if (items[1].kind === 'token') expect(items[1].token.name).toBe('分隔线');
    expect(items[2].kind).toBe('template');
    if (items[2].kind === 'template') expect(items[2].template.id).toBe('ai');
    expect(items).toHaveLength(EXPECTED_DEFAULT.length);
    expect(quickCommands().map((it) => it.id)).toEqual(EXPECTED_DEFAULT);
  });

  it('slash menu follows the latest quick command order', () => {
    const order = ['token:divider', 'fmt:i', 'token:date', 'tpl:ai', 'fmt:s', 'fmt:b'];
    const key = (item: ReturnType<typeof slashItems>[number]) => (item.type === 'fmt' ? item.k : item.id);
    expect(slashItems(order).slice(0, 6).map(key)).toEqual(['divider', 'i', 'date', 'ai', 's', 'b']);
    expect(filterSlash('', order).slice(0, 6).map(key)).toEqual(['divider', 'i', 'date', 'ai', 's', 'b']);
    expect(filterSlash('', order)).toHaveLength(EXPECTED_DEFAULT.length);
  });

  it('config normalization and cloning isolate quickOrder', () => {
    expect(DEFAULT_CONFIG.quickOrder).toEqual(EXPECTED_DEFAULT);
    const normalized = normalizeConfig({
      ...DEFAULT_CONFIG,
      quickOrder: ['token:note', 'bad', 'token:note', 'fmt:i'],
    });
    expect(normalized.quickOrder.slice(0, 2)).toEqual(['token:note', 'fmt:i']);
    expect(normalized.quickOrder).toHaveLength(EXPECTED_DEFAULT.length);

    const cloned = cloneConfig(DEFAULT_CONFIG);
    cloned.quickOrder.reverse();
    expect(DEFAULT_CONFIG.quickOrder).toEqual(EXPECTED_DEFAULT);
  });
});
