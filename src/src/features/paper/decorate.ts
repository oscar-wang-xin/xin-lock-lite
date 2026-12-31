// sample-row decoration: tag parsing, line decoration and inline formatting.
// Framework-agnostic editor core.

export type FormatKey = 'b' | 'i' | 's';

export interface StyleRange {
  k: FormatKey;
  s: number;
  e: number;
}

export interface SampleLine {
  id: string;
  kind: 'text' | 'divider';
  text?: string;
  old?: boolean;
  styles?: StyleRange[];
}

export interface DecoratedSegment {
  text: string;
  classes: string[];
}

/** TAG_RE: 1–8 non-space/non-colon/slash/dot chars + full/half colon; excludes URL schemes. */
export const TAG_RE = /^([^\s：:/\\.]{1,8})([：:])(?!\/\/)([\s\S]*)$/;

export interface ParsedTag {
  name: string;
  sep: string;
  labelLen: number;
  value: string;
}

export function parseTag(raw: string): ParsedTag | null {
  const m = TAG_RE.exec(raw || '');
  if (!m) return null;
  return { name: m[1], sep: m[2], labelLen: m[1].length + m[2].length, value: m[3] };
}

interface RawPiece {
  text: string;
  cls: string;
  start: number;
}

function flagsAt(styles: StyleRange[], i: number): number {
  let f = 0;
  for (const r of styles) {
    if (r.s <= i && i < r.e) {
      if (r.k === 'b') f |= 1;
      else if (r.k === 'i') f |= 2;
      else if (r.k === 's') f |= 4;
    }
  }
  return f;
}

function pieceClasses(cls: string): string[] {
  return cls ? cls.split(' ').filter(Boolean) : [];
}

function fmtClasses(flags: number): string[] {
  const out: string[] = [];
  if (flags & 1) out.push('fm-b');
  if (flags & 2) out.push('fm-i');
  if (flags & 4) out.push('fm-s');
  return out;
}

export function decorateLine(rawInput: string | undefined, stylesInput?: StyleRange[]): DecoratedSegment[] {
  const raw = rawInput || '';
  if (!raw) return [];

  let pieces: RawPiece[];
  const dm = /^(\d{4}-\d{2}-\d{2})(\s+)([\s\S]*)$/.exec(raw);
  if (dm) {
    pieces = [
      { text: dm[1], cls: 'dt', start: 0 },
      { text: dm[2], cls: '', start: dm[1].length },
      { text: dm[3], cls: 'etitle', start: dm[1].length + dm[2].length },
    ];
  } else {
    const tag = parseTag(raw);
    if (tag) {
      pieces = [
        { text: raw.slice(0, tag.labelLen), cls: 'lbl', start: 0 },
        {
          text: raw.slice(tag.labelLen),
          cls: 'val' + (tag.name === '密码' || tag.name === 'Password' ? ' mono' : ''),
          start: tag.labelLen,
        },
      ];
    } else {
      pieces = [{ text: raw, cls: '', start: 0 }];
    }
  }

  const styles = (stylesInput || []).filter(
    (r) => (r.k === 'b' || r.k === 'i' || r.k === 's') && r.e > r.s && r.s < raw.length,
  );
  if (!styles.length) {
    return pieces
      .filter((p) => p.text.length > 0)
      .map((p) => ({ text: p.text, classes: pieceClasses(p.cls) }));
  }

  const cuts = new Set<number>();
  for (const r of styles) {
    cuts.add(Math.max(0, Math.min(raw.length, r.s)));
    cuts.add(Math.max(0, Math.min(raw.length, r.e)));
  }

  const out: DecoratedSegment[] = [];
  for (const p of pieces) {
    const ps = p.start;
    const pe = p.start + p.text.length;
    if (pe <= ps) continue;
    const pts = [ps, pe];
    for (const c of cuts) if (c > ps && c < pe) pts.push(c);
    pts.sort((a, b) => a - b);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      out.push({
        text: raw.slice(a, b),
        classes: [...pieceClasses(p.cls), ...fmtClasses(flagsAt(styles, a))],
      });
    }
  }
  return out;
}
