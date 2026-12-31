/**
 * CodeMirror 6 适配层：把纯模型（model.ts）映射到 CM6 文档与 Decorations。
 *
 * 设计要点
 * - CM6 文档 = 所有逻辑行用 `\n` 连接；分隔线在文档中占独立一行 `---`，由 replace widget 隐藏并渲染为分隔线组件。
 * - 行内样式 / 旧行 / 标签 / 日期 / 搜索高亮全部由 Decorations 从模型推导；`line.text` 始终纯文本。
 * - 撤销 / 重做用模型级快照栈（UndoHistory），不使用 CM6 history；CM6 只负责输入与选区。
 * - baseline 模式（默认）：编辑中的当前行隐藏格式 / 标签 / 日期装饰（显示纯文本），
 *   失去焦点后恢复显示；可在 UI 切到 WYSIWYG（始终显示）。
 */
import {
  Annotation,
  Compartment,
  EditorState,
  Prec,
  RangeSet,
  StateEffect,
  StateField,
  type Range,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  type KeyBinding,
  WidgetType,
  gutter,
  keymap,
  placeholder,
} from '@codemirror/view';
import {
  DATE_LINE_RE,
  DEFAULT_QUICK_ORDER,
  FORMAT_NAMES,
  TEMPLATES,
  allTokens,
  filterSlash,
  matchSlash,
  parseTag,
  quickCommands,
  templateLines,
  tokenHint,
  tokenIcon,
  tokenInsertText,
  type MarkKind,
  type SlashItem,
} from './commands.ts';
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
  lineStarts,
  linesToDocText,
  pasteTextAt,
  quickInsertTokenAt,
  rangeAllMark,
  removeMark,
  searchLines,
  setStyles,
  splitLineAt,
  strikeAndContinue,
  textLine,
  type Cursor,
  type Line,
} from './model.ts';

export interface EditorCallbacks {
  toast(msg: string): void;
  onChange(): void;
  getBaseline(): boolean;
  getLang(): 'zh' | 'en';
  getToday(): Date;
  /** Product i18n: translate a zh source string (menus / aria / toast) to the current UI language. */
  translate?(raw: string): string;
  /** Latest quick-command order shared by the toolbar and both command menus. */
  getQuickOrder?(): readonly string[];
}

interface UiState {
  baseline: boolean;
  search: string;
  /** 当前命中序号（在当前标签页命中序列中，0-based；-1 = 无当前命中） */
  searchHit: number;
}

const setLinesEffect = StateEffect.define<Line[]>();
const setUiEffect = StateEffect.define<Partial<UiState>>();
const setFocusEffect = StateEffect.define<boolean>();
const structuralAnn = Annotation.define<boolean>();
const undoRedoAnn = Annotation.define<boolean>();

const linesField = StateField.define<Line[]>({
  create: () => [textLine('')],
  update(lines, tr) {
    let set: Line[] | null = null;
    for (const e of tr.effects) {
      if (e.is(setLinesEffect)) set = e.value;
    }
    if (set) return cloneLines(set);
    if (!tr.docChanged) return lines;
 // F-applyChangeToLines 只 splice 数组并新建编辑区行对象，不改写未触碰的 Line；
    // 浅拷贝数组即可保持 CodeMirror 状态不可变，避免每次按键 clone 全量行与样式数组。
    let cur = lines.slice();
    let delta = 0;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const from = fromA + delta;
      const to = toA + delta;
      const text = inserted.toString();
      applyChangeToLines(cur, from, to, text);
      delta += text.length - (toA - fromA);
    });
    return cur;
  },
});

const uiField = StateField.define<UiState>({
  create: () => ({ baseline: true, search: '', searchHit: -1 }),
  update(v, tr) {
    let next = v;
    for (const e of tr.effects) {
      if (e.is(setUiEffect)) next = { ...next, ...e.value };
    }
    return next;
  },
});

const focusField = StateField.define<boolean>({
  create: () => false,
  update(v, tr) {
    let next = v;
    for (const e of tr.effects) {
      if (e.is(setFocusEffect)) next = e.value;
    }
    return next;
  },
});

class LnumMarker extends GutterMarker {
  constructor(readonly n: number) {
    super();
  }
  eq(other: GutterMarker): boolean {
    return other instanceof LnumMarker && other.n === this.n;
  }
  toDOM(): Node {
    return document.createTextNode(String(this.n));
  }
}

class PlusWidget extends WidgetType {
  constructor(private tr: (raw: string) => string = (raw) => raw) {
    super();
  }
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cm-plus';
    b.tabIndex = -1;
    b.setAttribute('aria-label', this.tr('本行快捷输入'));
    b.title = this.tr('快捷输入（点击展开）');
    b.textContent = '+';
    b.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      b.dispatchEvent(new CustomEvent('xinlocklite-event-plus', { bubbles: true }));
    });
    return b;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class DividerWidget extends WidgetType {
  constructor(private tr: (raw: string) => string = (raw) => raw) {
    super();
  }
  eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cm-div-inner';
    const r1 = document.createElement('span');
    r1.className = 'cm-div-rule';
    const d = document.createElement('span');
    d.className = 'cm-div-diamond';
    const r2 = document.createElement('span');
    r2.className = 'cm-div-rule';
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'cm-div-x';
    x.tabIndex = -1;
    x.setAttribute('aria-label', this.tr('删除分隔线'));
    x.title = this.tr('删除分隔线');
    x.textContent = '×';
    x.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      x.dispatchEvent(new CustomEvent('xinlocklite-event-div-x', { bubbles: true }));
    });
    wrap.append(r1, d, r2, x);
    return wrap;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const lnumExt = gutter({
  class: 'cm-lnum-gutter',
  lineMarker(view, block) {
    return new LnumMarker(view.state.doc.lineAt(block.from).number);
  },
  initialSpacer(view) {
    return new LnumMarker(Math.max(999, view.state.doc.lines));
  },
});

function searchHitsInLine(text: string, query: string): { s: number; e: number }[] {
  const q = query.toLowerCase();
  const out: { s: number; e: number }[] = [];
  if (!q) return out;
  const low = text.toLowerCase();
  let from = 0;
  while (from <= low.length - q.length) {
    const j = low.indexOf(q, from);
    if (j < 0) break;
    out.push({ s: j, e: j + q.length });
    from = j + q.length;
  }
  return out;
}

export interface SlashState {
  lineIndex: number;
  start: number;
  query: string;
  items: SlashItem[];
  idx: number;
}

export interface PlusState {
  lineIndex: number;
}

export interface EditorSnapshot {
  lines: Line[];
  docText: string;
  baseline: boolean;
  search: string;
  searchCount: number;
  searchHit: number;
  lineNumbers: boolean;
  undoLimit: number;
  historyIndex: number;
  historySize: number;
  cursor: Cursor;
  focused: boolean;
}

export class XinEditor {
  readonly view: EditorView;
  readonly history: UndoHistory;
  private callbacks: EditorCallbacks;
  private paperEl: HTMLElement;
  private contentDOM: HTMLElement;
  private lnumCompartment = new Compartment();
  private placeholderCompartment = new Compartment();
  private lockCompartment = new Compartment();
  private plusWidget: PlusWidget;
  private dividerWidget: DividerWidget;
  private locked = false;
  private suppressChange = false;
  private lineNumbers = false;
  private composing = false;
  private typingTimer: ReturnType<typeof setTimeout> | null = null;
  private slash: SlashState | null = null;
  private plus: PlusState | null = null;
  private plusBtn: HTMLElement | null = null;
  private lastLineIndex = 0;
 /** 是否已操作过某一行（决定 insertDividerQuick 有无目标行；刚解锁为 false） */
  private lineTouched = false;
  private slashEl: HTMLElement;
  private paperDownHandler: ((e: MouseEvent) => void) | null = null;
  private plusEl: HTMLElement;
  private lang: 'zh' | 'en' = 'zh';
  private scrollHandler: () => void;
  private resizeHandler: () => void;
  private docOutsideHandler: (e: MouseEvent) => void;
  private lastCopiedText = '';

