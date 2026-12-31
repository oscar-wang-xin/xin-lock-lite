/**
 * 文档层：VaultDoc（与 `vault.rs` 对齐的持久化形状）+ 模型行互转。
 *
 * 形状（保存给 `save_vault` 的 JSON，键名 camelCase；无损 round-trip）
 * {
 *   schema: 1,
 *   tabs: [{ id, name, order, lines: [{ id, kind, text?, styles?: [{s,e,k}], old?, createdAt? }] }],
 *   activeTabId: string | null,
 *   updatedAt: RFC3339 UTC 秒精度,
 * customQuick?: [{ id, name, insert }] | 任意 JSON // 自定义快捷输入，随 vault 加密；不透明透传
 * }
 * - 未知字段：VaultDoc / Tab / Line / StyleSpan 解析时收进 `extra`，序列化时原样展开回原层级
 *   （已知键优先，extra 不得覆盖或重复已知键；extra 为空时不输出）。
 * - customQuick 按后端 `Option<Value>` 视为不透明 JSON：解析 / 序列化不裁剪不改写（快捷栏 store 自行归一化）。
 * - Line.styles 仅在非空时带，`{s,e,k}`（编辑模型只渲染 b/i/s；未知 k 在文档层原样保留）；
 *   old 仅在 true 时带；id / styles / extra 为空时不输出。
 */
import { SAMPLE_LINES, SAMPLE_TAB_NAME } from '../features/paper/sample.ts';
import type { CustomQuick } from '../features/quick/types.ts';
import { cloneLines, normalizeStyles, type Line } from './model.ts';

export const VAULT_SCHEMA = 1;

export interface VaultStyleSpan {
  s: number;
  e: number;
  k: string;
  extra?: Record<string, unknown>;
}

export interface VaultLine {
  id: string;
  kind: 'text' | 'divider';
  text?: string;
  styles?: VaultStyleSpan[];
  old?: boolean;
  createdAt?: string;
  extra?: Record<string, unknown>;
}

export interface VaultTab {
  id: string;
  name: string;
  order: number;
  lines: VaultLine[];
  extra?: Record<string, unknown>;
}

export interface VaultDoc {
  schema: number;
  tabs: VaultTab[];
  activeTabId: string | null;
  updatedAt: string;
  customQuick: CustomQuick[];
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

const DOC_KNOWN = ['schema', 'tabs', 'activeTabId', 'updatedAt', 'customQuick'] as const;
const TAB_KNOWN = ['id', 'name', 'order', 'lines'] as const;
const LINE_KNOWN = ['id', 'kind', 'text', 'styles', 'old', 'createdAt'] as const;
const STYLE_KNOWN = ['s', 'e', 'k'] as const;

let idSeq = 0;

export function makeId(prefix: string): string {
  idSeq += 1;
  return `${prefix}_${Date.now().toString(36)}${idSeq.toString(36)}`;
}

/** RFC3339 UTC 秒精度（contract: "2026-12-28T00:00:00Z"） */
export function utcSeconds(d: Date = new Date()): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Deep-clone a JSON-compatible value (opaque `customQuick` passthrough must not alias caller data). */
function cloneJson<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** Collect unknown keys of `raw` (excluding `known`) into an `extra` bag; undefined when empty. */
function collectExtra(raw: Record<string, unknown>, known: readonly string[]): Record<string, unknown> | undefined {
  const knownSet = new Set(known);
  let out: Record<string, unknown> | undefined;
  for (const key of Object.keys(raw)) {
    // `extra` is reserved for the in-memory bag; wire format carries unknown keys flattened.
    if (key === 'extra' || knownSet.has(key)) continue;
    if (!out) out = {};
    out[key] = raw[key];
  }
  return out;
}

/** Flatten `extra` under `known` — keys known at this level always win; empty extra keys are dropped. */
function withExtra(
  known: Record<string, unknown>,
  extra: Record<string, unknown> | undefined,
  knownKeys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (extra) {
    const guarded = new Set<string>([...knownKeys, 'extra']);
    for (const key of Object.keys(extra)) {
      if (guarded.has(key)) continue;
      out[key] = extra[key];
    }
  }
  for (const key of Object.keys(known)) out[key] = known[key];
  return out;
}

function normalizeStyleSpan(raw: unknown): VaultStyleSpan | null {
  if (!isRecord(raw)) return null;
  const k = typeof raw.k === 'string' ? raw.k : '';
  if (!k) return null;
  const s = Number(raw.s);
  const e = Number(raw.e);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  const out: VaultStyleSpan = { s: Math.max(0, Math.floor(s)), e: Math.max(0, Math.floor(e)), k };
  const extra = collectExtra(raw, STYLE_KNOWN);
  if (extra) out.extra = extra;
  return out;
}

function serializeStyleSpan(span: VaultStyleSpan): Record<string, unknown> {
  return withExtra({ s: span.s, e: span.e, k: span.k }, span.extra, STYLE_KNOWN);
}

export function normalizeVaultLine(raw: unknown): VaultLine | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind === 'divider' ? 'divider' : 'text';
 // Preserve an empty/missing id verbatim; serializeVaultLine omits empty ids ().
  const id = typeof raw.id === 'string' ? raw.id : '';
  const out: VaultLine = { id, kind };
  if (kind === 'text') {
    out.text = typeof raw.text === 'string' ? raw.text : '';
    if (Array.isArray(raw.styles)) {
      const styles = raw.styles
        .map(normalizeStyleSpan)
        .filter((x): x is VaultStyleSpan => !!x);
      if (styles.length) out.styles = styles;
    }
  }
  if (raw.old === true) out.old = true;
  if (typeof raw.createdAt === 'string' && raw.createdAt) out.createdAt = raw.createdAt;
  const extra = collectExtra(raw, LINE_KNOWN);
  if (extra) out.extra = extra;
  return out;
}

