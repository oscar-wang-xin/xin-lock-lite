import { describe, expect, it } from 'vitest';
import {
  UndoHistory,
  addMark,
  applyChangeToLines,
  cloneLines,
  deleteLineAt,
  dividerLine,
  docPosToLineCol,
  exportPlainText,
  insertDividerAtLines,
  insertTemplateLines,
  lineColToDocPos,
  linesToDocText,
  normalizeStyles,
  pasteTextAt,
  quickInsertTokenAt,
  rangeAllMark,
  removeMark,
  searchLines,
  serializeLines,
  splitLineAt,
  strikeAndContinue,
  textLine,
  toggleFormat,
  type Line,
} from '../src/editor/model';
import {
  DATE_LINE_RE,
  TEMPLATES,
  allTokens,
  filterSlash,
  formatPasswordStats,
  matchSlash,
  parseTag,
  passwordStats,
  slashItems,
  templateLines,
  tokenHint,
  tokenIcon,
  tokenInsertText,
  ymd,
} from '../src/editor/commands';
import {
  VAULT_SCHEMA,
  createSampleDoc,
  linesFromVault,
  linesToVault,
  normalizeVaultDoc,
  serializeVaultDoc,
} from '../src/editor/doc';
import { createConfigStore } from '../src/features/settings/store';

const docText = (lines: Line[]) => linesToDocText(lines);

describe('行内格式：normalize / add / remove / toggle', () => {
  it('同类型相邻 / 重叠合并，类型顺序 b→i→s', () => {
    const out = normalizeStyles([
      { s: 3, e: 5, k: 's' },
      { s: 0, e: 2, k: 'b' },
      { s: 2, e: 4, k: 'b' },
      { s: 1, e: 3, k: 'i' },
      { s: 5, e: 6, k: 'b' },
    ]);
    expect(out).toEqual([
      { s: 0, e: 4, k: 'b' },
      { s: 5, e: 6, k: 'b' },
      { s: 1, e: 3, k: 'i' },
      { s: 3, e: 5, k: 's' },
    ]);
  });

  it('有选区作用选区，无选区整行；再执行取消；不同格式可叠加', () => {
    const line = textLine('abcdef');
    expect(toggleFormat(line, 'b', 1, 4)).toEqual({ removed: false, changed: true });
    expect(line.styles).toEqual([{ s: 1, e: 4, k: 'b' }]);
    expect(rangeAllMark(line, 'b', 1, 4)).toBe(true);
    addMark(line, 'i', 2, 3);
    expect(line.styles).toEqual([
      { s: 1, e: 4, k: 'b' },
      { s: 2, e: 3, k: 'i' },
    ]);
    expect(toggleFormat(line, 'b', 1, 4).removed).toBe(true);
    expect(line.styles).toEqual([{ s: 2, e: 3, k: 'i' }]);
    removeMark(line, 'i', 2, 3);
    expect(line.styles).toBeUndefined();
  });

  it('删除中间区域会把样式分裂为两段', () => {
    const line = textLine('abcdefgh');
    addMark(line, 's', 1, 7);
    removeMark(line, 's', 3, 5);
    expect(line.styles).toEqual([
      { s: 1, e: 3, k: 's' },
      { s: 5, e: 7, k: 's' },
    ]);
  });
});

