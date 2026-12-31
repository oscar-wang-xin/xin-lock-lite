/**
 * XIN-LOCK 编辑器核心模型（与框架 / CodeMirror 解耦的纯 TS）。
 *
 * 持久模型
 *   Line = { kind:'text'|'divider', text:string, styles?: {s,e,k}[], old?: boolean }
 *   - line.text 永远是纯文本原文；分隔线是独立行类型（无 text）。
 *   - styles 为半开区间 [s,e)，k ∈ b|i|s；同类型相邻 / 重叠自动合并规范化。
 *   - 编辑时按 ChangeSet 式精确偏移映射（在格式段末尾续写自动延长；删掉覆盖段收缩 / 消失）。
 * - Enter 拆行：前半行保留样式，后半行不继承（/ ）。
 */
import { MARK_KEYS } from './commands.ts';
import type { MarkKind } from './commands.ts';

export interface StyleSpan {
  s: number;
  e: number;
  k: MarkKind;
}

export interface Line {
  kind: 'text' | 'divider';
  text: string;
  styles?: StyleSpan[];
  old?: boolean;
}

export interface Cursor {
  line: number;
  col: number;
}

export function textLine(text = ''): Line {
  return { kind: 'text', text };
}

export function dividerLine(): Line {
  return { kind: 'divider', text: '' };
}

export function cloneLine(l: Line): Line {
  const out: Line = { kind: l.kind, text: l.text };
  if (l.styles && l.styles.length) out.styles = l.styles.map((r) => ({ s: r.s, e: r.e, k: r.k }));
  if (l.old) out.old = true;
  return out;
}

export function cloneLines(lines: Line[]): Line[] {
  return lines.map(cloneLine);
}

export function serializeLines(lines: Line[]): string {
  return JSON.stringify(lines);
}

export function deserializeLines(snap: string): Line[] {
  return JSON.parse(snap) as Line[];
}

export function displayText(line: Line): string {
  return line.kind === 'divider' ? '---' : line.text;
}

/** 文档（CodeMirror）文本：分隔线在编辑器文档中表示为独立一行 `---`，由 Decorations 替换为分隔线组件 */
export function linesToDocText(lines: Line[]): string {
  return lines.map(displayText).join('\n');
}

/** 纯文本导出 / 复制（分隔线 → `---`；格式标记不带） */
export function exportPlainText(lines: Line[]): string {
  return linesToDocText(lines);
}

export function lineStarts(lines: Line[]): number[] {
  const starts: number[] = [];
  let pos = 0;
  for (const l of lines) {
    starts.push(pos);
    pos += displayText(l).length + 1;
  }
  return starts;
}

export function docLength(lines: Line[]): number {
  if (!lines.length) return 0;
  let n = 0;
  for (const l of lines) n += displayText(l).length;
  return n + lines.length - 1;
}

export function docPosToLineCol(lines: Line[], pos: number): Cursor {
  if (!lines.length) return { line: 0, col: 0 };
  let p = Math.max(0, pos);
  for (let i = 0; i < lines.length; i++) {
    const len = displayText(lines[i]).length;
    if (p <= len) return { line: i, col: p };
    p -= len + 1;
  }
  const last = lines.length - 1;
  return { line: last, col: displayText(lines[last]).length };
}

export function lineColToDocPos(lines: Line[], line: number, col: number): number {
  if (!lines.length) return 0;
  const li = Math.max(0, Math.min(lines.length - 1, line));
  const starts = lineStarts(lines);
  return starts[li] + Math.max(0, Math.min(displayText(lines[li]).length, col));
}

/* ---------- 行内格式 ---------- */

export function getStyles(line: Line | undefined | null): StyleSpan[] {
  return line && Array.isArray(line.styles) ? line.styles : [];
}

/** 同类型按 s 排序、重叠 / 相邻合并；输出按 b / i / s 分组（与normalizeStyles 一致） */
export function normalizeStyles(list: StyleSpan[]): StyleSpan[] {
  const out: StyleSpan[] = [];
  for (const k of MARK_KEYS) {
    const rs = list
      .filter((r) => r && r.k === k && r.e > r.s)
      .map((r) => ({ s: r.s, e: r.e }))
      .sort((a, b) => a.s - b.s);
    const merged: { s: number; e: number }[] = [];
    for (const r of rs) {
      const last = merged[merged.length - 1];
      if (last && r.s <= last.e) last.e = Math.max(last.e, r.e);
      else merged.push({ s: r.s, e: r.e });
    }
    for (const m of merged) out.push({ s: m.s, e: m.e, k });
  }
  return out;
}