export function normalizeVaultDoc(raw: unknown): VaultDoc {
  const now = utcSeconds();
  if (!isRecord(raw)) {
    return { schema: VAULT_SCHEMA, tabs: [], activeTabId: null, updatedAt: now, customQuick: [] };
  }
  const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
  const tabs: VaultTab[] = [];
  rawTabs.forEach((rt, idx) => {
    if (!isRecord(rt)) return;
    const id = typeof rt.id === 'string' && rt.id ? rt.id : makeId('tab');
    const name = typeof rt.name === 'string' && rt.name ? rt.name : SAMPLE_TAB_NAME;
    const order = Number.isFinite(Number(rt.order)) ? Number(rt.order) : idx;
    const lines = (Array.isArray(rt.lines) ? rt.lines : [])
      .map(normalizeVaultLine)
      .filter((l): l is VaultLine => !!l);
    const tab: VaultTab = { id, name, order, lines: lines.length ? lines : [{ id: makeId('l'), kind: 'text', text: '' }] };
    const extra = collectExtra(rt, TAB_KNOWN);
    if (extra) tab.extra = extra;
    tabs.push(tab);
  });
  tabs.sort((a, b) => a.order - b.order);
  tabs.forEach((tab, i) => (tab.order = i));
  // Keep an explicit/missing activeTabId as-is (null stays null); activeTabOf() falls back to the first tab.
  const activeTabId: string | null = typeof raw.activeTabId === 'string' && raw.activeTabId ? raw.activeTabId : null;
  const doc: VaultDoc = {
    schema: VAULT_SCHEMA,
    tabs,
    activeTabId,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
 // customQuick is opaque JSON on the backend (`Option<Value>`) — preserve any structure verbatim.
    // The quick-input store normalizes for the UI when its items are edited; the doc layer never mutates it.
    customQuick: raw.customQuick === undefined || raw.customQuick === null ? [] : (cloneJson(raw.customQuick) as CustomQuick[]),
  };
  const extra = collectExtra(raw, DOC_KNOWN);
  if (extra) doc.extra = extra;
  return doc;
}

/** Serialize a line to the persisted JSON shape (flattens `extra`, omits empty id/styles/old/createdAt). */
export function serializeVaultLine(line: VaultLine): Record<string, unknown> {
  const known: Record<string, unknown> = { kind: line.kind };
  if (line.id) known.id = line.id;
  if (line.kind === 'text') {
    known.text = line.text ?? '';
    if (line.styles && line.styles.length) known.styles = line.styles.map(serializeStyleSpan);
  }
  if (line.old === true) known.old = true;
  if (line.createdAt) known.createdAt = line.createdAt;
  return withExtra(known, line.extra, LINE_KNOWN);
}

export function serializeVaultTab(tab: VaultTab): Record<string, unknown> {
  const known: Record<string, unknown> = { name: tab.name, order: tab.order, lines: tab.lines.map(serializeVaultLine) };
  if (tab.id) known.id = tab.id;
  return withExtra(known, tab.extra, TAB_KNOWN);
}

/** Serialize the whole document for `save_vault` (unknown fields expanded back at their original level). */
export function serializeVaultDoc(doc: VaultDoc): VaultDoc {
  const known: Record<string, unknown> = {
    schema: doc.schema,
    tabs: doc.tabs.map(serializeVaultTab),
    activeTabId: doc.activeTabId,
    updatedAt: doc.updatedAt,
    customQuick: cloneJson(doc.customQuick ?? []),
  };
  return withExtra(known, doc.extra, DOC_KNOWN) as VaultDoc;
}