describe('偏移映射（applyChangeToLines）', () => {
  it('加粗段末尾续写延伸', () => {
    const lines = [textLine('abc')];
    addMark(lines[0], 'b', 0, 3);
    applyChangeToLines(lines, 3, 3, 'de');
    expect(lines[0].text).toBe('abcde');
    expect(lines[0].styles).toEqual([{ s: 0, e: 5, k: 'b' }]);
  });

  it('在加粗段开头前插入不延伸（新字不带格式）', () => {
    const lines = [textLine('abc')];
    addMark(lines[0], 'b', 0, 3);
    applyChangeToLines(lines, 0, 0, 'X');
    expect(lines[0].text).toBe('Xabc');
    expect(lines[0].styles).toEqual([{ s: 1, e: 4, k: 'b' }]);
  });

  it('在加粗段中间插入会延伸', () => {
    const lines = [textLine('abcd')];
    addMark(lines[0], 'b', 0, 4);
    applyChangeToLines(lines, 2, 2, 'XY');
    expect(lines[0].text).toBe('abXYcd');
    expect(lines[0].styles).toEqual([{ s: 0, e: 6, k: 'b' }]);
  });

  it('删除加粗段内字符收缩，删光消失', () => {
    const lines = [textLine('abcdef')];
    addMark(lines[0], 'i', 2, 5);
    applyChangeToLines(lines, 3, 4, '');
    expect(lines[0].text).toBe('abcef');
    expect(lines[0].styles).toEqual([{ s: 2, e: 4, k: 'i' }]);
    applyChangeToLines(lines, 2, 4, '');
    expect(lines[0].text).toBe('abf');
    expect(lines[0].styles).toBeUndefined();
  });

  it('用等长文本替换加粗段首字符：替换文本并入加粗', () => {
    const lines = [textLine('abc')];
    addMark(lines[0], 'b', 0, 3);
    applyChangeToLines(lines, 0, 1, 'Z');
    expect(lines[0].text).toBe('Zbc');
    expect(lines[0].styles).toEqual([{ s: 0, e: 3, k: 'b' }]);
  });

  it('删除换行合并两行：两行样式都保留并位移', () => {
    const lines = [textLine('ab'), textLine('cd')];
    addMark(lines[0], 'b', 0, 2);
    addMark(lines[1], 's', 1, 2);
    applyChangeToLines(lines, 2, 3, ''); // 删除换行
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toBe('abcd');
    expect(lines[0].styles).toEqual([
      { s: 0, e: 2, k: 'b' },
      { s: 3, e: 4, k: 's' },
    ]);
  });

  it('行中插入多行：样式只在原行范围延展', () => {
    const lines = [textLine('abcd')];
    addMark(lines[0], 'b', 1, 3);
    applyChangeToLines(lines, 2, 2, 'X\nY');
    expect(lines.map((l) => l.text)).toEqual(['abX', 'Ycd']);
 // 插入点位于加粗段内部：插入内容（含换行后紧邻部分）落在映射后的 [1,6) 内
    expect(lines[0].styles).toEqual([{ s: 1, e: 3, k: 'b' }]);
    expect(lines[1].styles).toEqual([{ s: 0, e: 2, k: 'b' }]);
  });

  it('docPosToLineCol / lineColToDocPos 往返（含分隔线）', () => {
    const lines = [textLine('hello'), dividerLine(), textLine('world')];
    expect(docText(lines)).toBe('hello\n---\nworld');
    expect(docPosToLineCol(lines, 6)).toEqual({ line: 1, col: 0 });
    expect(docPosToLineCol(lines, 10)).toEqual({ line: 2, col: 0 });
    expect(docPosToLineCol(lines, 15)).toEqual({ line: 2, col: 5 });
    expect(lineColToDocPos(lines, 2, 5)).toBe(15);
  });
});

describe('拆行（Enter）与 D-020', () => {
  it('前半保留原格式，后半不继承', () => {
    const lines = [textLine('abcdef')];
    addMark(lines[0], 'b', 0, 3);
    addMark(lines[0], 's', 3, 6);
    const res = splitLineAt(lines, 0, 4);
    expect(res?.cursor).toEqual({ line: 1, col: 0 });
    expect(lines.map((l) => l.text)).toEqual(['abcd', 'ef']);
    expect(lines[0].styles).toEqual([
      { s: 0, e: 3, k: 'b' },
      { s: 3, e: 4, k: 's' },
    ]);
    expect(lines[1].styles).toBeUndefined();
  });

  it('在格式段末尾 Enter：前半保留，后半无格式', () => {
    const lines = [textLine('abcdef')];
    addMark(lines[0], 'b', 0, 3);
    splitLineAt(lines, 0, 3);
    expect(lines[0].text).toBe('abc');
    expect(lines[0].styles).toEqual([{ s: 0, e: 3, k: 'b' }]);
    expect(lines[1].text).toBe('def');
    expect(lines[1].styles).toBeUndefined();
  });

  it('单独一行 --- 回车转分隔线并新起一行', () => {
    const lines = [textLine('---')];
    const res = splitLineAt(lines, 0, 0);
    expect(res?.convergedToDivider).toBe(true);
    expect(lines[0].kind).toBe('divider');
    expect(lines[1]).toEqual({ kind: 'text', text: '' });
  });

  it('abc--- 不转换', () => {
    const lines = [textLine('abc---')];
    splitLineAt(lines, 0, 6);
    expect(lines[0].kind).toBe('text');
    expect(lines[0].text).toBe('abc---');
  });

  it('旧行被拆行时旧标记留在前半行', () => {
    const lines = [{ kind: 'text', text: 'oldtext', old: true } as Line];
    splitLineAt(lines, 0, 3);
    expect(lines[0].old).toBe(true);
    expect(lines[1].old).toBeUndefined();
  });
});

