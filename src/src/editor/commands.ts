/**
 * 快捷命令源（框架无关纯 TS）：
 * 一套命令源，三个入口（底栏 / 行首 + / 编辑行 `/`）。
 * 规则：行首 token 解析、+ 菜单与 / 命令。
 */

export type MarkKind = 'b' | 'i' | 's';

export type TokenAction = 'newline' | 'divider';

export interface TokenDef {
  id: string;
  name: string;
  /** 'date' 表示动态当天日期；其余为字面插入文本（动作类 token 无 insert） */
  insert?: string;
 /** 动作类 token 的图标（新行 ＋ / 分隔线 —） */
  icon?: string;
 /** 动作类 token（不走文本插入） */
  action?: TokenAction;
  kw: string;
}

export interface TemplateDef {
  id: string;
  name: string;
  en: string;
  icon: string;
  kw: string;
}

export interface FormatDef {
  k: MarkKind;
  name: string;
  ico: string;
  kw: string;
}

export const DEFAULT_TOKENS: TokenDef[] = [
 /* 新行放首位（快捷栏 / 行首 + / 「/」命令）—— 直接到末尾新行进入编辑 */
  { id: 'newline', name: '新行', icon: '＋', action: 'newline', kw: 'xinhan xh newline new line nl' },
  { id: 'date', name: '日期', insert: 'date', kw: 'riqi rq date' },
  { id: 'url', name: '网址：', insert: '网址：', kw: 'wangzhi wz url' },
  { id: 'user', name: '账号：', insert: '账号：', kw: 'zhanghao zh user' },
  { id: 'pwd', name: '密码：', insert: '密码：', kw: 'mima mm pwd' },
  { id: 'note', name: '备注：', insert: '备注：', kw: 'beizhu bz note' },
 /* 分隔线加入快捷输入（快捷栏 / 行首 + / 「/」命令均可快速插入） */
  { id: 'divider', name: '分隔线', icon: '—', action: 'divider', kw: 'fengexian fgx divider hr line' },
];

export const TEMPLATES: TemplateDef[] = [
  { id: 'ai', name: 'AI 配置', en: 'AI Key', icon: 'AI', kw: 'ai key apikey api muban mb template' },
];

export const FORMATS: FormatDef[] = [
  { k: 'b', name: '加粗', ico: 'B', kw: 'jiacu jc b' },
  { k: 'i', name: '斜体', ico: 'I', kw: 'xieti xt i' },
  { k: 's', name: '删除线', ico: 'S', kw: 'shanchuxian scx s' },
];

export const FORMAT_NAMES: Record<MarkKind, string> = { b: '加粗', i: '斜体', s: '删除线' };
export const MARK_KEYS: MarkKind[] = ['b', 'i', 's'];

export type QuickCommand =
  | { id: string; kind: 'token'; token: TokenDef }
  | { id: string; kind: 'template'; template: TemplateDef }
  | { id: string; kind: 'format'; format: FormatDef };

/** 快捷输入栏默认命令顺序：文本 token → 模版 → 格式按钮。 */
export const DEFAULT_QUICK_ORDER: readonly string[] = [
  ...DEFAULT_TOKENS.map((t) => `token:${t.id}`),
  ...TEMPLATES.map((t) => `tpl:${t.id}`),
  ...FORMATS.map((f) => `fmt:${f.k}`),
];

/** 保留已知命令、去重，并按默认顺序补齐缺失项；非法输入回退默认顺序。 */
export function normalizeQuickOrder(raw: unknown): string[] {
  const defaults = [...DEFAULT_QUICK_ORDER];
  if (!Array.isArray(raw)) return defaults;
  const valid = new Set(DEFAULT_QUICK_ORDER);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && valid.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  for (const id of DEFAULT_QUICK_ORDER) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
}