export function linesFromVault(lines: VaultLine[]): Line[] {
  const out: Line[] = lines.map((l) => {
    if (l.kind === 'divider') return { kind: 'divider', text: '' };
    const line: Line = { kind: 'text', text: l.text ?? '' };
    const knownStyles = (l.styles ?? []).filter(
      (r): r is VaultStyleSpan & { k: 'b' | 'i' | 's' } => r.k === 'b' || r.k === 'i' || r.k === 's',
    );
    if (knownStyles.length) line.styles = knownStyles.map((r) => ({ s: r.s, e: r.e, k: r.k }));
    if (l.old) line.old = true;
    return line;
  });
  return out.length ? out : [{ kind: 'text', text: '' }];
}

function styleSpansOf(line: Line): VaultStyleSpan[] {
  if (line.kind !== 'text' || !line.styles || !line.styles.length) return [];
  return normalizeStyles(
    line.styles.filter((r) => (r.k === 'b' || r.k === 'i' || r.k === 's') && r.e > r.s && r.s < line.text.length),
  )
    .filter((r) => r.e > r.s)
    .map((r) => ({ s: r.s, e: Math.min(r.e, line.text.length), k: r.k }))
    .filter((r) => r.e > r.s);
}

function vaultLineKey(kind: string, text: string): string {
  return kind === 'divider' ? 'D' : 'T:' + text;
}

/**
 * FE-16: align the new model lines against the previous persisted lines by exact
 * kind+text matches (LCS), pairing leftover gap lines in order as in-place edits.
 * This keeps per-line metadata (id / createdAt / extra / unknown styles) attached to
 * the right line when lines are inserted or deleted above it.
 */