describe('分隔线 / 划掉续行 / 快捷输入 / 模版 / 粘贴', () => {
  it('空行插入分隔线直接转换；非空行在其后插入', () => {
    const a = [textLine('')];
    expect(insertDividerAtLines(a, 0)).toEqual({ line: 1, col: 0 });
    expect(a.map((l) => l.kind)).toEqual(['divider', 'text']);
    const b = [textLine('hello')];
    expect(insertDividerAtLines(b, 0)).toEqual({ line: 2, col: 0 });
    expect(b.map((l) => l.kind)).toEqual(['text', 'divider', 'text']);
  });

  it('删除分隔线；删空后保留一行空文本', () => {
    const lines = [dividerLine()];
    deleteLineAt(lines, 0);
    expect(lines).toEqual([{ kind: 'text', text: '' }]);
  });

  it('划掉并续一行：旧行标记 + 同标签前缀新行；旧行不再响应；空行不划线', () => {
    const lines = [textLine('密码：OldPass'), textLine('hello')];
    const r = strikeAndContinue(lines, 0);
    expect(r.ok).toBe(true);
    expect(r.prefix).toBe('密码：');
    expect(r.message).toBe('已划掉旧行，续一行「密码：」');
    expect(lines[0].old).toBe(true);
    expect(lines[1]).toEqual({ kind: 'text', text: '密码：' });
    expect(lines[2].text).toBe('hello');
    expect(strikeAndContinue(lines, 0)).toMatchObject({ ok: false, message: '旧行已划线，不再重复划掉' });
    expect(strikeAndContinue([textLine('   ')], 0)).toMatchObject({ ok: false, message: '空行无需划线' });
    const plain = [textLine('2026-10-17 淘宝')];
    strikeAndContinue(plain, 0);
    expect(plain[1].text).toBe('');
    const tagless = [textLine('普通文本')];
    const rr = strikeAndContinue(tagless, 0);
    expect(rr.prefix).toBe('');
    expect(tagless.every((l) => !l.text.startsWith('：'))).toBe(true);
  });

  it('快捷插入：空行直接插入；光标前已有内容另起一行', () => {
    const lines = [textLine('')];
    const a = quickInsertTokenAt(lines, 0, 0, '网址：');
    expect(a?.insertedNewLine).toBe(false);
    expect(lines[0].text).toBe('网址：');
    expect(a?.cursor).toEqual({ line: 0, col: 3 });

    const lines2 = [textLine('账号：abc')];
    const b = quickInsertTokenAt(lines2, 0, 5, '网址：');
    expect(b?.insertedNewLine).toBe(true);
    expect(lines2.map((l) => l.text)).toEqual(['账号：abc', '网址：']);
    expect(b?.cursor).toEqual({ line: 1, col: 3 });
  });

  it('AI 配置模版 5 行：空行复用 / 非空行整块插后 / 光标在首行末尾 / 当天日期', () => {
    const today = new Date(2026, 11, 28);
    const parts = templateLines('ai', today);
    expect(parts).toEqual([
      'AI 供应商：',
      '接口地址：',
      'API Key：',
      '购买时间：2026-12-28',
      '到期时间：',
    ]);
    expect(templateLines('ai', today, 'en')).toEqual([
      'AI Provider: ',
      'Endpoint: ',
      'API Key: ',
      'Purchased: 2026-12-28',
      'Expires: ',
    ]);

    const empty = [textLine('')];
    const r1 = insertTemplateLines(empty, 0, parts);
    expect(empty).toHaveLength(5);
    expect(empty[0].text).toBe('AI 供应商：');
    expect(r1?.cursor).toEqual({ line: 0, col: 'AI 供应商：'.length });

    const nonEmpty = [textLine('前缀'), textLine('后缀')];
    const r2 = insertTemplateLines(nonEmpty, 0, parts);
    expect(nonEmpty).toHaveLength(7);
    expect(nonEmpty.slice(1, 6).map((l) => l.text)).toEqual(parts);
    expect(nonEmpty[6].text).toBe('后缀');
    expect(r2?.cursor).toEqual({ line: 1, col: 'AI 供应商：'.length });
  });

  it('粘贴多行：独立 --- 转分隔线；复制 / 导出为纯文本 --- 一行', () => {
    const lines = [textLine('')];
    const cur = pasteTextAt(lines, 0, 0, '第一行\n---\n第三行\n');
    expect(lines.map((l) => (l.kind === 'divider' ? '---' : l.text))).toEqual(['第一行', '---', '第三行']);
    expect(lines[1].kind).toBe('divider');
    expect(cur).toEqual({ line: 2, col: 3 });
    expect(exportPlainText(lines)).toBe('第一行\n---\n第三行');

    // 末尾独立 --- 行 → 分隔线 + 新空行
    const lines2 = [textLine('')];
    pasteTextAt(lines2, 0, 0, 'a\nb\n---');
    expect(lines2.map((l) => (l.kind === 'divider' ? '---' : l.text))).toEqual(['a', 'b', '---', '']);
 // 单行 --- 保持普通文本（insertPlainText）
    const lines3 = [textLine('')];
    pasteTextAt(lines3, 0, 0, '---');
    expect(lines3[0].kind).toBe('text');
    expect(lines3[0].text).toBe('---');
  });

  it('复制切分 / 搜索：分隔线不参与搜索，旧行可搜索；500 命中', () => {
    const lines: Line[] = [];
    for (let i = 0; i < 500; i++) lines.push(textLine(`账号${i}：key-${i}`));
    lines.push(dividerLine());
    lines.push(Object.assign(textLine('key-OLD'), { old: true }));
    const hits = searchLines(lines, 'KEY');
    expect(hits).toHaveLength(501);
    expect(hits[500]).toEqual({ line: 501, s: 0, e: 3 });
    expect(searchLines(lines, '---')).toHaveLength(0);
  });
});

