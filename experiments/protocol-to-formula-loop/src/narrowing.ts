import type { ChatMessage } from '../../../src/lib/llm';
import type { PubmedFormula } from '../../../src/lib/search-formula-md/types';
import { classifyLine, requiredUnits, splitTopLevel } from './formulaUnits';

export interface Candidate { number: number; blockId: string; text: string }
export interface Removal { number: number; reason: string }

export function extractCandidates(formula: PubmedFormula) {
  const { blocks } = formula;
  const entry = [...blocks].reverse().find((b) => b.isCombination) ?? blocks[blocks.length - 1];
  const combination = entry?.isCombination ? entry.expression : null;
  const units = entry?.isCombination ? requiredUnits(formula).units : entry ? [{ id: entry.id, negative: false }] : [];
  const referenced = new Set(entry ? [entry.id] : []);
  const byId = new Map(blocks.map((b) => [b.id, b]));
  // 複合の否定やインライン式の中の参照行も固定行に残す。
  for (const id of referenced) {
    for (const match of byId.get(id)!.expression.matchAll(/#([A-Za-z0-9]+)/g)) {
      if (byId.has(match[1]!)) referenced.add(match[1]!);
    }
  }
  const candidates: Candidate[] = [];
  const fixedLines: { id: string; expression: string }[] = [];
  for (const block of blocks) {
    const { id, expression } = block;
    if (!referenced.has(id) || (block === entry && combination !== null)) continue;
    const matching = units.filter((unit) => unit.id === id);
    if (!block.isCombination && matching.length && matching.every((unit) => !unit.negative) && classifyLine(block) === 'concept') {
      let line = expression.trim(), split = splitTopLevel(line);
      while (split?.wrapped) {
        line = line.slice(1, -1).trim();
        split = splitTopLevel(line);
      }
      if (split && split.parts.length >= 2 && split.operators.every((op) => op === 'OR')) {
        for (const text of split.parts) candidates.push({ number: candidates.length + 1, blockId: id, text });
        continue;
      }
    }
    fixedLines.push({ id, expression });
  }
  return { candidates, fixedLines, combination };
}

export class RemovalError extends Error {
  constructor(readonly kind: 'range' | 'duplicate' | 'empty_block') {
    super('外す候補の指定が不正です');
  }
}

function invalidNumbers(numbers: number[], count: number) {
  if (numbers.some((n) => !Number.isInteger(n) || n < 1 || n > count)) return 'range';
  if (new Set(numbers).size !== numbers.length) return 'duplicate';
  return null;
}

export function applyRemoval(formula: PubmedFormula, candidates: Candidate[], numbers: number[]): PubmedFormula {
  const invalid = invalidNumbers(numbers, candidates.length);
  if (invalid) throw new RemovalError(invalid);
  const removed = new Set(numbers);
  const blocks = formula.blocks.map((block) => {
    const parts = candidates.filter((c) => c.blockId === block.id);
    const kept = parts.filter((c) => !removed.has(c.number));
    if (parts.length === kept.length) return block;
    if (!kept.length) throw new RemovalError('empty_block');
    return { ...block, expression: kept.map((c) => c.text).join(' OR ') };
  });
  return { ...formula, blocks };
}

export function ruleSelection(candidates: Candidate[], losses: number[]): number[] {
  const selected: number[] = [];
  const ranked = [...candidates].sort((a, b) => losses[b.number - 1]! - losses[a.number - 1]! || a.number - b.number);
  for (const item of ranked) {
    if (candidates.some((c) => c.blockId === item.blockId && c !== item && !selected.includes(c.number))) selected.push(item.number);
    if (selected.length === 3) break;
  }
  return selected;
}

export const RESPONSE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['remove'],
  properties: { remove: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['number', 'reason'],
    properties: { number: { type: 'integer' }, reason: { type: 'string' } },
  } } },
};

type Selection = { ok: true; remove: Removal[] } | { ok: false; reason: 'format' | 'range' | 'duplicate' | 'too_many' };
export function parseSelection(text: string, candidateCount: number): Selection {
  const format = { ok: false, reason: 'format' } as const;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return format; }
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 1 || !('remove' in value)
    || !Array.isArray(value.remove)) return format;
  const remove: Removal[] = value.remove;
  if (remove.some((item) => !item || typeof item !== 'object' || Object.keys(item).length !== 2
    || !Number.isInteger(item.number) || typeof item.reason !== 'string')) return format;
  if (remove.length > 8) return { ok: false, reason: 'too_many' };
  const reason = invalidNumbers(remove.map((item) => item.number), candidateCount);
  return reason ? { ok: false, reason } : { ok: true, remove };
}

const system = `あなたは系統的レビューの検索式を点検する図書館員です。PubMed の検索式から、件数を減らすために外す語を選びます。

- 選べるのは、番号の付いた候補だけです。式は書かないでください。新しい語や条件の提案もしないでください。
- 適格な研究を失いそうな語は残してください。件数が減ることより、適格な研究を失わないことを優先します。
- 外してよいのは、プロトコルの対象から外れた文献ばかりを拾っていると考えられる語です。ほかの候補や、同じブロックの別の語が同じ研究を拾えるかも考えてください。
- 外す候補は 0 個から 8 個までです。絞る余地が無ければ 0 個でよいです。無理に外さないでください。
- 1 つのブロックの候補をすべて外すことはできません。
- 番号は 1 回ずつ書き、理由は 1 文で短く書いてください。`;

type Prompt = ReturnType<typeof extractCandidates> & { protocol: string; hits: number; losses?: number[] };
export function buildMessages({ protocol, candidates, combination, fixedLines, hits, losses }: Prompt): ChatMessage[] {
  const lines = ['# プロトコル', protocol, '', '# 検索式の構造', combination ?? '1 つのブロックだけ', '', '# 外せる候補'];
  let previous: string | undefined;
  for (const { number, blockId, text } of candidates) {
    if (blockId !== previous) lines.push(`## ブロック #${blockId}`);
    previous = blockId;
    lines.push(`${number}. ${text}` + (losses ? ` ［これだけ外すと ${losses[number - 1]} 件減る］` : ''));
  }
  lines.push('', '# 変えられない行', fixedLines.map(({ id, expression }) => `#${id} ${expression}`).join('\n') || 'なし',
    '', '# いまの件数', `${hits} 件`);
  if (losses) lines.push('候補ごとの減る件数は、その語だけを外したときに最終の件数が減る数です。ほかの語でも拾える文献は数に入らないので、合計は全体の件数と一致しません。');
  return [{ role: 'system', content: system }, { role: 'user', content: lines.join('\n') }];
}

export function quantile(values: number[], p: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p, lower = Math.floor(index);
  const from = sorted[lower]!, to = sorted[Math.ceil(index)]!;
  // 無限大どうしの差は NaN になるため、同じ値なら補間しない。
  return from === to ? from : from + (to - from) * (index - lower);
}
