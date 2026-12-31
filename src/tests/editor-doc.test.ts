import { describe, expect, it } from 'vitest';
import {
  VAULT_SCHEMA,
  activeTabOf,
  createSampleDoc,
  linesFromVault,
  linesToVault,
  normalizeVaultDoc,
  serializeVaultDoc,
  serializeVaultLine,
  serializeVaultTab,
  utcSeconds,
  type VaultDoc,
  type VaultLine,
} from '../src/editor/doc';

describe('W2 文档层 · VaultDoc 形状与 D-043 无损 round-trip', () => {
  it('styles 往返：顺序 / 区间一致；空 styles 不输出', () => {
    const raw = {
      schema: 1,
      tabs: [
        {
          id: 't1',
          name: '标签一',
          order: 0,
          lines: [
            {
              id: 'l1',
              kind: 'text',
              text: 'abcdef',
              createdAt: '2026-12-28T00:00:00Z',
              styles: [
                { s: 0, e: 2, k: 'b' },
                { s: 2, e: 4, k: 'i' },
                { s: 4, e: 6, k: 's' },
                { s: 1, e: 5, k: 'b' },
              ],
            },
            { id: 'l2', kind: 'text', text: 'plain', createdAt: '2026-12-28T00:00:00Z', styles: [] },
            { id: 'l3', kind: 'divider', createdAt: '2026-12-28T00:00:00Z' },
          ],
        },
      ],
      activeTabId: 't1',
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: [],
    };
    const doc = normalizeVaultDoc(raw);
    expect(doc.schema).toBe(VAULT_SCHEMA);
    expect(doc.tabs[0].lines[0].styles).toEqual(raw.tabs[0].lines[0].styles);
    expect(doc.tabs[0].lines[1].styles).toBeUndefined();
    expect(doc.tabs[0].lines[2].text).toBeUndefined();

    const out = serializeVaultDoc(doc);
    const expected = {
      ...raw,
      tabs: [
        {
          ...raw.tabs[0],
          lines: [
            raw.tabs[0].lines[0],
            { id: 'l2', kind: 'text', text: 'plain', createdAt: '2026-12-28T00:00:00Z' },
            { id: 'l3', kind: 'divider', createdAt: '2026-12-28T00:00:00Z' },
          ],
        },
      ],
    };
    expect(out).toEqual(expected);
    expect('styles' in (out.tabs[0].lines[1] as unknown as Record<string, unknown>)).toBe(false);
    expect('text' in (out.tabs[0].lines[2] as unknown as Record<string, unknown>)).toBe(false);
  });

  it('未知字段透传：doc / tab / line / style 四级原样保留，二次 round-trip 稳定', () => {
    const raw = {
      schema: 1,
      tabs: [
        {
          id: 't1',
          name: '标签一',
          order: 0,
          futureTabKey: { nested: [1, 2, 3] },
          lines: [
            {
              id: 'l1',
              kind: 'text',
              text: 'hello world',
              createdAt: '2026-12-28T00:00:00Z',
              futureLineKey: 'keep-me',
              styles: [
                { s: 0, e: 5, k: 'b', futureStyleKey: 'style-extra' },
                { s: 6, e: 11, k: 'highlight', futureStyleKey: 7 },
              ],
            },
            { id: 'l2', kind: 'divider', futureDividerKey: true },
          ],
        },
      ],
      activeTabId: 't1',
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: [{ id: 'c_1', name: '邮箱', insert: '邮箱：' }],
      futureDocKey: { a: 1, b: 'two' },
    };
    const doc = normalizeVaultDoc(raw);
    expect(doc.extra).toEqual({ futureDocKey: { a: 1, b: 'two' } });
    expect(doc.tabs[0].extra).toEqual({ futureTabKey: { nested: [1, 2, 3] } });
    expect(doc.tabs[0].lines[0].extra).toEqual({ futureLineKey: 'keep-me' });
    expect(doc.tabs[0].lines[0].styles?.[0]).toEqual({ s: 0, e: 5, k: 'b', extra: { futureStyleKey: 'style-extra' } });
    expect(doc.tabs[0].lines[0].styles?.[1]).toEqual({ s: 6, e: 11, k: 'highlight', extra: { futureStyleKey: 7 } });
    expect(doc.tabs[0].lines[1].extra).toEqual({ futureDividerKey: true });

    const out = serializeVaultDoc(doc);
    expect(out).toEqual(raw);
    expect(serializeVaultDoc(normalizeVaultDoc(JSON.parse(JSON.stringify(out))))).toEqual(raw);
  });

  it('未知字段与已知键冲突：同级已知键优先且不重复；跨级同名未知键不误删', () => {
    // 同级冲突：extra 里伪装已知键，序列化时必须由已知键值覆盖且只出现一次
    const line: VaultLine = {
      id: 'l1',
      kind: 'text',
      text: 'real',
      createdAt: '2026-12-28T00:00:00Z',
      extra: { id: 'fake', text: 'fake', createdAt: 'fake', futureLineKey: 'ok' },
    };
    const outLine = serializeVaultLine(line);
    expect(outLine.id).toBe('l1');
    expect(outLine.text).toBe('real');
    expect(outLine.createdAt).toBe('2026-12-28T00:00:00Z');
    expect(outLine.futureLineKey).toBe('ok');
    expect(Object.keys(outLine).filter((k) => k === 'id')).toHaveLength(1);

    // 跨级同名：line 的未知键 `name`、tab 的未知键 `schema`、doc 的未知键 `order` 都不得被误丢
    const doc: VaultDoc = {
      schema: 1,
      tabs: [
        {
          id: 't1',
          name: 'T',
          order: 0,
          lines: [{ id: 'l1', kind: 'text', text: 'x', extra: { name: 'line-own-name' } }],
          extra: { schema: 'tab-own-schema' },
        },
      ],
      activeTabId: 't1',
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: [],
      extra: { order: 'doc-own-order' },
    };
    const outDoc = serializeVaultDoc(doc) as unknown as Record<string, any>;
    expect(outDoc.order).toBe('doc-own-order');
    expect(outDoc.tabs[0].schema).toBe('tab-own-schema');
    expect(outDoc.tabs[0].lines[0].name).toBe('line-own-name');
    expect(outDoc.tabs[0].name).toBe('T');
    expect(outDoc.schema).toBe(1);
  });

  it('customQuick 往返保留；空文档 / 默认字段不产生多余键（id 空 / old=false / extra 空）', () => {
    const custom = [
      { id: 'c_a', name: '邮箱', insert: '邮箱：' },
      { id: 'c_b', name: '日期2', insert: 'date' },
    ];
    const doc = normalizeVaultDoc({
      schema: 1,
      tabs: [{ id: 't1', name: 'T', order: 0, lines: [{ id: 'l1', kind: 'text', text: 'x' }] }],
      activeTabId: 't1',
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: custom,
    });
    const out = serializeVaultDoc(doc);
    expect(out.customQuick).toEqual(custom);

    // 直接序列化带空 id / old=false / 未知空值的行：不产生多余键
    const bare = serializeVaultLine({ id: '', kind: 'text', text: '', old: false } as VaultLine);
    expect(bare).toEqual({ kind: 'text', text: '' });
    expect('id' in bare).toBe(false);
    expect('old' in bare).toBe(false);

    // normalize：old=false / styles=[] / extra={} 均不保留
    const normLine = normalizeVaultDoc({
      schema: 1,
      tabs: [
        {
          id: 't1',
          name: 'T',
          order: 0,
          lines: [{ id: 'l1', kind: 'text', text: 'abc', styles: [], old: false, extra: {} }],
        },
      ],
      activeTabId: 't1',
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: [],
    });
    expect(normLine.tabs[0].lines[0]).toEqual({ id: 'l1', kind: 'text', text: 'abc' });

    // 空文档回归
    const empty = serializeVaultDoc(normalizeVaultDoc({}));
    expect(empty).toMatchObject({
      schema: 1,
      tabs: [],
      activeTabId: null,
      customQuick: [],
    });
    expect(typeof empty.updatedAt).toBe('string');
    expect(empty.updatedAt).toBe(utcSeconds(new Date(empty.updatedAt)));
    expect('extra' in empty).toBe(false);

    // serializeVaultTab：空 id 不输出
    const bareTab = serializeVaultTab({ id: '', name: 'N', order: 2, lines: [] });
    expect(bareTab).toEqual({ name: 'N', order: 2, lines: [] });
  });

  it('activeTabId null 与 schema 1 保留；示例文档 round-trip 稳定', () => {
    const doc = normalizeVaultDoc({
      schema: 1,
      tabs: [
        { id: 't1', name: 'T1', order: 1, lines: [{ id: 'l1', kind: 'text', text: 'a' }] },
        { id: 't2', name: 'T2', order: 0, lines: [{ id: 'l2', kind: 'text', text: 'b' }] },
      ],
      activeTabId: null,
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: [],
    });
    expect(doc.schema).toBe(1);
    expect(doc.activeTabId).toBeNull();
    expect(doc.tabs.map((t) => t.id)).toEqual(['t2', 't1']); // 按 order 排序
    expect(activeTabOf(doc)?.id).toBe('t2');
    const out = serializeVaultDoc(doc);
    expect(out.schema).toBe(1);
    expect(out.activeTabId).toBeNull();
    expect(out.tabs.map((t) => t.name)).toEqual(['T2', 'T1']);

    const ts = new Date(2026, 11, 28);
    const sample = serializeVaultDoc(normalizeVaultDoc(createSampleDoc(ts)));
    expect(sample.schema).toBe(1);
    expect(sample.tabs[0].lines.length).toBeGreaterThan(10);
    expect(serializeVaultDoc(normalizeVaultDoc(JSON.parse(JSON.stringify(sample))))).toEqual(sample);
  });

  it('未知 k 样式区间解析不丢；经模型往返：文本未改保留，文本改动后丢弃未知 k', () => {
    const prev: VaultLine[] = [
      {
        id: 'l1',
        kind: 'text',
        text: 'hello',
        createdAt: '2026-12-28T00:00:00Z',
        styles: [
          { s: 0, e: 5, k: 'b' },
          { s: 0, e: 3, k: 'future', extra: { flag: 1 } },
        ],
        extra: { keep: 'yes' },
      },
    ];
    const model = linesFromVault(prev);
    expect(model[0].styles).toEqual([{ s: 0, e: 5, k: 'b' }]);
    const back = linesToVault(model, prev, '2026-12-28T00:00:00Z');
    expect(back[0].styles).toEqual([
      { s: 0, e: 5, k: 'b' },
      { s: 0, e: 3, k: 'future', extra: { flag: 1 } },
    ]);
    expect(back[0].extra).toEqual({ keep: 'yes' });

    model[0].text = 'hello!';
    const edited = linesToVault(model, prev, '2026-12-28T00:00:00Z');
    expect(edited[0].styles).toEqual([{ s: 0, e: 5, k: 'b' }]);
    expect(edited[0].extra).toEqual({ keep: 'yes' });
  });

  it('customQuick 任意结构往返保留：条目未知键 / 非定制 JSON 形状 / 混合数组均不改写', () => {
    const withExtras = [
      { id: 'c_1', name: '邮箱', insert: '邮箱：' },
      { id: 'c_2', name: '电话', insert: '电话：', futureQuickKey: { pinned: true } },
    ];
    const doc1 = normalizeVaultDoc({
      schema: 1,
      tabs: [],
      activeTabId: null,
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: withExtras,
    } as never);
    expect(doc1.customQuick).toEqual(withExtras);
    expect(serializeVaultDoc(doc1).customQuick).toEqual(withExtras);

    const arbitrary = {
      version: 2,
      groups: [{ id: 'g1', items: [1, 'x', { deep: true, list: [null, false] }] }],
    };
    const doc2 = normalizeVaultDoc({
      schema: 1,
      tabs: [],
      activeTabId: null,
      updatedAt: '2026-12-28T00:00:00Z',
      customQuick: arbitrary,
    } as never);
    expect(doc2.customQuick).toEqual(arbitrary);
    expect(serializeVaultDoc(doc2).customQuick).toEqual(arbitrary);
    expect(serializeVaultDoc(normalizeVaultDoc(JSON.parse(JSON.stringify(serializeVaultDoc(doc2))))).customQuick).toEqual(arbitrary);

    const mixed = ['raw', 42, null, { id: 'c_x', name: 'X', insert: 'X：', keep: [1, 2] }];
    const doc3 = normalizeVaultDoc({ customQuick: mixed } as never);
    expect(serializeVaultDoc(doc3).customQuick).toEqual(mixed);

    // 不别名调用方数据
    const input = { customQuick: [{ id: 'c_1', name: '邮箱', insert: '邮箱：', nested: { a: 1 } }] };
    const doc4 = normalizeVaultDoc(input as never);
    (input.customQuick[0].nested as { a: number }).a = 2;
    expect((doc4.customQuick as unknown as Array<{ nested: { a: number } }>)[0].nested.a).toBe(1);
  });
});