describe('撤销 / 重做（UndoHistory）', () => {
  function addDivider(lines: Line[]): Line[] {
    const next = cloneLines(lines);
    insertDividerAtLines(next, next.length - 1);
    return next;
  }

  it('连续插入 25 条分隔线 → 撤销 10 次停在剩 15 条', () => {
    let lines: Line[] = [textLine('')];
    const hist = new UndoHistory();
    hist.reset(lines);
    for (let i = 0; i < 25; i++) {
      lines = addDivider(lines);
      hist.commit(lines);
    }
    const dividers = (ls: Line[]) => ls.filter((l) => l.kind === 'divider').length;
    expect(dividers(lines)).toBe(25);
    expect(hist.size).toBe(11);
    expect(hist.limit).toBe(10);
    let undone = 0;
    for (let i = 0; i < 10; i++) {
      const prev = hist.undo();
      expect(prev).not.toBeNull();
      lines = prev!;
      undone++;
    }
    expect(undone).toBe(10);
    expect(dividers(lines)).toBe(15);
    expect(hist.undo()).toBeNull();
  });

  it('固定 10 步上限；重做链完整', () => {
    let lines: Line[] = [textLine('')];
    const hist = new UndoHistory();
    hist.reset(lines);
    for (let i = 0; i < 15; i++) {
      lines = addDivider(lines);
      hist.commit(lines);
    }
    expect(hist.size).toBe(11);
    for (let i = 0; i < 10; i++) lines = hist.undo()!;
    expect(lines.filter((l) => l.kind === 'divider')).toHaveLength(5);
    expect(hist.undo()).toBeNull();
    expect(hist.redo()).not.toBeNull();
    expect(hist.canRedo).toBe(true);
    expect(hist.limit).toBe(10);
  });

  it('内容未变不产生新步；撤销后提交新变更截断重做链；clear 清空', () => {
    const a = [textLine('a')];
    const hist = new UndoHistory();
    hist.reset(a);
    expect(hist.commit(cloneLines(a))).toBe(false);
    expect(hist.size).toBe(1);
    const b = [textLine('b')];
    hist.commit(b);
    expect(hist.undo()).toEqual(a);
    const c = [textLine('c')];
    hist.commit(c);
    expect(hist.canRedo).toBe(false);
    expect(hist.redo()).toBeNull();
    hist.clear();
    expect(hist.undo()).toBeNull();
    expect(hist.canUndo).toBe(false);
  });

  it('快照序列化与重置', () => {
    const lines = [textLine('x'), dividerLine()];
    const snap = serializeLines(lines);
    expect(JSON.parse(snap)).toEqual(lines);
  });
});