  constructor(parent: HTMLElement, paperEl: HTMLElement, callbacks: EditorCallbacks, initial: Line[]) {
    this.callbacks = callbacks;
    this.paperEl = paperEl;
    this.history = new UndoHistory();
    this.lang = callbacks.getLang();
    this.plusWidget = new PlusWidget((raw) => this.tr(raw));
    this.dividerWidget = new DividerWidget((raw) => this.tr(raw));

    const state = EditorState.create({
      doc: linesToDocText(initial),
      extensions: [
        linesField.init(() => cloneLines(initial)),
        uiField,
        focusField,
        this.placeholderCompartment.of(placeholder(this.tr('在这里写点什么… 直接输入或粘贴；输入 / 呼出快捷命令'))),
        EditorView.lineWrapping,
        this.lnumCompartment.of([]),
        this.lockCompartment.of([]),
        Prec.highest(keymap.of(this.buildKeymap())),
        EditorView.domEventHandlers({
          copy: (_event, view) => {
            const text = this.getSelectionText();
            const ev = _event as ClipboardEvent;
            ev.preventDefault();
            ev.clipboardData?.setData('text/plain', text);
            this.lastCopiedText = text;
            return true;
          },
          cut: (_event, view) => {
            const ev = _event as ClipboardEvent;
            const text = this.getSelectionText();
            ev.preventDefault();
            ev.clipboardData?.setData('text/plain', text);
            this.lastCopiedText = text;
            if (text) this.deleteSelection();
            return true;
          },
          paste: (_event, view) => {
            const ev = _event as ClipboardEvent;
            const text = ev.clipboardData?.getData('text/plain') ?? '';
            ev.preventDefault();
            if (text) this.pasteText(text, 'paste');
            return true;
          },
        }),
        EditorView.atomicRanges.of((view) => this.buildDividerRanges(view.state)),
        EditorState.transactionFilter.of((tr) => this.filterTransaction(tr)),
        EditorView.decorations.of((view) => this.buildDecorations(view.state)),
        EditorView.updateListener.of((update) => this.onUpdate(update)),
      ],
    });

    this.view = new EditorView({ state, parent });
    this.contentDOM = this.view.contentDOM;

    // menus
    this.slashEl = document.createElement('div');
    this.slashEl.className = 'qmenu';
    this.slashEl.id = 'slash-menu';
    this.slashEl.hidden = true;
    this.slashEl.setAttribute('role', 'listbox');
    this.slashEl.setAttribute('aria-label', this.tr('快捷命令'));
    document.body.appendChild(this.slashEl);

    this.plusEl = document.createElement('div');
    this.plusEl.className = 'qmenu';
    this.plusEl.id = 'plus-menu';
    this.plusEl.hidden = true;
    this.plusEl.setAttribute('role', 'menu');
    this.plusEl.setAttribute('aria-label', this.tr('本行快捷输入'));
    document.body.appendChild(this.plusEl);

    this.slashEl.addEventListener('mousedown', (e) => {
      const item = (e.target as HTMLElement).closest?.('.qmenu-item');
      if (item) e.preventDefault();
    });
    this.slashEl.addEventListener('click', (e) => {
      const item = (e.target as HTMLElement).closest?.('.qmenu-item') as HTMLElement | null;
      if (!item || !this.slash) return;
      const idx = Number(item.dataset.idx);
      const it = this.slash.items[idx];
      if (it) this.execSlashItem(it);
    });
    this.plusEl.addEventListener('mousedown', (e) => {
      const item = (e.target as HTMLElement).closest?.('.qmenu-item');
      if (item) e.preventDefault();
    });
    this.plusEl.addEventListener('click', (e) => {
      const item = (e.target as HTMLElement).closest?.('.qmenu-item') as HTMLElement | null;
      if (!item) return;
      const kind = item.dataset.kind;
      const val = item.dataset.val ?? '';
      if (kind === 'tok') this.execPlusToken(val);
      else if (kind === 'tpl') this.execPlusTemplate(val);
      else if (kind === 'fmt') this.execPlusFormat(val as MarkKind);
    });

    // native hooks
    this.contentDOM.addEventListener('xinlocklite-event-plus', (e) => {
      const btn = (e.target as HTMLElement).closest?.('.cm-plus');
      const lineEl = btn?.closest('.cm-line');
      if (!btn || !lineEl) return;
      const pos = this.view.posAtDOM(lineEl, 0);
      const idx = this.view.state.doc.lineAt(pos).number - 1;
      if (this.plus && this.plus.lineIndex === idx) this.closePlusMenu();
      else this.openPlusMenu(btn as HTMLElement, idx);
    });
    this.contentDOM.addEventListener('xinlocklite-event-div-x', (e) => {
      const btn = (e.target as HTMLElement).closest?.('.cm-div-x');
      const lineEl = btn?.closest('.cm-line');
      if (!btn || !lineEl) return;
      const pos = this.view.posAtDOM(lineEl, 0);
      const idx = this.view.state.doc.lineAt(pos).number - 1;
      this.deleteDividerAt(idx);
    });

    this.contentDOM.addEventListener('focus', () => {
      this.dispatchFocusEffect(true);
    });
    this.contentDOM.addEventListener('blur', () => {
      this.flushTypingCommit();
      this.closeSlash();
      this.closePlusMenu();
      this.dispatchFocusEffect(false);
    });
    this.contentDOM.addEventListener('compositionstart', () => {
      this.composing = true;
      this.closeSlash();
    });
    this.contentDOM.addEventListener('compositionupdate', () => {
      this.composing = true;
    });
    this.contentDOM.addEventListener('compositionend', () => {
      this.composing = false;
      window.setTimeout(() => {
        if (!this.composing) this.updateSlash();
      }, 0);
    });

    this.scrollHandler = () => {
      this.closePlusMenu();
      if (this.slash) this.renderSlashMenu();
    };
    const scroller = this.view.scrollDOM;
    scroller.addEventListener('scroll', this.scrollHandler, { passive: true });
    this.resizeHandler = () => {
      if (this.slash) this.renderSlashMenu();
      if (this.plus) this.closePlusMenu();
    };
    window.addEventListener('resize', this.resizeHandler);
    this.docOutsideHandler = (e) => {
      if (!this.plus) return;
      const t = e.target as HTMLElement;
      if (this.plusEl.contains(t) || t.closest?.('.cm-plus')) return;
      this.closePlusMenu();
    };
    document.addEventListener('mousedown', this.docOutsideHandler, true);

    // 点击纸面 / 行外空白区域进入编辑并把光标放到末尾
 // 记事本式末尾新行 —— 左键单击最后一行底部以下正文区空白 → 末尾新建空文本行并进入编辑。
    // 用 capture 在 CM6 自身 mousedown 之前拦截，命中时 preventDefault + stopPropagation（不把光标放到末行行尾）。
    this.paperDownHandler = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const t = e.target as HTMLElement;
      if (t.closest('.quickbar') || t.closest('.qmenu')) return;
      const excluded =
        t.closest('.cm-line, .cm-gutters, button, a, input, textarea, select, .cm-plus, .cm-div-x') !== null;
      if (!excluded && !this.locked && this.isBelowLastLine(e.clientY)) {
        e.preventDefault();
        e.stopPropagation();
        this.appendNewLineAtEnd();
        return;
      }
      if (!t.closest('.cm-content')) {
        e.preventDefault();
        this.focusAtEnd();
      }
    };
    paperEl.addEventListener('mousedown', this.paperDownHandler, true);