export function quickCommands(order: readonly string[] = DEFAULT_QUICK_ORDER): QuickCommand[] {
  const out: QuickCommand[] = [];
  for (const id of normalizeQuickOrder(order)) {
    const sep = id.indexOf(':');
    const kind = id.slice(0, sep);
    const key = id.slice(sep + 1);
    if (kind === 'token') {
      const token = DEFAULT_TOKENS.find((t) => t.id === key);
      if (token) out.push({ id, kind: 'token', token });
    } else if (kind === 'tpl') {
      const template = TEMPLATES.find((t) => t.id === key);
      if (template) out.push({ id, kind: 'template', template });
    } else if (kind === 'fmt') {
      const format = FORMATS.find((f) => f.k === key);
      if (format) out.push({ id, kind: 'format', format });
    }
  }
  return out;
}

export function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function allTokens(): TokenDef[] {
  return [...DEFAULT_TOKENS];
}

export function tokenIcon(tok: Pick<TokenDef, 'name' | 'icon'>): string {
  return tok.icon || Array.from(String(tok.name || '·'))[0] || '·';
}

/** 快捷输入项提示（新行=末尾 / 分隔线=整行 / 日期=今天 / 其余=插入文本） */
export function tokenHint(tok: Pick<TokenDef, 'insert' | 'action'>, short: boolean): string {
  if (tok.action === 'newline') return short ? '末尾' : '新行';
  if (tok.action === 'divider') return short ? '整行' : '分隔线';
  if (tok.insert === 'date') return short ? '今天' : '今天日期';
  return tok.insert ?? '';
}

/** TOKEN_INSERT_EN：英文界面插入的标签前缀（与 I18N_EN 的 网址：/账号：/密码：/备注： 值一致） */
export const TOKEN_INSERT_EN: Record<string, string> = {
  url: 'URL: ',
  user: 'User: ',
  pwd: 'Password: ',
  note: 'Note: ',
};

export function tokenInsertText(tok: TokenDef, today: Date = new Date(), lang: 'zh' | 'en' = 'zh'): string {
  const insert = tok.insert ?? '';
  if (insert === 'date') return ymd(today) + ' ';
  if (lang === 'en' && Object.prototype.hasOwnProperty.call(TOKEN_INSERT_EN, tok.id)) return TOKEN_INSERT_EN[tok.id];
  return insert;
}

/** AI 配置模版的 5 行 */
export function templateLines(tplId: string, today: Date = new Date(), lang: 'zh' | 'en' = 'zh'): string[] {
  if (tplId !== 'ai') return [];
  const d = ymd(today);
  if (lang === 'en') {
    return ['AI Provider: ', 'Endpoint: ', 'API Key: ', 'Purchased: ' + d, 'Expires: '];
  }
  return ['AI 供应商：', '接口地址：', 'API Key：', '购买时间：' + d, '到期时间：'];
}

export type SlashItem =
  | { type: 'tok'; id: string; name: string; hint: string; kw: string; icon: string }
  | { type: 'tpl'; id: string; name: string; hint: string; kw: string; icon: string }
  | { type: 'fmt'; k: MarkKind; name: string; hint: string; kw: string; icon: string };

/** `/` 菜单命令源顺序：与快捷输入栏共用最新排序（slashItems） */
export function slashItems(order: readonly string[] = DEFAULT_QUICK_ORDER): SlashItem[] {
  return quickCommands(order).map((item): SlashItem => {
    if (item.kind === 'token') {
      const t = item.token;
      return {
        type: 'tok',
        id: t.id,
        name: t.name,
        hint: t.action ? tokenHint(t, true) : tokenHint(t, false),
        kw: t.kw,
        icon: tokenIcon(t),
      };
    }
    if (item.kind === 'template') {
      const t = item.template;
      return {
        type: 'tpl',
        id: t.id,
        name: t.name,
        hint: '5 行模版',
        kw: t.kw,
        icon: t.icon,
      };
    }
    const f = item.format;
    return {
      type: 'fmt',
      k: f.k,
      name: f.name,
      hint: '整行格式',
      kw: f.kw,
      icon: f.ico,
    };
  });
}