describe('命令源 / 解析规则（commands）', () => {
  it('slash 触发：行首或空白后的半角 /；https://、路径、全角 ／ 不触发', () => {
    expect(matchSlash('/')).toEqual({ query: '', start: 0 });
    expect(matchSlash('/ai')).toEqual({ query: 'ai', start: 0 });
    expect(matchSlash('前面 /加')).toEqual({ query: '加', start: 3 });
    expect(matchSlash('https://example.com')).toBeNull();
    expect(matchSlash('https://example.com/')).toBeNull();
    expect(matchSlash('日期/时间')).toBeNull();
    expect(matchSlash('/a/b')).toBeNull();
    expect(matchSlash('／')).toBeNull();
    expect(matchSlash('前面的／ai')).toBeNull();
    expect(matchSlash('/a b')).toBeNull();
  });

  it('slash 过滤：名称子串 / 拼音首字母 / 英文别名', () => {
    const names = (q: string) => filterSlash(q).map((i) => i.name);
    expect(names('')).toEqual(['新行', '日期', '网址：', '账号：', '密码：', '备注：', '分隔线', 'AI 配置', '加粗', '斜体', '删除线']);
    expect(names('xh')).toEqual(['新行']);
    expect(names('xinhan')).toEqual(['新行']);
    expect(names('nl')).toEqual(['新行']);
    expect(names('newline')).toEqual(['新行']);
    expect(names('fgx')).toEqual(['分隔线']);
    expect(names('fengexian')).toEqual(['分隔线']);
    expect(names('divider')).toEqual(['分隔线']);
    expect(names('hr')).toEqual(['分隔线']);
    expect(names('加')).toContain('加粗');
    expect(names('rq')).toContain('日期');
    expect(names('wz')).toContain('网址：');
    expect(names('zh')).toContain('账号：');
    expect(names('mm')).toContain('密码：');
    expect(names('bz')).toContain('备注：');
    expect(names('scx')).toContain('删除线');
    expect(names('note')).toContain('备注：');
    expect(names('ai')).toContain('AI 配置');
    expect(names('key')).toContain('AI 配置');
    expect(names('muban')).toContain('AI 配置');
    expect(names('zzz')).toEqual([]);
  });

  it('D-067（v0.18）动作 token：图标 / 提示 / slash 项 hint 与中英文对齐', () => {
    const toks = allTokens();
    const nl = toks.find((t) => t.id === 'newline')!;
    const dv = toks.find((t) => t.id === 'divider')!;
    expect(nl.action).toBe('newline');
    expect(tokenIcon(nl)).toBe('＋');
    expect(tokenHint(nl, true)).toBe('末尾');
    expect(tokenHint(nl, false)).toBe('新行');
    expect(dv.action).toBe('divider');
    expect(tokenIcon(dv)).toBe('—');
    expect(tokenHint(dv, true)).toBe('整行');
    expect(tokenHint(dv, false)).toBe('分隔线');
    const items = slashItems();
    expect(items[0]).toMatchObject({ icon: '＋', name: '新行', hint: '末尾' });
    const dvItem = items.find((i) => i.name === '分隔线')!;
    expect(dvItem).toMatchObject({ icon: '—', hint: '整行' });
    // 动作类 token 不产生文本插入内容
    expect(tokenInsertText(nl)).toBe('');
    expect(tokenInsertText(dv)).toBe('');
  });

  it('行首标签解析：标签 + 值；https:// 与含 / 前缀不解析；密码等宽由 UI 处理', () => {
    expect(parseTag('账号：abc')).toEqual({ name: '账号', sep: '：', labelLen: 3, value: 'abc' });
    expect(parseTag('密码:Abc123')).toEqual({ name: '密码', sep: ':', labelLen: 3, value: 'Abc123' });
    expect(parseTag('https://example.com')).toBeNull();
    expect(parseTag('a/b：x')).toBeNull();
    expect(parseTag('超长标签超过八个字：x')).toBeNull();
    expect(parseTag('备注：')).toEqual({ name: '备注', sep: '：', labelLen: 3, value: '' });
    expect(DATE_LINE_RE.exec('2026-12-28 标题')?.slice(1)).toEqual(['2026-12-28', ' ', '标题']);
  });

  it('密码格式统计（排除旧行与空值）', () => {
    const lines: Line[] = [
      textLine('密码：Abc123!'),
      textLine('密码：abc123'),
      textLine('密码：123456'),
      textLine('密码：abcdef'),
      Object.assign(textLine('密码：Abc999!'), { old: true }),
      textLine('密码：'),
      textLine('账号：user'),
    ];
    const st = passwordStats(lines);
    expect(st).toEqual({ total: 4, letterDigitSymbol: 1, letterDigit: 1, digits: 1, letters: 1, other: 0 });
    expect(formatPasswordStats(st)).toBe('密码 4 ｜ 字母+数字+符号 1 ｜ 字母+数字 1 ｜ 纯数字 1 ｜ 纯字母 1');
  });

  it('日期 / 插入文本', () => {
    const today = new Date(2026, 0, 5);
    const dateTok = { id: 'date', name: '日期', insert: 'date', kw: '' };
    expect(tokenInsertText(dateTok, today)).toBe('2026-01-05 ');
    expect(tokenInsertText({ id: 'url', name: '网址：', insert: '网址：', kw: '' }, today)).toBe('网址：');
 // EN 界面插入英文前缀（TOKEN_INSERT_EN）；日期不变；自定义/未知 id 原样
    expect(tokenInsertText(dateTok, today, 'en')).toBe('2026-01-05 ');
    expect(tokenInsertText({ id: 'url', name: '网址：', insert: '网址：', kw: '' }, today, 'en')).toBe('URL: ');
    expect(tokenInsertText({ id: 'user', name: '账号：', insert: '账号：', kw: '' }, today, 'en')).toBe('User: ');
    expect(tokenInsertText({ id: 'pwd', name: '密码：', insert: '密码：', kw: '' }, today, 'en')).toBe('Password: ');
    expect(tokenInsertText({ id: 'note', name: '备注：', insert: '备注：', kw: '' }, today, 'en')).toBe('Note: ');
    expect(tokenInsertText({ id: 'c1', name: '邮箱：', insert: '邮箱：', kw: '' }, today, 'en')).toBe('邮箱：');
    expect(ymd(today)).toBe('2026-01-05');
  });
});