export function setStyles(line: Line, styles: StyleSpan[]): void {
  const norm = normalizeStyles(styles);
  if (norm.length) line.styles = norm;
  else delete line.styles;
}

export function rangeAllMark(line: Line, k: MarkKind, s: number, e: number): boolean {
  if (e <= s) return false;
  const rs = getStyles(line).filter((r) => r.k === k);
  for (let i = s; i < e; i++) {
    if (!rs.some((r) => r.s <= i && i < r.e)) return false;
  }
  return true;
}

export function addMark(line: Line, k: MarkKind, s: number, e: number): void {
  const list = getStyles(line).slice();
  let covered = false;
  for (const r of list) if (r.k === k && r.s <= s && r.e >= e) covered = true;
  if (!covered) list.push({ s, e, k });
  setStyles(line, list);
}

export function removeMark(line: Line, k: MarkKind, s: number, e: number): void {
  const out: StyleSpan[] = [];
  for (const r of getStyles(line)) {
    if (r.k !== k || r.e <= s || r.s >= e) {
      out.push({ s: r.s, e: r.e, k: r.k });
      continue;
    }
    if (r.s < s) out.push({ s: r.s, e: s, k });
    if (e < r.e) out.push({ s: e, e: r.e, k });
  }
  setStyles(line, out);
}

export interface ToggleResult {
  removed: boolean;
  changed: boolean;
}

/** 对 [s,e) 切换格式：全覆盖则取消，否则加上 */
export function toggleFormat(line: Line, k: MarkKind, s: number, e: number): ToggleResult {
  if (line.kind !== 'text' || e <= s) return { removed: false, changed: false };
  const all = rangeAllMark(line, k, s, e);
  if (all) removeMark(line, k, s, e);
  else addMark(line, k, s, e);
  return { removed: all, changed: true };
}

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/* ---------- 通用文档变更 + 偏移映射 ---------- */

/**
 * 将文档级替换 [from,to) → insert 应用到行模型。
 * from/to 为 linesToDocText(lines) 坐标系中的偏移。会原地修改 lines。
 * 样式偏移映射规则见文件头（复刻公共前后缀映射的边界语义，且与 CM6 ChangeSet 等价）。
 */
export function applyChangeToLines(lines: Line[], from: number, to: number, insert: string): void {
  const oldLen = docLength(lines);
  let a = clampNum(from, 0, oldLen);
  let b = clampNum(to, 0, oldLen);
  if (a > b) [a, b] = [b, a];
  const ins = String(insert ?? '').replace(/\r\n?/g, '\n');
  const starts = lineStarts(lines);
  const p1 = docPosToLineCol(lines, a);
  const p2 = docPosToLineCol(lines, b);
  const delta = ins.length - (b - a);

  // 旧样式（仅受影响行）
  const oldStyles: { a: number; b: number; k: MarkKind }[] = [];
  for (let i = p1.line; i <= p2.line; i++) {
    const l = lines[i];
    if (!l || l.kind !== 'text') continue;
    for (const r of getStyles(l)) {
      oldStyles.push({ a: starts[i] + r.s, b: starts[i] + r.e, k: r.k });
    }
  }

  const mapStart = (p: number): number => {
    if (p < a) return p;
    if (p >= b) return p + delta;
    return a;
  };
  const mapEnd = (p: number): number => {
    if (p < a) return p;
    if (p > b) return p + delta;
    if (a === b) return a + ins.length;
    if (p === b) return a + ins.length;
    if (p <= a) return p;
    return a;
  };

  const line1 = lines[p1.line];
  const line2 = lines[p2.line];
  const prefix = displayText(line1).slice(0, p1.col);
  const suffix = displayText(line2).slice(p2.col);
  const regionText = prefix + ins + suffix;
  const parts = regionText.split('\n');

  // 若修改完全落在分隔线内且没有改变其 `---` 形态，保持分隔线
  const untouchedDivider =
    p1.line === p2.line &&
    line1.kind === 'divider' &&
    parts.length === 1 &&
    parts[0] === '---';

  const regionStartAbs = starts[p1.line];
  const newRegionLines: Line[] = [];
  if (untouchedDivider) {
    newRegionLines.push(cloneLine(line1));
  } else {
    const keepOld = p1.line === p2.line ? !!line1.old && line1.kind === 'text' : line1.kind === 'text' && !!line1.old;
    for (let j = 0; j < parts.length; j++) {
      const nl: Line = { kind: 'text', text: parts[j] };
      if (j === 0 && keepOld) nl.old = true;
      newRegionLines.push(nl);
    }
  }

  // 计算新区域内各行起点（文档坐标）
  const newStarts: number[] = [];
  let cursorAbs = regionStartAbs;
  for (const nl of newRegionLines) {
    newStarts.push(cursorAbs);
    cursorAbs += displayText(nl).length + 1;
  }

  // 将旧样式映射到新区域
  if (!untouchedDivider) {
    for (const r of oldStyles) {
      const ma = mapStart(r.a);
      const mb = mapEnd(r.b);
      if (mb <= ma) continue;
      for (let j = 0; j < newRegionLines.length; j++) {
        const nl = newRegionLines[j];
        if (nl.kind !== 'text') continue;
        const ls = newStarts[j];
        const le = ls + nl.text.length;
        const s = Math.max(ma, ls);
        const e = Math.min(mb, le);
        if (e > s) {
          if (!nl.styles) nl.styles = [];
          nl.styles.push({ s: s - ls, e: e - ls, k: r.k });
        }
      }
    }
    for (const nl of newRegionLines) {
      if (nl.styles) setStyles(nl, nl.styles);
    }
  }

  lines.splice(p1.line, p2.line - p1.line + 1, ...newRegionLines);
}