/** 名称子串 或 别名（拼音首字母 / 英文）前缀（filterSlash） */
export function filterSlash(query: string, order: readonly string[] = DEFAULT_QUICK_ORDER): SlashItem[] {
  const list = slashItems(order);
  if (!query) return list;
  const q = query.toLowerCase();
  return list.filter((it) => {
    if (it.name.toLowerCase().includes(q)) return true;
    return it.kw
      .toLowerCase()
      .split(/\s+/)
      .some((w) => w.length > 0 && (w === q || w.startsWith(q)));
  });
}

/**
 * 半角 `/` 位于行首或空白之后、且 `/` 到光标之间没有空白或第二个 `/`。
 * `https://`、`日期/时间`、全角 `／` 均不匹配。
 */
export const SLASH_RE = /(?:^|\s)\/([^\s/]*)$/;

export function matchSlash(lineTextBeforeCaret: string): { query: string; start: number } | null {
  const m = SLASH_RE.exec(lineTextBeforeCaret);
  if (!m) return null;
  const query = m[1] ?? '';
  return { query, start: lineTextBeforeCaret.length - query.length - 1 };
}

/** 行首标签解析（前缀含 / \ . 空白或 `://` 不解析） */
export const TAG_RE = /^([^\s：:/\\.]{1,8})([：:])(?!\/\/)([\s\S]*)$/;

export interface TagMatch {
  name: string;
  sep: string;
  labelLen: number;
  value: string;
}

export function parseTag(raw: string): TagMatch | null {
  const m = TAG_RE.exec(raw || '');
  if (!m) return null;
  return { name: m[1], sep: m[2], labelLen: m[1].length + m[2].length, value: m[3] };
}

/** 日期行：`YYYY-MM-DD` + 空白 + 标题 */
export const DATE_LINE_RE = /^(\d{4}-\d{2}-\d{2})(\s+)([\s\S]*)$/;

export interface PasswordStats {
  total: number;
  letterDigitSymbol: number;
  letterDigit: number;
  digits: number;
  letters: number;
  other: number;
}

/**
 * 按当前标签页统计未划线 `密码：` / `Password:` 行的值格式（；空值不计）。
 * 口径对齐`classifyPassword`（仅 ASCII 可见字符参与格式分类，含非 ASCII → 其他）。
 */
export function passwordStats(lines: { kind: string; text: string; old?: boolean }[]): PasswordStats {
  const st: PasswordStats = { total: 0, letterDigitSymbol: 0, letterDigit: 0, digits: 0, letters: 0, other: 0 };
  for (const line of lines) {
    if (line.kind !== 'text' || line.old) continue;
    const tag = parseTag(line.text);
    if (!tag || (tag.name !== '密码' && tag.name !== 'Password')) continue;
    const v = tag.value.trim();
    if (!v) continue;
    st.total++;
    if (/[^\x21-\x7E]/.test(v)) {
      st.other++;
      continue;
    }
    const hasLetter = /[A-Za-z]/.test(v);
    const hasDigit = /[0-9]/.test(v);
    const hasSymbol = /[^A-Za-z0-9]/.test(v);
    if (hasLetter && hasDigit && hasSymbol) st.letterDigitSymbol++;
    else if (hasLetter && hasDigit) st.letterDigit++;
    else if (!hasLetter && hasDigit && !hasSymbol) st.digits++;
    else if (hasLetter && !hasDigit && !hasSymbol) st.letters++;
    else st.other++;
  }
  return st;
}

export function formatPasswordStats(st: PasswordStats): string {
  if (!st.total) return '密码 0';
  const parts = [`密码 ${st.total}`];
  if (st.letterDigitSymbol) parts.push(`字母+数字+符号 ${st.letterDigitSymbol}`);
  if (st.letterDigit) parts.push(`字母+数字 ${st.letterDigit}`);
  if (st.digits) parts.push(`纯数字 ${st.digits}`);
  if (st.letters) parts.push(`纯字母 ${st.letters}`);
  if (st.other) parts.push(`其他 ${st.other}`);
  return parts.join(' ｜ ');
}