describe('AI 配置模版', () => {
  const day = new Date(2026, 11, 28);

  it('5 行中/英与 docs/10 §3.1 逐字一致；AI 项 kiwi 别名命中', () => {
    expect(templateLines('ai', day, 'zh')).toEqual([
      'AI 供应商：',
      '接口地址：',
      'API Key：',
      '购买时间：2026-12-28',
      '到期时间：',
    ]);
    expect(templateLines('ai', day, 'en')).toEqual([
      'AI Provider: ',
      'Endpoint: ',
      'API Key: ',
      'Purchased: 2026-12-28',
      'Expires: ',
    ]);
    expect(templateLines('nope', day)).toEqual([]);
    expect(TEMPLATES.map((t) => [t.id, t.name, t.en])).toEqual([['ai', 'AI 配置', 'AI Key']]);
    expect(slashItems().filter((i) => i.type === 'tpl').map((i) => [i.id, i.name])).toEqual([['ai', 'AI 配置']]);
  });

  it('空行复用为第 1 行 / 非空行后插 5 行 / 光标在首行末尾 / 整块一步撤销', () => {
    const parts = templateLines('ai', day, 'zh');
    const empty: Line[] = [textLine(''), textLine('下一行')];
    const r1 = insertTemplateLines(empty, 0, parts);
    expect(r1).toEqual({ cursor: { line: 0, col: parts[0].length }, insertedNewLine: false });
    expect(empty.slice(0, 5).map((l) => l.text)).toEqual(parts);
    expect(empty[5].text).toBe('下一行');

    const nonEmpty: Line[] = [textLine('标题'), textLine('尾行')];
    const r2 = insertTemplateLines(nonEmpty, 0, parts);
    expect(r2).toEqual({ cursor: { line: 1, col: parts[0].length }, insertedNewLine: true });
    expect(nonEmpty[0].text).toBe('标题');
    expect(nonEmpty.slice(1, 6).map((l) => l.text)).toEqual(parts);
    expect(nonEmpty[6].text).toBe('尾行');

    const hist = new UndoHistory();
    const before = cloneLines(nonEmpty);
    hist.reset(nonEmpty);
    insertTemplateLines(nonEmpty, 1, parts);
    hist.commit(nonEmpty);
    expect(hist.undo()).toEqual(before);
  });
});