/** 在文档坐标上替换范围，并返回插入文本末尾的光标（行列） */
export function replaceDocRange(lines: Line[], from: number, to: number, insert: string): Cursor {
  const ins = String(insert ?? '').replace(/\r\n?/g, '\n');
  const a = Math.max(0, Math.min(from, docLength(lines)));
  const b = Math.max(a, Math.min(to, docLength(lines)));
  applyChangeToLines(lines, a, b, ins);
  const end = Math.min(a + ins.length, docLength(lines));
  return docPosToLineCol(lines, end);
}

/* ---------- 结构操作 ---------- */

export interface SplitResult {
  cursor: Cursor;
  convergedToDivider: boolean;
}

/** Enter：拆行（前半保留样式、后半不继承）；`---` 独立行转分隔线 */
export function splitLineAt(lines: Line[], idx: number, offset: number): SplitResult | null {
  const line = lines[idx];
  if (!line || line.kind !== 'text') return null;
  const raw = line.text;
  const off = clampNum(offset, 0, raw.length);
  if (raw.trim() === '---') {
    lines.splice(idx, 1, dividerLine(), textLine(''));
    return { cursor: { line: idx + 1, col: 0 }, convergedToDivider: true };
  }
  const before = raw.slice(0, off);
  const after = raw.slice(off);
  const first: Line = { kind: 'text', text: before };
  if (line.old) first.old = true;
  const clipped: StyleSpan[] = [];
  for (const r of getStyles(line)) {
    const s = Math.min(r.s, off);
    const e = Math.min(r.e, off);
    if (e > s) clipped.push({ s, e, k: r.k });
  }
  setStyles(first, clipped);
  const second: Line = { kind: 'text', text: after };
  lines.splice(idx, 1, first, second);
  return { cursor: { line: idx + 1, col: 0 }, convergedToDivider: false };
}

/** 插入分隔线：空行直接转为分隔线 + 新空行；非空行在其后插入分隔线 + 新空行 */
export function insertDividerAtLines(lines: Line[], idx: number): Cursor {
  const cur = lines[idx];
  if (!cur) {
    lines.push(dividerLine(), textLine(''));
    return { line: lines.length - 1, col: 0 };
  }
  if (cur.kind === 'text' && cur.text.trim() === '') {
    lines.splice(idx, 1, dividerLine(), textLine(''));
    return { line: idx + 1, col: 0 };
  }
  lines.splice(idx + 1, 0, dividerLine(), textLine(''));
  return { line: idx + 2, col: 0 };
}

export function deleteLineAt(lines: Line[], idx: number): void {
  if (idx < 0 || idx >= lines.length) return;
  lines.splice(idx, 1);
  if (!lines.length) lines.push(textLine(''));
}

export interface StrikeResult {
  ok: boolean;
  prefix: string;
  message: string;
}