function alignPrevLines(lines: Line[], prev: VaultLine[]): (VaultLine | undefined)[] {
  const n = lines.length;
  const m = prev.length;
  const out: (VaultLine | undefined)[] = new Array(n).fill(undefined);
  if (!m || !n) return out;
 // F-先缓存 kind+text key，避免 DP 每次比较重复拼接字符串。
  const newKeys = lines.map((l) =>
    vaultLineKey(l.kind, l.kind === 'text' ? l.text : ''),
  );
  const oldKeys = prev.map((l) =>
    vaultLineKey(l.kind, l.kind === 'text' ? (l.text ?? '') : ''),
  );
  // 1) 公共前缀：回溯在相等时总是立即配对，前缀配对与原算法逐项一致。
  let pre = 0;
  while (pre < n && pre < m && newKeys[pre] === oldKeys[pre]) {
    out[pre] = prev[pre];
    pre += 1;
  }
  // 2) 公共后缀：仅当该 key 在两侧剩余区间都唯一时才安全（否则重复行配对可能改变原 tie-break）。
  let suf = 0;
  if (pre < n && pre < m) {
    const newCount = new Map<string, number>();
    const oldCount = new Map<string, number>();
    for (let k = pre; k < n; k++) newCount.set(newKeys[k], (newCount.get(newKeys[k]) ?? 0) + 1);
    for (let k = pre; k < m; k++) oldCount.set(oldKeys[k], (oldCount.get(oldKeys[k]) ?? 0) + 1);
    while (pre + suf < n && pre + suf < m) {
      const ni = n - 1 - suf;
      const mi = m - 1 - suf;
      const key = newKeys[ni];
      if (key !== oldKeys[mi]) break;
      if (newCount.get(key) !== 1 || oldCount.get(key) !== 1) break;
      out[ni] = prev[mi];
      suf += 1;
    }
  }
  const nEnd = n - suf;
  const mEnd = m - suf;
  if (pre >= nEnd || pre >= mEnd) return out;
  // 3) 仅对中间未匹配区间做 LCS DP（Uint32Array 降内存），tie-break 与原实现一致。
  const rows = mEnd - pre + 1;
  const cols = nEnd - pre + 1;
  const dp: Uint32Array[] = Array.from({ length: rows }, () => new Uint32Array(cols));
  for (let i = mEnd - pre - 1; i >= 0; i--) {
    const oi = pre + i;
    const ok = oldKeys[oi];
    const row = dp[i];
    const next = dp[i + 1];
    for (let j = nEnd - pre - 1; j >= 0; j--) {
      if (ok === newKeys[pre + j]) row[j] = next[j + 1] + 1;
      else row[j] = Math.max(next[j], row[j + 1]);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  const mSpan = mEnd - pre;
  const nSpan = nEnd - pre;
  while (i < mSpan && j < nSpan) {
    if (oldKeys[pre + i] === newKeys[pre + j]) {
      pairs.push([pre + i, pre + j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  let pi = pre;
  let pj = pre;
  for (const [mi, mj] of [...pairs, [mEnd, nEnd] as [number, number]]) {
    const gapOld = mi - pi;
    const gapNew = mj - pj;
    const pairCount = Math.min(gapOld, gapNew);
    for (let k = 0; k < pairCount; k++) out[pj + k] = prev[pi + k];
    if (mi < mEnd) out[mj] = prev[mi];
    pi = mi + 1;
    pj = mj + 1;
  }
  return out;
}

/**
 * 模型行 → 持久化行。按稳定行内容匹配复用上一版行的 id / createdAt / extra；新行生成 id 与 createdAt。
 * styles 仅非空时带（{s,e,k}）；old 仅 true 时带；分隔线省略 text。
 */
export function linesToVault(lines: Line[], prev: VaultLine[] = [], now: string = utcSeconds()): VaultLine[] {
  const aligned = alignPrevLines(lines, prev);
  return lines.map((line, i) => {
    const old = aligned[i];
    const id = old && typeof old.id === 'string' && old.id ? old.id : makeId('l');
    const createdAt = old && old.createdAt ? old.createdAt : now;
    if (line.kind === 'divider') {
      const out: VaultLine = { id, kind: 'divider', createdAt };
      if (line.old) out.old = true;
      if (old?.extra) out.extra = { ...old.extra };
      return out;
    }
    const out: VaultLine = { id, kind: 'text', text: line.text };
    const styles = styleSpansOf(line);
    // Preserve spans with unknown `k` (forward-compat) verbatim while the line text is untouched.
    if (old && old.kind === 'text' && (old.text ?? '') === line.text && Array.isArray(old.styles)) {
      for (const sp of old.styles) {
        if (sp.k !== 'b' && sp.k !== 'i' && sp.k !== 's') styles.push({ ...sp, extra: sp.extra ? { ...sp.extra } : undefined });
      }
    }
    if (styles.length) out.styles = styles.map((sp) => {
      const clean: VaultStyleSpan = { s: sp.s, e: sp.e, k: sp.k };
      if (sp.extra) clean.extra = sp.extra;
      return clean;
    });
    if (line.old) out.old = true;
    out.createdAt = createdAt;
    if (old?.extra) out.extra = { ...old.extra };
    return out;
  });
}

/** 初始示例文档：沿用 sample.ts 的演示内容，打开即写。 */
export function createSampleDoc(now: Date = new Date()): VaultDoc {
  const ts = utcSeconds(now);
  const lines: VaultLine[] = SAMPLE_LINES.map((l) => {
    const base: VaultLine = { id: l.id || makeId('l'), kind: l.kind, createdAt: ts };
    if (l.kind === 'text') {
      base.text = l.text ?? '';
      const styles = styleSpansOf({ kind: 'text', text: base.text, styles: l.styles });
      if (styles.length) base.styles = styles;
      if (l.old) base.old = true;
    }
    return base;
  });
  return {
    schema: VAULT_SCHEMA,
    tabs: [{ id: 'tab-1', name: SAMPLE_TAB_NAME, order: 0, lines }],
    activeTabId: 'tab-1',
    updatedAt: ts,
    customQuick: [],
  };
}

export function cloneVaultDoc(doc: VaultDoc): VaultDoc {
  const out: VaultDoc = {
    schema: doc.schema,
    activeTabId: doc.activeTabId,
    updatedAt: doc.updatedAt,
    customQuick: cloneJson(doc.customQuick ?? []),
    tabs: doc.tabs.map((t) => {
      const tab: VaultTab = {
        id: t.id,
        name: t.name,
        order: t.order,
        lines: t.lines.map((l) => {
          const line: VaultLine = { id: l.id, kind: l.kind };
          if (l.text !== undefined) line.text = l.text;
          if (l.styles && l.styles.length) {
            line.styles = l.styles.map((r) => {
              const sp: VaultStyleSpan = { s: r.s, e: r.e, k: r.k };
              if (r.extra) sp.extra = { ...r.extra };
              return sp;
            });
          }
          if (l.old) line.old = true;
          if (l.createdAt) line.createdAt = l.createdAt;
          if (l.extra) line.extra = { ...l.extra };
          return line;
        }),
      };
      if (t.extra) tab.extra = { ...t.extra };
      return tab;
    }),
  };
  if (doc.extra) out.extra = { ...doc.extra };
  return out;
}

export function activeTabOf(doc: VaultDoc): VaultTab | null {
  if (!doc.tabs.length) return null;
  return doc.tabs.find((t) => t.id === doc.activeTabId) ?? doc.tabs[0];
}

export function cloneModelLines(lines: Line[]): Line[] {
  return cloneLines(lines);
}