describe('W2c 撤销步数固定（数据层）', () => {
  it('UndoHistory 固定 10 步；配置中不存在 undoSteps', () => {
    const cfg = createConfigStore(undefined);
    expect('undoSteps' in cfg.config).toBe(false);
    const hist = new UndoHistory();
    expect(hist.limit).toBe(10);
  });
});

describe('D-043 VaultDoc 无损 round-trip（extra 透传）', () => {
  it('未知顶层 / 标签页 / 行 / 样式键与未知 k 原样保留；重复序列化稳定', () => {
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
    expect(doc.schema).toBe(VAULT_SCHEMA);
    expect(doc.extra).toEqual({ futureDocKey: { a: 1, b: 'two' } });
    expect(doc.tabs[0].extra).toEqual({ futureTabKey: { nested: [1, 2, 3] } });
    expect(doc.tabs[0].lines[0].extra).toEqual({ futureLineKey: 'keep-me' });
    expect(doc.tabs[0].lines[0].styles?.[0]).toEqual({ s: 0, e: 5, k: 'b', extra: { futureStyleKey: 'style-extra' } });
    expect(doc.tabs[0].lines[0].styles?.[1]).toEqual({ s: 6, e: 11, k: 'highlight', extra: { futureStyleKey: 7 } });
    expect(doc.tabs[0].lines[1].extra).toEqual({ futureDividerKey: true });

    const out = serializeVaultDoc(doc);
    expect(out).toEqual(raw);
    // 二次 round-trip 仍无损
    expect(serializeVaultDoc(normalizeVaultDoc(JSON.parse(JSON.stringify(out))))).toEqual(raw);
  });

  it('空 styles / 空 extra / old=false 不输出；空文档与示例文档回归', () => {
    const doc = normalizeVaultDoc({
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
    expect(doc.tabs[0].lines[0]).toEqual({ id: 'l1', kind: 'text', text: 'abc' });
    const out = serializeVaultDoc(doc) as unknown as { tabs: Array<{ lines: Array<Record<string, unknown>> }> };
    const line = out.tabs[0].lines[0];
    expect(line).toEqual({ id: 'l1', kind: 'text', text: 'abc' });

    const empty = serializeVaultDoc(normalizeVaultDoc({}));
    expect(empty.schema).toBe(1);
    expect(empty.tabs).toEqual([]);
    expect(empty.activeTabId).toBeNull();
    expect(empty.customQuick).toEqual([]);
    expect(typeof empty.updatedAt).toBe('string');
    expect('extra' in empty).toBe(false);

    const sample = serializeVaultDoc(normalizeVaultDoc(createSampleDoc(new Date(2026, 11, 28))));
    expect(sample.tabs[0].lines.length).toBeGreaterThan(10);
    expect(serializeVaultDoc(normalizeVaultDoc(JSON.parse(JSON.stringify(sample))))).toEqual(sample);
  });

  it('linesFromVault 只渲染 b/i/s；linesToVault 在文本未改时保留未知 k 样式与行 extra', () => {
    const prev = [
      {
        id: 'l1',
        kind: 'text' as const,
        text: 'hello',
        styles: [
          { s: 0, e: 5, k: 'b' },
          { s: 0, e: 3, k: 'future', extra: { flag: 1 } },
        ],
        extra: { keep: 'yes' },
        createdAt: '2026-12-28T00:00:00Z',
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

    // 文本改动后不再保留未知 k 样式（避免位置错乱），但行 extra 仍保留
    model[0].text = 'hello!';
    const edited = linesToVault(model, prev, '2026-12-28T00:00:00Z');
    expect(edited[0].styles).toEqual([{ s: 0, e: 5, k: 'b' }]);
    expect(edited[0].extra).toEqual({ keep: 'yes' });
  });
});

describe('pasteTextAt trailing newline', () => {
  it('treats "abc\n" as a single-line paste (no duplicate text)', () => {
    const lines = [textLine('')];
    pasteTextAt(lines, 0, 0, 'abc\n');
    expect(lines.map((l) => l.text)).toEqual(['abc']);
  });
  it('still splits real multi-line text and strips one trailing newline', () => {
    const lines = [textLine('xyz')];
    pasteTextAt(lines, 3, 3, 'ab\ncd\n');
    expect(lines.map((l) => l.text)).toEqual(['xyzab', 'cd']);
  });
});