/** 划掉并续一行：当前行 old=true，下方插入同标签前缀的新行，光标在新值处 */
export function strikeAndContinue(lines: Line[], idx: number): StrikeResult {
  const line = lines[idx];
  if (!line || line.kind !== 'text') return { ok: false, prefix: '', message: '' };
  if (line.old) return { ok: false, prefix: '', message: '旧行已划线，不再重复划掉' };
  if (line.text.trim() === '') return { ok: false, prefix: '', message: '空行无需划线' };
  // 标签前缀：^([^\s：:/\\.]{1,8})([：:])(?!\/\/)
  const m = /^([^\s：:/\\.]{1,8})([：:])(?!\/\/)/.exec(line.text);
  const prefix = m ? m[0] : '';
  line.old = true;
  lines.splice(idx + 1, 0, textLine(prefix));
  return {
    ok: true,
    prefix,
    message: prefix ? `已划掉旧行，续一行「${prefix}」` : '已划掉旧行，续写新行',
  };
}

/* ---------- 快捷输入 / 模版 ---------- */

export interface InsertResult {
  cursor: Cursor;
  insertedNewLine: boolean;
}

/**
 * 快捷输入插入（底栏 / 行首 +）：光标前已有内容时另起一行插入，否则插入到当前行光标处。
 * （quickInsert）
 */
export function quickInsertTokenAt(lines: Line[], idx: number, offset: number, token: string): InsertResult | null {
  const line = lines[idx];
  if (!line || line.kind !== 'text' || !token) return null;
  const off = clampNum(offset, 0, line.text.length);
  const before = line.text.slice(0, off);
  if (before.trim() !== '') {
    lines.splice(idx + 1, 0, textLine(token));
    return { cursor: { line: idx + 1, col: token.length }, insertedNewLine: true };
  }
  const abs = lineStarts(lines)[idx] + off;
  applyChangeToLines(lines, abs, abs, token);
  return { cursor: { line: idx, col: off + token.length }, insertedNewLine: false };
}

/** 插入多行模版：空行复用为第 1 行；非空行整块插在其后；光标停在首行末尾 */
export function insertTemplateLines(lines: Line[], idx: number, parts: string[]): InsertResult | null {
  if (!parts.length) return null;
  if (!lines.length) lines.push(textLine(''));
  let target = idx;
  if (target < 0 || target >= lines.length || lines[target].kind !== 'text') {
    target = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].kind === 'text') {
        target = i;
        break;
      }
    }
  }
  if (target < 0) {
    const fresh = parts.map((p) => textLine(p));
    lines.push(...fresh);
    return { cursor: { line: lines.length - parts.length, col: parts[0].length }, insertedNewLine: true };
  }
  const block = parts.map((p) => textLine(p));
  if (lines[target].text.trim() === '') {
    lines.splice(target, 1, ...block);
    return { cursor: { line: target, col: parts[0].length }, insertedNewLine: false };
  }
  lines.splice(target + 1, 0, ...block);
  return { cursor: { line: target + 1, col: parts[0].length }, insertedNewLine: true };
}

/* ---------- 粘贴 ---------- */

/**
 * 粘贴纯文本：多行 → 多行；独立 `---` 行 → 分隔线；忽略图片 / 富文本（调用方只传 text/plain）。
 * 返回光标位置。
 */
