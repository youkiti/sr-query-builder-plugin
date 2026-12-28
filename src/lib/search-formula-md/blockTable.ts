import { classifyFieldTag } from './expression';

const kinds = ['mesh', 'freeword', 'proximity', 'other'] as const;
type Kind = typeof kinds[number];
type Join = 'AND' | 'NOT';
type Span = { start: number; end: number };
export type TableTerm = Span & { kind: Kind; text: string };
type Node = Span & ({ op: 'term'; term: TableTerm } | { op: Join | 'OR'; left: Node; right: Node });

export interface TableItem {
  start: number;
  text: string;
  terms: TableTerm[];
}

export interface TableStage {
  join: Join | null;
  items: TableItem[];
  count: number;
}

export interface TableRow {
  number: string;
  kind: Kind | 'conditional';
  source: string;
  stages: TableStage[];
  count: number;
  hasAnd: boolean;
}

export interface BlockTable {
  rows: TableRow[];
  condition: { plain: string; required: string[]; both: boolean } | null;
}

// 引用句とタグの中は読み飛ばす。閉じていない区切りは単独の記号として残す。
function parse(source: string): Node | null {
  // 曲がった引用符は PubMed では引用句になる。範囲を推測せず、元の式のまま出す。
  if (/[“”„‟]/.test(source)) return null;
  const boundary = /"[^"]*"|\[[^[\]"]+\]|["()[\]]|(?<![\w/*-])(?:AND|OR|NOT)(?![\w/*-])/g;
  let cursor = 0;

  function termEnd(): number {
    boundary.lastIndex = cursor;
    for (let match; (match = boundary.exec(source));) {
      const token = match[0];
      if (token.length > 1 && (token.startsWith('"') || token.startsWith('['))) continue;
      return match.index;
    }
    return source.length;
  }

  function operand(depth: number): Node | null {
    while (/\s/.test(source[cursor] ?? '')) cursor++;
    const start = cursor;
    if (source[start] === '(') {
      if (depth >= 64) return null;
      cursor++;
      const inner = expression(depth + 1);
      if (!inner || source[cursor] !== ')') return null;
      cursor++;
      return { ...inner, start, end: cursor };
    }
    cursor = termEnd();
    const text = source.slice(start, cursor).trimEnd();
    // 引用句またはタグが終わった後に別の語を許すのは範囲のときだけ。
    // y フラグで語の先頭と範囲の区切り直後からだけ読み取る。
    const atoms = /(?:"[^"]+"|[^":[\]\s][^":[\]]*)\s*(?:\[([^[\]"]+)\])?/y;
    let atom = atoms.exec(text);
    if (!atom) return null;
    if (atoms.lastIndex < text.length) {
      const separator = /\s*:\s*/y;
      separator.lastIndex = atoms.lastIndex;
      if (!separator.test(text)) return null;
      atoms.lastIndex = separator.lastIndex;
      atom = atoms.exec(text);
      if (!atom || atoms.lastIndex !== text.length) return null;
    }
    const tag = atom[1]?.trim() ?? '';
    const field = classifyFieldTag(tag);
    const kind: Kind = /:~\d+$/.test(tag) ? 'proximity' : field === 'plain' ? 'other' : field;
    const end = start + text.length;
    return { op: 'term', start, end, term: { start, end, text, kind } };
  }

  function expression(depth: number): Node | null {
    let left = operand(depth);
    while (left) {
      while (/\s/.test(source[cursor] ?? '')) cursor++;
      if (cursor === source.length || source[cursor] === ')') break;
      boundary.lastIndex = cursor;
      const match = boundary.exec(source);
      if (match?.index !== cursor) return null;
      const op = match[0];
      if (op !== 'AND' && op !== 'OR' && op !== 'NOT') return null;
      cursor = boundary.lastIndex;
      const right = operand(depth);
      if (!right) return null;
      left = { op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  const root = expression(0);
  return cursor === source.length ? root : null;
}

// 長い左結合の列でも呼び出しスタックを増やさない。
function split(root: Node, all = false): Node[] {
  const stack = [root];
  const result: Node[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.op !== 'term' && (all || node.op === 'OR')) stack.push(node.right, node.left);
    else result.push(node);
  }
  return result;
}

function item(source: string, node: Node): TableItem {
  if (node.op === 'term') return { start: node.term.start, text: node.term.text, terms: [node.term] };
  const terms = split(node, true).flatMap(n => n.op === 'term' ? [n.term] : []);
  return { start: node.start, text: source.slice(node.start, node.end), terms };
}

function stage(items: TableItem[], join: Join | null): TableStage {
  return { items, join, count: items.reduce((sum, i) => sum + i.terms.length, 0) };
}

function stages(source: string, root: Node): TableStage[] {
  const stack: { node: Node; join: Join | null }[] = [{ node: root, join: null }];
  const result: TableStage[] = [];
  while (stack.length) {
    const { node, join } = stack.pop()!;
    if (join !== 'NOT' && (node.op === 'AND' || node.op === 'NOT')) {
      stack.push({ node: node.right, join: node.op }, { node: node.left, join });
    } else {
      result.push(stage(split(node).map(n => item(source, n)), join));
    }
  }
  return result;
}

function suffix(index: number): string {
  let result = '';
  for (let i = index + 1; i > 0; i = Math.floor((i - 1) / 26)) {
    result = String.fromCharCode(97 + (i - 1) % 26) + result;
  }
  return result;
}

function ranges(rows: TableRow[], include: (row: TableRow) => boolean): string[] {
  const result: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!include(rows[i]!)) continue;
    const start = rows[i]!.number;
    while (i + 1 < rows.length && include(rows[i + 1]!)) i++;
    const end = rows[i]!.number;
    result.push(start === end ? start : `${start}〜${end}`);
  }
  return result;
}

export function buildBlockTable(id: string, source: string): BlockTable | null {
  const root = parse(source);
  if (!root) return null;
  const numeric = /^\d+$/.test(id);
  const rows: TableRow[] = [];
  function add(kind: TableRow['kind'], parts: TableStage[], original = ''): void {
    rows.push({
      number: id + (numeric ? '' : '-') + suffix(rows.length),
      kind, stages: parts, source: original,
      hasAnd: parts.some(part => part.join === 'AND'),
      count: parts.reduce((sum, part) => sum + part.count, 0),
    });
  }
  const candidates = split(root);
  for (const kind of kinds) {
    const items = candidates.flatMap(n => n.op === 'term' && n.term.kind === kind
      ? [item(source, n)] : []);
    if (items.length) add(kind, [stage(items, null)]);
  }
  for (const n of candidates) {
    if (n.op !== 'term') add('conditional', stages(source, n), source.slice(n.start, n.end));
  }
  const plain = ranges(rows, r => r.kind !== 'conditional')[0];
  const required = ranges(rows, r => r.hasAnd);
  const both = rows.every(r => !r.hasAnd || r.stages.length === 2);
  return { rows, condition: numeric && plain && required.length ? { plain, required, both } : null };
}