    this.history.reset(initial);
  }

  destroy(): void {
    window.removeEventListener('resize', this.resizeHandler);
    document.removeEventListener('mousedown', this.docOutsideHandler, true);
    if (this.paperDownHandler) {
      this.paperEl.removeEventListener('mousedown', this.paperDownHandler, true);
      this.paperDownHandler = null;
    }
    this.cancelTypingTimer();
    this.view.scrollDOM.removeEventListener('scroll', this.scrollHandler);
    this.slashEl.remove();
    this.plusEl.remove();
    this.view.destroy();
  }

  /* ---------------- helpers ---------------- */

  /** Dispatch focus effect safely: blur/focus can fire synchronously during a CM update (e.g. lock). */
  private dispatchFocusEffect(focused: boolean): void {
    const run = (): void => {
      if (!this.contentDOM.isConnected) return;
      try {
        this.view.dispatch({ effects: setFocusEffect.of(focused) });
      } catch {
        window.setTimeout(run, 0);
      }
    };
    run();
  }

  private tr(raw: string): string {
    return this.callbacks.translate ? this.callbacks.translate(raw) : raw;
  }

  private toast(raw: string): void {
    this.callbacks.toast(this.tr(raw));
  }

  private isComp(): boolean {
    return this.composing || this.view.composing;
  }

  private stateLines(): Line[] {
    return this.view.state.field(linesField);
  }

  private cursorPos(): number {
    return this.view.state.selection.main.head;
  }

  private focus(): void {
    this.view.focus();
  }

  focusAtEnd(): void {
    const end = this.view.state.doc.length;
    this.view.dispatch({ selection: { anchor: end } });
    this.focus();
  }

  focusCursor(lineIdx: number, col: number): void {
    const lines = this.stateLines();
    const pos = lineColToDocPos(lines, lineIdx, col);
    this.view.dispatch({ selection: { anchor: pos } });
    this.focus();
  }

  private blurEditor(): void {
    this.contentDOM.blur();
  }

  /** 整文档替换 + 模型同步（结构操作 / 格式操作 / 撤销重做） */
  private setModelLines(
    next: Line[],
    cursorPos: number,
    opts: { structural?: boolean; undoRedo?: boolean; silent?: boolean } = {},
  ): void {
    const oldText = this.view.state.doc.toString();
    const newText = linesToDocText(next);
    const pos = Math.max(0, Math.min(cursorPos, newText.length));
    const annotations = opts.undoRedo ? [undoRedoAnn.of(true)] : opts.structural ? [structuralAnn.of(true)] : [];
    const prevSuppress = this.suppressChange;
    if (opts.silent) this.suppressChange = true;
    this.view.dispatch({
      changes: oldText === newText ? undefined : { from: 0, to: oldText.length, insert: newText },
      selection: { anchor: pos },
      effects: [setLinesEffect.of(cloneLines(next)), EditorView.scrollIntoView(pos, { y: 'nearest' })],
      annotations,
    });
    this.suppressChange = prevSuppress;
    if (opts.structural) this.closeSlash();
  }

  /* ---------------- build extensions ---------------- */

  private buildKeymap(): KeyBinding[] {
    return [
      {
        key: 'Ctrl-Enter',
        run: (view) => {
          if (this.isComp()) return false;
          // 行首 / 面板打开时不拦截（交还给 / 面板，不触发末尾新行）
          if (this.slash) return false;
          this.appendNewLineAtEnd();
          return true;
        },
      },
      {
        key: 'Enter',
        run: (view) => {
          if (this.isComp()) return false;
          if (this.slash) {
            if (this.slash.items.length) {
              const item = this.slash.items[this.slash.idx];
              if (item) this.execSlashItem(item);
            }
            return true;
          }
          return this.handleEnter(view);
        },
      },
      {
        key: 'Tab',
        run: (view) => {
          if (this.isComp()) return false;
          if (this.slash) {
            if (this.slash.items.length) {
              const item = this.slash.items[this.slash.idx];
              if (item) this.execSlashItem(item);
            }
            return true;
          }
          return false;
        },
      },
      {
        key: 'Backspace',
        run: (view) => {
          if (this.isComp()) return false;
          const sel = view.state.selection.main;
          if (!sel.empty) return false;
          const dl = view.state.doc.lineAt(sel.head);
          if (sel.head !== dl.from) return false;
          if (dl.number === 1) return true;
          const lines = view.state.field(linesField);
          const prev = lines[dl.number - 2];
          if (prev && prev.kind === 'divider') {
            this.deleteDividerAt(dl.number - 2);
            return true;
          }
          view.dispatch({
            changes: { from: dl.from - 1, to: dl.from, insert: '' },
            selection: { anchor: dl.from - 1 },
            annotations: structuralAnn.of(true),
            userEvent: 'delete.backward',
          });
          return true;
        },
      },
      {
        key: 'Delete',
        run: (view) => {
          if (this.isComp()) return false;
          const sel = view.state.selection.main;
          if (!sel.empty) return false;
          const dl = view.state.doc.lineAt(sel.head);
          if (sel.head !== dl.to) return false;
          if (dl.number >= view.state.doc.lines) return true;
          const lines = view.state.field(linesField);
          const nextLine = lines[dl.number];
          if (nextLine && nextLine.kind === 'divider') {
            this.deleteDividerAt(dl.number);
            return true;
          }
          const next = view.state.doc.line(dl.number + 1);
          view.dispatch({
            changes: { from: dl.to, to: next.from, insert: '' },
            selection: { anchor: dl.to },
            annotations: structuralAnn.of(true),
            userEvent: 'delete.forward',
          });
          return true;
        },
      },
      {
        key: 'ArrowDown',
        run: (view) => {
          if (this.isComp()) return false;
          if (!this.slash || !this.slash.items.length) return false;
          this.slash.idx = (this.slash.idx + 1) % this.slash.items.length;
          this.renderSlashMenu();
          return true;
        },
      },
      {
        key: 'ArrowUp',
        run: (view) => {
          if (this.isComp()) return false;
          if (!this.slash || !this.slash.items.length) return false;
          const n = this.slash.items.length;
          this.slash.idx = (this.slash.idx + n - 1) % n;
          this.renderSlashMenu();
          return true;
        },
      },
      {
        key: 'Escape',
        run: (view) => {
          if (this.slash) {
            this.closeSlash();
            return true;
          }
          if (this.plus) {
            this.closePlusMenu();
            return true;
          }
          return false;
        },
      },
    ];
  }

  /** True when a non-structural transaction fully covers at least one divider line. */
  private transactionCrossesDivider(state: EditorState, tr: Transaction): boolean {
    if (!tr.docChanged) return false;
    const lines = state.field(linesField);
    const doc = state.doc;
    let crossed = false;
    tr.changes.iterChanges((fromA, toA) => {
      if (toA <= fromA) return;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].kind !== 'divider') continue;
        const dl = doc.line(i + 1);
        if (!dl) continue;
        if (fromA <= dl.from && toA >= dl.to) crossed = true;
      }
    });
    return crossed;
  }

  private filterTransaction(tr: Transaction): Transaction | readonly Transaction[] {
    if (!tr.docChanged) return tr;
    // 模型级整文档替换（setLines / 撤销重做 / 结构操作 / 格式操作）始终放行
    if (
      tr.annotation(structuralAnn) ||
      tr.annotation(undoRedoAnn) ||
      tr.effects.some((e) => e.is(setLinesEffect))
    ) {
      return tr;
    }
    let bad = false;
    const lines = tr.startState.field(linesField);
    const doc = tr.startState.doc;
    tr.changes.iterChanges((fromA, toA) => {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].kind !== 'divider') continue;
        const dl = doc.line(i + 1);
        if (!dl) continue;
        const touches = fromA < dl.to && toA > dl.from;
        const coversWholeDivider = fromA <= dl.from && toA >= dl.to && toA > fromA;
        const insertInside = fromA === toA && fromA >= dl.from && fromA <= dl.to;
        if ((touches && !coversWholeDivider) || insertInside) bad = true;
      }
    });
    return bad ? [] : tr;
  }

  private buildDividerRanges(state: EditorState): RangeSet<Decoration> {
    const lines = state.field(linesField);
    const ranges: Range<Decoration>[] = [];
    const n = Math.min(lines.length, state.doc.lines);
    for (let i = 0; i < n; i++) {
      if (lines[i].kind !== 'divider') continue;
      const dl = state.doc.line(i + 1);
      ranges.push(Decoration.mark({ class: 'cm-divider-atomic' }).range(dl.from, dl.to));
    }
    return Decoration.set(ranges, true);
  }

  private buildDecorations(state: EditorState): DecorationSet {
    const lines = state.field(linesField);
    const ui = state.field(uiField);
    const focused = state.field(focusField);
    const doc = state.doc;
    const main = state.selection.main;
    const cursorLine = doc.lineAt(main.head).number - 1;
    const ranges: Range<Decoration>[] = [];
    let hitSeq = 0;
    const n = Math.min(lines.length, doc.lines);
    for (let i = 0; i < n; i++) {
      const m = lines[i];
      const dl = doc.line(i + 1);
      if (m.kind === 'divider') {
        ranges.push(Decoration.line({ class: 'cm-divider-line' }).range(dl.from));
        ranges.push(Decoration.replace({ widget: this.dividerWidget }).range(dl.from, dl.to));
        continue;
      }
      let cls = 'cm-text-line';
      if (m.old) cls += ' cm-old';
      if (i === cursorLine) cls += ' cm-cursor-line';
      ranges.push(Decoration.line({ class: cls }).range(dl.from));
      ranges.push(Decoration.widget({ widget: this.plusWidget, side: -1 }).range(dl.from));

      const editingPlain = ui.baseline && focused && i === cursorLine && main.empty;
      if (!editingPlain) {
        for (const r of m.styles ?? []) {
          if (r.e <= r.s) continue;
          const from = dl.from + Math.min(r.s, dl.length);
          const to = dl.from + Math.min(r.e, dl.length);
          if (to > from) ranges.push(Decoration.mark({ class: 'cm-fm cm-fm-' + r.k }).range(from, to));
        }
        const raw = m.text;
        if (raw) {
          const dm = DATE_LINE_RE.exec(raw);
          if (dm) {
            ranges.push(Decoration.mark({ class: 'cm-dt' }).range(dl.from, dl.from + dm[1].length));
            const restStart = dm[1].length + dm[2].length;
            if (restStart < raw.length) {
              ranges.push(Decoration.mark({ class: 'cm-etitle' }).range(dl.from + restStart, dl.from + raw.length));
            }
          } else {
            const tag = parseTag(raw);
            if (tag) {
              ranges.push(Decoration.mark({ class: 'cm-lbl' }).range(dl.from, dl.from + Math.min(tag.labelLen, raw.length)));
              if (tag.value.length && tag.labelLen < raw.length) {
                const valCls = tag.name === '密码' ? 'cm-val cm-val-mono' : 'cm-val';
                ranges.push(Decoration.mark({ class: valCls }).range(dl.from + tag.labelLen, dl.from + raw.length));
              }
            }
          }
        }
      }
      if (ui.search) {
        for (const hit of searchHitsInLine(m.text, ui.search)) {
          const cls = hitSeq === ui.searchHit ? 'cm-search-hit cm-search-hit-current' : 'cm-search-hit';
          ranges.push(Decoration.mark({ class: cls }).range(dl.from + hit.s, dl.from + hit.e));
          hitSeq += 1;
        }
      }
    }
    return Decoration.set(ranges, true);
  }

  /* ---------------- updates ---------------- */

  private onUpdate(update: { docChanged: boolean; startState: EditorState; transactions: readonly any[]; state: EditorState }): void {
    const lines = this.stateLines();
    const main = update.state.selection.main;
    const dl = update.state.doc.lineAt(main.head);
    this.lastLineIndex = Math.max(0, Math.min(lines.length - 1, dl.number - 1));

    let structural = false;
    let undoRedo = false;
    for (const tr of update.transactions) {
      if (tr.annotation(structuralAnn)) structural = true;
      if (tr.annotation(undoRedoAnn)) undoRedo = true;
    }
    // a selection delete/replace that fully covers a divider line is a structural
    // operation (linesField rebuilds the merged text lines via applyChangeToLines).
    if (!structural && !undoRedo && update.docChanged) {
      for (const tr of update.transactions) {
        if (this.transactionCrossesDivider(update.startState, tr)) structural = true;
      }
    }
    if (structural) {
      const hadTypingCommit = this.typingTimer !== null;
      this.cancelTypingTimer();
      // keep the pre-operation typed text as its own undo step so one undo only
      // removes the structural operation (Enter / format / divider / paste / setLines).
      if (hadTypingCommit) this.history.commit(update.startState.field(linesField));
      this.history.commit(lines);
    } else if (update.docChanged && !undoRedo) {
      this.scheduleTypingCommit();
    }

    if (!this.isComp()) this.updateSlash();
    else this.closeSlash();
    if (this.plus) {
      // doc changed → close plus menu to stay consistent
      if (update.docChanged) this.closePlusMenu();
    }
 // only real document changes mark the session dirty/edit-notify.
    // Selection / decoration / line-number toggles must not trigger autosave.
    if (!this.suppressChange && (update.docChanged || structural || undoRedo)) this.callbacks.onChange();
    if ((update.transactions.some((tr) => tr.selection !== undefined) || update.docChanged) && this.view.hasFocus && !this.suppressChange) {
      this.lineTouched = true;
    }
  }

  private scheduleTypingCommit(): void {
    this.cancelTypingTimer();
    this.typingTimer = setTimeout(() => {
      this.typingTimer = null;
      this.history.commit(this.stateLines());
    }, 450);
  }

  private cancelTypingTimer(): void {
    if (this.typingTimer !== null) {
      clearTimeout(this.typingTimer);
      this.typingTimer = null;
    }
  }

  private flushTypingCommit(): void {
    if (this.typingTimer !== null) {
      this.cancelTypingTimer();
      this.history.commit(this.stateLines());
    }
  }

  /* ---------------- selection / clipboard ---------------- */

  private getSelectionText(): string {
    const state = this.view.state;
    const sel = state.selection.main;
    if (sel.empty) return '';
    const lines = state.field(linesField);
    const from = sel.from;
    const to = sel.to;
    const l1 = state.doc.lineAt(from);
    const l2 = state.doc.lineAt(to);
    const out: string[] = [];
    for (let n = l1.number; n <= l2.number; n++) {
      const dl = state.doc.line(n);
      const m = lines[n - 1];
      if (!m) {
        out.push(dl.text);
        continue;
      }
      if (m.kind === 'divider') {
        if (n === l1.number && n === l2.number && from === dl.to) continue;
        out.push('---');
        continue;
      }
      const s = n === l1.number ? from - dl.from : 0;
      const e = n === l2.number ? to - dl.from : m.text.length;
      out.push(m.text.slice(Math.max(0, s), Math.min(m.text.length, e)));
    }
    return out.join('\n');
  }

  getPlainText(): string {
    return exportPlainText(this.stateLines());
  }

  getLines(): Line[] {
    return cloneLines(this.stateLines());
  }

  private deleteSelection(): void {
    const state = this.view.state;
    const sel = state.selection.main;
    if (sel.empty) return;
    const lines = cloneLines(state.field(linesField));
    applyChangeToLines(lines, sel.from, sel.to, '');
    this.setModelLines(lines, sel.from, { structural: true });
  }

  pasteText(text: string, _source: 'paste' | 'api' = 'api'): void {
    const state = this.view.state;
    const sel = state.selection.main;
    const lines = cloneLines(state.field(linesField));
    const cursor = pasteTextAt(lines, sel.from, sel.to, text);
    if (!cursor) return;
    const pos = lineColToDocPos(lines, cursor.line, cursor.col);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
  }

  getLastCopiedText(): string {
    return this.lastCopiedText;
  }

  selectAll(): void {
    const len = this.view.state.doc.length;
    this.view.dispatch({ selection: { anchor: 0, head: len } });
    this.focus();
  }

  /* ---------------- formatting ---------------- */

  applyFormat(kind: MarkKind): void {
    const state = this.view.state;
    const focused = this.view.hasFocus;
    const lines = cloneLines(state.field(linesField));
    const label = FORMAT_NAMES[kind];
    interface Target {
      lineIdx: number;
      s: number;
      e: number;
    }
    const targets: Target[] = [];
    let hasSelection = false;

    if (focused) {
      const main = state.selection.main;
      if (!main.empty) {
        hasSelection = true;
        const l1 = state.doc.lineAt(main.from).number - 1;
        const l2 = state.doc.lineAt(main.to).number - 1;
        for (let i = l1; i <= l2; i++) {
          const m = lines[i];
          if (!m || m.kind !== 'text') continue;
          const dl = state.doc.line(i + 1);
          const s = i === l1 ? main.from - dl.from : 0;
          const e = i === l2 ? main.to - dl.from : m.text.length;
          if (e > s) targets.push({ lineIdx: i, s, e });
        }
      } else {
        const i = state.doc.lineAt(main.head).number - 1;
        const m = lines[i];
        if (m && m.kind === 'text' && m.text.length > 0) targets.push({ lineIdx: i, s: 0, e: m.text.length });
        else if (m && m.kind === 'text') {
          this.toast('这一行还是空的，先写点内容');
          return;
        }
      }
    } else {
      const i = Math.max(0, Math.min(lines.length - 1, this.lastLineIndex));
      const m = lines[i];
      if (m && m.kind === 'text' && m.text.length > 0) targets.push({ lineIdx: i, s: 0, e: m.text.length });
      else {
        this.toast('这一行还是空的，先写点内容');
        return;
      }
    }

    if (!targets.length) {
      this.toast(hasSelection ? '没有可格式化的文字' : '这一行还是空的，先写点内容');
      return;
    }
    const all = targets.every((t) => rangeAllMark(lines[t.lineIdx], kind, t.s, t.e));
    for (const t of targets) {
      if (all) removeMark(lines[t.lineIdx], kind, t.s, t.e);
      else addMark(lines[t.lineIdx], kind, t.s, t.e);
    }
    const last = targets[targets.length - 1];
    const cursorPos = lineColToDocPos(lines, last.lineIdx, last.e);
    this.setModelLines(lines, cursorPos, { structural: true });
    this.lastLineIndex = last.lineIdx;
    if (this.callbacks.getBaseline()) this.blurEditor();
    else this.focus();
    if (!hasSelection) this.toast(all ? `已取消${label}` : `已${label}整行`);
    else this.toast(all ? `已取消${label}（选区）` : `已${label}所选文字`);
  }

  /* ---------------- structural ops ---------------- */

  private handleEnter(view: EditorView): boolean {
    const state = view.state;
    const lines = cloneLines(state.field(linesField));
    const main = state.selection.main;
    let from = main.from;
    if (!main.empty) {
      applyChangeToLines(lines, main.from, main.to, '');
      from = main.from;
    }
    const lc = docPosToLineCol(lines, Math.min(from, linesToDocText(lines).length));
    const res = splitLineAt(lines, lc.line, lc.col);
    if (!res) return false;
    const cursorPos = lineColToDocPos(lines, res.cursor.line, res.cursor.col);
    this.setModelLines(lines, cursorPos, { structural: true });
    if (res.convergedToDivider) this.toast('已转为分隔线');
    return true;
  }

 /* ---------------- 记事本式末尾新行 / 快捷分隔线 ---------------- */

  /** 最后一行渲染块底部（视口坐标）；用于判断点击是否在最后一行下方空白处。 */
  private isBelowLastLine(clientY: number): boolean {
    const doc = this.view.state.doc;
    const last = doc.line(doc.lines);
    const block = this.view.lineBlockAt(last.from);
    return clientY >= this.view.documentTop + block.bottom;
  }

  /**
 * 末尾新行（appendNewLineAtEnd）：最后一行已是空文本行 → 直接编辑该空行（不重复加行）；
   * 否则在末尾追加空文本行并进入编辑。仅供已解锁主界面使用。
   */
  appendNewLineAtEnd(): void {
    if (this.locked) return;
    this.closePlusMenu();
    this.closeSlash();
    this.flushTypingCommit();
    const lines = cloneLines(this.stateLines());
    const lastIdx = lines.length - 1;
    const last = lines[lastIdx];
    if (last && last.kind === 'text' && (last.text ?? '') === '') {
      const pos = lineColToDocPos(lines, lastIdx, 0);
      this.view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'nearest' }),
      });
      this.focus();
      this.lastLineIndex = lastIdx;
      this.lineTouched = true;
      return;
    }
    lines.push(textLine(''));
    const pos = lineColToDocPos(lines, lines.length - 1, 0);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.lastLineIndex = lines.length - 1;
    this.lineTouched = true;
  }

  /**
 * 快捷插入分隔线（insertDividerQuick）
   * 目标行优先级：指定行 → 当前编辑/焦点行 → 最近操作行；有文本行目标 → 空行替换 / 有内容行其后插入；
   * 无目标行（或目标为分隔线）→ 末尾兜底（无行 → 分隔线+空行；末行分隔线 → 只加空行；
   * 末行空文本 → 替换；否则 → 末尾分隔线+空行）。
   */
  insertDividerQuick(lineIdx?: number): void {
    if (this.locked) return;
    this.closePlusMenu();
    this.closeSlash();
    this.flushTypingCommit();
    const lines = cloneLines(this.stateLines());
    const valid = (i: number): number | null => (i >= 0 && i < lines.length ? i : null);
    let ti: number | null = null;
    if (typeof lineIdx === 'number') ti = valid(lineIdx);
    if (ti === null && this.view.hasFocus) ti = valid(this.currentLineIndex());
    if (ti === null && this.lineTouched) ti = valid(this.lastLineIndex);
    const target = ti !== null ? lines[ti] : null;
    if (ti !== null && target && target.kind === 'text') {
      const cur = insertDividerAtLines(lines, ti);
      const pos = lineColToDocPos(lines, cur.line, cur.col);
      this.setModelLines(lines, pos, { structural: true });
      this.focus();
      this.lastLineIndex = cur.line;
      this.lineTouched = true;
      this.toast('已插入分隔线');
      return;
    }
    const last = lines[lines.length - 1];
    if (!last) {
      lines.push(dividerLine(), textLine(''));
    } else if (last.kind === 'divider') {
      lines.push(textLine(''));
    } else if (last.kind === 'text' && (last.text ?? '').trim() === '') {
      lines.splice(lines.length - 1, 1, dividerLine(), textLine(''));
    } else {
      lines.push(dividerLine(), textLine(''));
    }
    const curLine = lines.length - 1;
    const pos = lineColToDocPos(lines, curLine, 0);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.lastLineIndex = curLine;
    this.lineTouched = true;
    this.toast('已插入分隔线');
  }

  currentLineIndex(): number {
    if (this.view.hasFocus) {
      const dl = this.view.state.doc.lineAt(this.cursorPos());
      return dl.number - 1;
    }
    const lines = this.stateLines();
    return Math.max(0, Math.min(lines.length - 1, this.lastLineIndex));
  }

  deleteDividerAt(idx: number): void {
    const lines = cloneLines(this.stateLines());
    if (!lines[idx] || lines[idx].kind !== 'divider') return;
    deleteLineAt(lines, idx);
    const target = Math.min(idx, lines.length - 1);
    const pos = lineColToDocPos(lines, target, 0);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.toast('已删除分隔线');
  }

  insertDivider(): void {
    const state = this.view.state;
    const lines = cloneLines(state.field(linesField));
    const idx = this.currentLineIndex();
    // 若光标不在首行且编辑器失焦，使用 lastLineIndex；空文档也有 1 行
    const cur = insertDividerAtLines(lines, idx);
    const pos = lineColToDocPos(lines, cur.line, cur.col);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.toast('已插入分隔线');
  }

  strikeCurrent(): void {
    const lines = cloneLines(this.stateLines());
    const idx = this.currentLineIndex();
    const res = strikeAndContinue(lines, idx);
    if (!res.ok) {
      if (res.message) this.toast(res.message);
      return;
    }
    const pos = lineColToDocPos(lines, idx + 1, res.prefix.length);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.toast(res.message);
  }

  /* ---------------- quick insert / templates ---------------- */

  quickInsertToken(tokenText: string): void {
    const lines = cloneLines(this.stateLines());
    let lineIdx = this.currentLineIndex();
    let offset = lines[lineIdx]?.text.length ?? 0;
    if (this.plus) {
      lineIdx = Math.max(0, Math.min(lines.length - 1, this.plus.lineIndex));
      offset = lines[lineIdx]?.text.length ?? 0;
      this.closePlusMenu();
    } else if (this.view.hasFocus) {
      const sel = this.view.state.selection.main;
      lineIdx = this.view.state.doc.lineAt(sel.head).number - 1;
      const dl = this.view.state.doc.line(lineIdx + 1);
      offset = sel.head - dl.from;
    }
    const res = quickInsertTokenAt(lines, lineIdx, offset, tokenText);
    if (!res) return;
    const pos = lineColToDocPos(lines, res.cursor.line, res.cursor.col);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
  }

  quickInsertTemplate(tplId = 'ai'): void {
    const lines = cloneLines(this.stateLines());
    let lineIdx = this.currentLineIndex();
    if (this.plus) {
      lineIdx = Math.max(0, Math.min(lines.length - 1, this.plus.lineIndex));
      this.closePlusMenu();
    }
    const tpl = TEMPLATES.find((t) => t.id === tplId);
    const parts = templateLines(tplId, this.callbacks.getToday(), this.callbacks.getLang());
    if (!parts.length) return;
    const res = insertTemplateLines(lines, lineIdx, parts);
    if (!res) return;
    const pos = lineColToDocPos(lines, res.cursor.line, res.cursor.col);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.toast(`已插入「${tpl ? (this.callbacks.getLang() === 'en' ? tpl.en : tpl.name) : '模版'}」模版`);
  }

  /* ---------------- menus ---------------- */

  private updateSlash(): void {
    if (!this.view.hasFocus) {
      this.closeSlash();
      return;
    }
    if (this.isComp()) {
      this.closeSlash();
      return;
    }
    const state = this.view.state;
    const main = state.selection.main;
    if (!main.empty) {
      this.closeSlash();
      return;
    }
    const dl = state.doc.lineAt(main.head);
    const lineIdx = dl.number - 1;
    const lines = state.field(linesField);
    if (!lines[lineIdx] || lines[lineIdx].kind !== 'text') {
      this.closeSlash();
      return;
    }
    const col = main.head - dl.from;
    const before = dl.text.slice(0, col);
    const m = matchSlash(before);
    if (!m) {
      this.closeSlash();
      return;
    }
    const items = filterSlash(m.query, this.quickOrder());
    const same = this.slash && this.slash.lineIndex === lineIdx && this.slash.start === m.start;
    const idx = same ? Math.min(this.slash!.idx, Math.max(0, items.length - 1)) : 0;
    this.slash = { lineIndex: lineIdx, start: m.start, query: m.query, items, idx: Math.max(0, idx) };
    this.renderSlashMenu();
  }

  private renderSlashMenu(): void {
    if (!this.slash) {
      this.slashEl.hidden = true;
      return;
    }
    const st = this.slash;
    this.slashEl.innerHTML = '';
    const head = document.createElement('span');
    head.className = 'qmenu-h';
    head.textContent = this.tr('快捷命令') + ' /' + st.query;
    this.slashEl.appendChild(head);
    if (!st.items.length) {
      const empty = document.createElement('div');
      empty.className = 'qmenu-empty';
      empty.textContent = this.tr('没有匹配的命令 · Esc 退出');
      this.slashEl.appendChild(empty);
    } else {
      st.items.forEach((it, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'qmenu-item' + (i === st.idx ? ' sel' : '');
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', i === st.idx ? 'true' : 'false');
        btn.dataset.idx = String(i);
        if (it.type === 'fmt') btn.dataset.fmt = it.k;
        const qi = document.createElement('span');
        qi.className = 'qi';
        qi.textContent = it.icon;
        const qn = document.createElement('span');
        qn.className = 'qn';
        qn.textContent = this.tr(it.name);
        const qh = document.createElement('span');
        qh.className = 'qh';
        qh.textContent = this.tr(it.hint);
        btn.append(qi, qn, qh);
        this.slashEl.appendChild(btn);
      });
    }
    this.slashEl.hidden = false;
    const c = this.view.coordsAtPos(this.cursorPos());
    if (c) {
      this.positionMenu(this.slashEl, { left: c.left, top: c.top, bottom: c.bottom }, false);
    } else {
      this.positionMenu(this.slashEl, null, false);
    }
  }

  private execSlashItem(item: SlashItem): void {
    if (!this.slash) return;
    const st = this.slash;
    const state = this.view.state;
    const head = state.selection.main.head;
    const dl = state.doc.lineAt(head);
    const lineIdx = dl.number - 1;
    const lines = cloneLines(state.field(linesField));
    const line = lines[lineIdx];
    if (!line || line.kind !== 'text') {
      this.closeSlash();
      return;
    }
    const col = head - dl.from;
    const start = Math.max(0, Math.min(st.start, col));
    const abs = lineStarts(lines)[lineIdx];
    this.closeSlash();
    if (item.type === 'tok') {
      const tok = allTokens().find((t) => t.id === item.id);
      if (!tok) return;
      if (tok.action === 'newline') {
 // 清掉 / 命令文本；该行只剩空且非唯一行 → 删除该行；再末尾新行
        const rawText = line.text ?? '';
        const rest = rawText.slice(0, start) + rawText.slice(col);
        if (rest.trim() === '' && lines.length > 1) {
          deleteLineAt(lines, lineIdx);
          const target = Math.min(lineIdx, lines.length - 1);
          const p = lineColToDocPos(lines, target, 0);
          this.setModelLines(lines, p, { structural: true });
        } else {
          applyChangeToLines(lines, abs + start, abs + col, '');
          const p = lineColToDocPos(lines, lineIdx, start);
          this.setModelLines(lines, p, { structural: true });
        }
        this.appendNewLineAtEnd();
        return;
      }
      if (tok.action === 'divider') {
 // 清掉 / 命令文本后按 insertDividerQuick(该行) 插入
        applyChangeToLines(lines, abs + start, abs + col, '');
        const p = lineColToDocPos(lines, lineIdx, start);
        this.setModelLines(lines, p, { structural: true });
        this.insertDividerQuick(lineIdx);
        return;
      }
      const text = tokenInsertText(tok, this.callbacks.getToday(), this.callbacks.getLang());
      applyChangeToLines(lines, abs + start, abs + col, text);
      const pos = abs + start + text.length;
      this.setModelLines(lines, pos, { structural: true });
      this.focus();
      return;
    }
    if (item.type === 'tpl') {
      applyChangeToLines(lines, abs + start, abs + col, '');
      const parts = templateLines(item.id, this.callbacks.getToday(), this.callbacks.getLang());
      if (!parts.length) return;
      const res = insertTemplateLines(lines, lineIdx, parts);
      if (!res) return;
      const pos = lineColToDocPos(lines, res.cursor.line, res.cursor.col);
      this.setModelLines(lines, pos, { structural: true });
      this.focus();
      this.toast(`已插入「${item.name}」模版`);
      return;
    }
    // format
    applyChangeToLines(lines, abs + start, abs + col, '');
    const l = lines[lineIdx];
    if (!l || l.kind !== 'text' || l.text.trim() === '') {
      this.setModelLines(lines, abs + start, { structural: true });
      this.toast('这一行还是空的，先写点内容');
      return;
    }
    const all = rangeAllMark(l, item.k, 0, l.text.length);
    if (all) removeMark(l, item.k, 0, l.text.length);
    else addMark(l, item.k, 0, l.text.length);
    const cursorPos = lineColToDocPos(lines, lineIdx, l.text.length);
    this.setModelLines(lines, cursorPos, { structural: true });
    this.lastLineIndex = lineIdx;
    if (this.callbacks.getBaseline()) this.blurEditor();
    else this.focus();
    this.toast(all ? `已取消${item.name}` : `已${item.name}整行`);
  }

  private quickOrder(): readonly string[] {
    return this.callbacks.getQuickOrder?.() ?? DEFAULT_QUICK_ORDER;
  }

  /** Re-render open command menus after the toolbar order changes. */
  refreshQuickOrder(): void {
    if (this.plus && this.plusBtn) {
      this.openPlusMenu(this.plusBtn, this.plus.lineIndex);
      return;
    }
    if (!this.slash) return;
    const items = filterSlash(this.slash.query, this.quickOrder());
    const idx = Math.min(this.slash.idx, Math.max(0, items.length - 1));
    this.slash = { ...this.slash, items, idx: Math.max(0, idx) };
    this.renderSlashMenu();
  }

  private openPlusMenu(btn: HTMLElement, lineIndex: number): void {
    this.closeSlash();
    this.plus = { lineIndex };
    this.plusBtn = btn;
    const el = this.plusEl;
    el.innerHTML = '';
    const addHeader = (text: string) => {
      const h = document.createElement('span');
      h.className = 'qmenu-h';
      h.textContent = text;
      el.appendChild(h);
    };
    const addSep = () => {
      const s = document.createElement('div');
      s.className = 'qmenu-sep';
      el.appendChild(s);
    };
    const addItem = (kind: string, val: string, icon: string, name: string, hint: string, extraClass = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'qmenu-item' + extraClass;
      b.setAttribute('role', 'menuitem');
      b.dataset.kind = kind;
      b.dataset.val = val;
      const qi = document.createElement('span');
      qi.className = 'qi';
      qi.textContent = icon;
      const qn = document.createElement('span');
      qn.className = 'qn';
      qn.textContent = name;
      const qh = document.createElement('span');
      qh.className = 'qh';
      qh.textContent = hint;
      b.append(qi, qn, qh);
      el.appendChild(b);
    };
    const headers = { token: '快捷输入', template: '快捷模版', format: '整行格式' } as const;
    let lastKind: keyof typeof headers | null = null;
    for (const item of quickCommands(this.quickOrder())) {
      if (item.kind !== lastKind) {
        if (lastKind) addSep();
        addHeader(this.tr(headers[item.kind]));
        lastKind = item.kind;
      }
      if (item.kind === 'token') {
        const t = item.token;
        const hintRaw = t.action ? tokenHint(t, true) : t.insert === 'date' ? '今天' : (t.insert ?? '');
        addItem('tok', t.id, tokenIcon(t), this.tr(t.name), this.tr(hintRaw));
      } else if (item.kind === 'template') {
        const t = item.template;
        addItem('tpl', t.id, t.icon, this.callbacks.getLang() === 'en' ? t.en : t.name, this.tr('5 行模版'));
      } else {
        const f = item.format;
        addItem('fmt', f.k, f.ico, this.tr(f.name), this.tr('整行'), f.k === 'i' ? ' qi-i' : '');
      }
    }
    el.hidden = false;
    const r = btn.getBoundingClientRect();
    this.positionMenu(el, { left: r.left, top: r.top, bottom: r.bottom }, true);
  }

  closePlusMenu(): void {
    if (!this.plus) return;
    this.plus = null;
    this.plusBtn = null;
    this.plusEl.hidden = true;
    this.plusEl.innerHTML = '';
  }

  private positionMenu(el: HTMLElement, anchor: { left: number; top: number; bottom: number } | null, alignLeft: boolean): void {
    const mw = el.offsetWidth;
    const mh = el.offsetHeight;
    let left = anchor ? anchor.left : 16;
    let top = anchor ? anchor.bottom + 6 : 16;
    if (alignLeft) left = anchor ? anchor.left : 16;
    if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
    if (left < 8) left = 8;
    if (top + mh > window.innerHeight - 8) top = anchor ? Math.max(8, anchor.top - mh - 6) : Math.max(8, window.innerHeight - mh - 8);
    if (top < 8) top = 8;
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  private execPlusToken(tokenId: string): void {
    if (!this.plus) return;
    const lineIdx = this.plus.lineIndex;
    this.closePlusMenu();
    const tok = allTokens().find((t) => t.id === tokenId);
    if (!tok) return;
    if (tok.action === 'newline') {
      this.appendNewLineAtEnd();
      return;
    }
    if (tok.action === 'divider') {
      this.insertDividerQuick(lineIdx);
      return;
    }
    const lines = cloneLines(this.stateLines());
    const li = Math.max(0, Math.min(lines.length - 1, lineIdx));
    const line = lines[li];
    if (!line || line.kind !== 'text') return;
    const text = tokenInsertText(tok, this.callbacks.getToday(), this.callbacks.getLang());
    const res = quickInsertTokenAt(lines, li, line.text.length, text);
    if (!res) return;
    const pos = lineColToDocPos(lines, res.cursor.line, res.cursor.col);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
  }

  private execPlusTemplate(tplId: string): void {
    if (!this.plus) return;
    const lineIdx = this.plus.lineIndex;
    this.closePlusMenu();
    const tpl = TEMPLATES.find((t) => t.id === tplId);
    const parts = templateLines(tplId, this.callbacks.getToday(), this.callbacks.getLang());
    if (!parts.length) return;
    const lines = cloneLines(this.stateLines());
    const li = Math.max(0, Math.min(lines.length - 1, lineIdx));
    const res = insertTemplateLines(lines, li, parts);
    if (!res) return;
    const pos = lineColToDocPos(lines, res.cursor.line, res.cursor.col);
    this.setModelLines(lines, pos, { structural: true });
    this.focus();
    this.toast(`已插入「${tpl ? (this.callbacks.getLang() === 'en' ? tpl.en : tpl.name) : '模版'}」模版`);
  }

  private execPlusFormat(kind: MarkKind): void {
    if (!this.plus) return;
    const lineIdx = this.plus.lineIndex;
    this.closePlusMenu();
    const lines = cloneLines(this.stateLines());
    const li = Math.max(0, Math.min(lines.length - 1, lineIdx));
    const line = lines[li];
    if (!line || line.kind !== 'text') return;
    if (!line.text.trim()) {
      this.toast('这一行还是空的，先写点内容');
      return;
    }
    const all = rangeAllMark(line, kind, 0, line.text.length);
    if (all) removeMark(line, kind, 0, line.text.length);
    else addMark(line, kind, 0, line.text.length);
    const pos = lineColToDocPos(lines, li, line.text.length);
    this.setModelLines(lines, pos, { structural: true });
    this.lastLineIndex = li;
    if (this.callbacks.getBaseline()) this.blurEditor();
    else this.focus();
    const label = FORMAT_NAMES[kind];
    this.toast(all ? `已取消${label}` : `已${label}整行`);
  }

  closeSlash(): void {
    if (!this.slash) return;
    this.slash = null;
    this.slashEl.hidden = true;
    this.slashEl.innerHTML = '';
  }

  getSlashState(): SlashState | null {
    return this.slash ? { ...this.slash, items: [...this.slash.items] } : null;
  }

  /* ---------------- undo / redo ---------------- */

  undo(): void {
    if (this.typingTimer !== null) this.flushTypingCommit();
    const lines = this.history.undo();
    if (!lines) {
      this.toast('没有可撤销的操作');
      return;
    }
    const pos = Math.min(this.cursorPos(), linesToDocText(lines).length);
    this.setModelLines(lines, pos, { undoRedo: true });
  }

  redo(): void {
    if (this.typingTimer !== null) this.flushTypingCommit();
    const lines = this.history.redo();
    if (!lines) {
      this.toast('没有可重做的操作');
      return;
    }
    const pos = Math.min(this.cursorPos(), linesToDocText(lines).length);
    this.setModelLines(lines, pos, { undoRedo: true });
  }

  clearHistory(): void {
    this.cancelTypingTimer();
    this.history.reset(this.stateLines());
  }

  /* ---------------- UI / settings ---------------- */

  setLines(lines: Line[], resetHistory = true, silent = false): void {
    if (!resetHistory) this.flushTypingCommit();
    this.cancelTypingTimer();
    this.closeSlash();
    this.closePlusMenu();
    const safe = lines.length ? cloneLines(lines) : [textLine('')];
    this.setModelLines(safe, 0, { undoRedo: true, silent });
    this.lastLineIndex = 0;
    this.lineTouched = false;
    if (resetHistory) this.history.reset(safe);
    else this.history.commit(safe);
  }

 /** Lock screen API : clear editor + undo stack and stop editing. */
  lockAndClear(): void {
    this.cancelTypingTimer();
    this.closeSlash();
    this.closePlusMenu();
    this.locked = true;
    this.view.dispatch({ effects: this.lockCompartment.reconfigure([EditorState.readOnly.of(true), EditorView.editable.of(false)]) });
    this.setLines([textLine('')], true, true);
    this.clearHistory();
    this.blurEditor();
  }

 /** Clear editor content + undo history without locking . */
  clearDoc(): void {
    this.setLines([textLine('')], true, true);
    this.clearHistory();
  }

  setLocked(locked: boolean): void {
    this.locked = locked;
    this.view.dispatch({
      effects: this.lockCompartment.reconfigure(locked ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
    });
    if (locked) this.blurEditor();
  }

  isLocked(): boolean {
    return this.locked;
  }

  /** Update UI strings (placeholder / aria labels / open menus) after a language switch. */
  refreshLocale(): void {
    this.lang = this.callbacks.getLang();
    this.view.dispatch({
      effects: this.placeholderCompartment.reconfigure(
        placeholder(this.tr('在这里写点什么… 直接输入或粘贴；输入 / 呼出快捷命令')),
      ),
    });
    this.slashEl.setAttribute('aria-label', this.tr('快捷命令'));
    this.plusEl.setAttribute('aria-label', this.tr('本行快捷输入'));
 // gutter widgets keep their DOM across locale switches (eq() => true),
    // so refresh their aria-label/title explicitly.
    for (const el of Array.from(this.paperEl.querySelectorAll<HTMLElement>('.cm-plus'))) {
      el.setAttribute('aria-label', this.tr('本行快捷输入'));
      el.title = this.tr('快捷输入（点击展开）');
    }
    for (const el of Array.from(this.paperEl.querySelectorAll<HTMLElement>('.cm-div-x'))) {
      const label = this.tr('删除分隔线');
      el.setAttribute('aria-label', label);
      el.title = label;
    }
    if (this.slash) this.renderSlashMenu();
  }

  setBaseline(baseline: boolean): void {
    this.view.dispatch({ effects: setUiEffect.of({ baseline }) });
  }

  getBaseline(): boolean {
    return this.view.state.field(uiField).baseline;
  }

  setLineNumbers(show: boolean): void {
    this.lineNumbers = show;
    this.view.dispatch({
      effects: this.lnumCompartment.reconfigure(show ? lnumExt : []),
    });
    this.paperEl.classList.toggle('lnon', show);
  }

  getLineNumbers(): boolean {
    return this.lineNumbers;
  }

  setSearch(query: string, hitIndex = -1): void {
    this.view.dispatch({
      effects: setUiEffect.of({
        search: String(query ?? ''),
        searchHit: Number.isFinite(hitIndex) ? Math.trunc(hitIndex) : -1,
      }),
    });
  }

 /** 高亮当前命中：可选滚动到命中位置。 */
  setSearchHit(index: number, scroll = false): void {
    const ui = this.view.state.field(uiField);
    if (!ui.search) return;
    const idx = Number.isFinite(index) ? Math.trunc(index) : -1;
    if (!scroll) {
      this.view.dispatch({ effects: setUiEffect.of({ searchHit: idx }) });
      return;
    }
    const matches = searchLines(this.stateLines(), ui.search);
    const match = matches[idx];
    if (!match) {
      this.view.dispatch({ effects: setUiEffect.of({ searchHit: idx }) });
      return;
    }
    const pos = lineColToDocPos(this.stateLines(), match.line, match.s);
    this.view.dispatch({
      effects: [setUiEffect.of({ searchHit: idx }), EditorView.scrollIntoView(pos, { y: 'center' })],
    });
  }

  getSearchHitIndex(): number {
    return this.view.state.field(uiField).searchHit;
  }

  getSearchCount(): number {
    const ui = this.view.state.field(uiField);
    if (!ui.search) return 0;
    return searchLines(this.stateLines(), ui.search).length;
  }

  getCurrentSearch(): string {
    return this.view.state.field(uiField).search;
  }

  snapshot(): EditorSnapshot {
    const state = this.view.state;
    const lines = cloneLines(state.field(linesField));
    const cursor = docPosToLineCol(lines, state.selection.main.head);
    return {
      lines,
      docText: state.doc.toString(),
      baseline: state.field(uiField).baseline,
      search: state.field(uiField).search,
      searchCount: this.getSearchCount(),
      searchHit: state.field(uiField).searchHit,
      lineNumbers: this.lineNumbers,
      undoLimit: this.history.limit,
      historyIndex: this.history.index,
      historySize: this.history.size,
      cursor,
      focused: this.view.hasFocus,
    };
  }

  getCursor(): Cursor {
    return docPosToLineCol(this.stateLines(), this.cursorPos());
  }

 /** Set the selection range at the current cursor position (test helper). */
  setSelection(anchor: number, head: number): void {
    const len = this.view.state.doc.length;
    const a = Math.max(0, Math.min(anchor, len));
    const h = Math.max(0, Math.min(head, len));
    this.view.dispatch({ selection: { anchor: a, head: h } });
  }

  /** 直接以模型坐标设置选区（行 / 列） */
  setSelectionByLineCol(anchor: Cursor, head: Cursor = anchor): void {
    const lines = this.stateLines();
    const a = lineColToDocPos(lines, anchor.line, anchor.col);
    const h = lineColToDocPos(lines, head.line, head.col);
    this.setSelection(a, h);
  }

  focusEditor(): void {
    this.focus();
  }

  isFocused(): boolean {
    return this.view.hasFocus;
  }

  isComposing(): boolean {
    return this.composing || this.view.composing;
  }
}