export function pasteTextAt(lines: Line[], from: number, to: number, rawText: string): Cursor | null {
  const text = String(rawText ?? '').replace(/\r\n?/g, '\n');
  if (!text) return null;
  const parts = text.split('\n');
  if (parts.length === 1) {
    return replaceDocRange(lines, from, to, parts[0]);
  }
  // 去掉末尾单个换行带来的空行
  if (parts[parts.length - 1] === '') parts.pop();
  if (!parts.length) return null;
 // "abc\n" becomes one part after pop — treat as a single-line paste
  // (otherwise the multi-line path below would write the text twice).
  if (parts.length === 1) return replaceDocRange(lines, from, to, parts[0]);

  if (to > from) replaceDocRange(lines, from, to, '');
  const startPos = Math.min(from, docLength(lines));
  let { line: li, col: off } = docPosToLineCol(lines, startPos);
  if (!lines.length) lines.push(textLine(''));
  if (li >= lines.length) {
    lines.push(textLine(''));
    li = lines.length - 1;
    off = 0;
  }
  if (lines[li].kind !== 'text') {
    // 落在分隔线上：在其后新建文本行
    lines.splice(li + 1, 0, textLine(''));
    li += 1;
    off = 0;
  }
  const line = lines[li];
  const before = line.text.slice(0, off);
  const after = line.text.slice(off);
  const firstIsDivider = parts[0].trim() === '---' && before.trim() === '' && parts.length > 1;
  const firstLine: Line = firstIsDivider ? dividerLine() : textLine(before + parts[0]);
  if (!firstIsDivider && line.old) firstLine.old = true;
  // FE-11: remap the split line's styles onto the kept prefix/suffix fragments.
  const origStyles = getStyles(line);
  if (!firstIsDivider && origStyles.length) {
    const mapped: StyleSpan[] = [];
    for (const r of origStyles) {
      const s = clampNum(r.s, 0, before.length);
      const e = clampNum(r.e, 0, before.length);
      if (e > s) mapped.push({ s, e, k: r.k });
    }
    if (mapped.length) setStyles(firstLine, mapped);
  }

  const items: Line[] = [];
  for (const p of parts.slice(1, parts.length - 1)) {
    items.push(p.trim() === '---' ? dividerLine() : textLine(p));
  }
  const last = parts[parts.length - 1];
  let caretCol: number;
  if (last.trim() === '---' && after.trim() === '') {
    items.push(dividerLine());
    items.push(textLine(''));
    caretCol = 0;
  } else {
    const lastLine = textLine(last + after);
    if (origStyles.length && after.length) {
      const mapped: StyleSpan[] = [];
      for (const r of origStyles) {
        const s = Math.max(clampNum(r.s, off, line.text.length), off);
        const e = clampNum(r.e, off, line.text.length);
        if (e > s) mapped.push({ s: last.length + (s - off), e: last.length + (e - off), k: r.k });
      }
      if (mapped.length) setStyles(lastLine, mapped);
    }
    items.push(lastLine);
    caretCol = last.length;
  }
  lines.splice(li, 1, firstLine, ...items);
  return { line: li + items.length, col: caretCol };
}

/* ---------- 搜索 ---------- */

export interface SearchMatch {
  line: number;
  s: number;
  e: number;
}

/** 大小写不敏感的全局搜索；分隔线不参与；旧行可被搜索（含划线旧行） */
export function searchLines(lines: Line[], query: string): SearchMatch[] {
  const q = String(query ?? '').toLowerCase();
  const out: SearchMatch[] = [];
  if (!q) return out;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.kind !== 'text') continue;
    const low = l.text.toLowerCase();
    let from = 0;
    while (from <= low.length - q.length) {
      const j = low.indexOf(q, from);
      if (j < 0) break;
      out.push({ line: i, s: j, e: j + q.length });
      from = j + q.length;
    }
  }
  return out;
}

/* ---------- 撤销 / 重做（文档级快照栈） ---------- */

/** 撤销步数固定为 10 步，不提供配置。栈上限 = 步数 + 1（含初始状态） */
export const UNDO_STEP_LIMIT = 10;

export class UndoHistory {
  private hist: string[] = [];
  private idx = -1;
  readonly limit: number = UNDO_STEP_LIMIT;

  reset(lines: Line[]): void {
    this.hist = [serializeLines(lines)];
    this.idx = 0;
  }

  clear(): void {
    this.hist = [];
    this.idx = -1;
  }

  get canUndo(): boolean {
    return this.idx > 0;
  }

  get canRedo(): boolean {
    return this.idx >= 0 && this.idx < this.hist.length - 1;
  }

  get size(): number {
    return this.hist.length;
  }

  get index(): number {
    return this.idx;
  }

  /** 记录一步；内容与当前快照相同则不记录。栈上限 = 步数 + 1（含初始状态） */
  commit(lines: Line[]): boolean {
    const snap = serializeLines(lines);
    if (this.hist.length === 0) {
      this.hist = [snap];
      this.idx = 0;
      return false;
    }
    if (this.hist[this.idx] === snap) return false;
    this.hist = this.hist.slice(0, this.idx + 1);
    this.hist.push(snap);
    if (this.hist.length > this.limit + 1) this.hist.shift();
    this.idx = this.hist.length - 1;
    return true;
  }

  undo(): Line[] | null {
    if (this.idx <= 0) return null;
    this.idx--;
    return deserializeLines(this.hist[this.idx]);
  }

  redo(): Line[] | null {
    if (this.idx < 0 || this.idx >= this.hist.length - 1) return null;
    this.idx++;
    return deserializeLines(this.hist[this.idx]);
  }
}
