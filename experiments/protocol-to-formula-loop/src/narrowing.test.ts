import { expandFormula } from '../../../src/features/validation/expandFormula';
import { parsePubmedFormulaMd } from '../../../src/lib/search-formula-md';
import { applyRemoval, buildMessages, extractCandidates, parseSelection, RemovalError, ruleSelection } from './narrowing';

const parse = (...lines: string[]) => parsePubmedFormulaMd(['## PubMed', '```', ...lines, '```'].join('\n'));
const single = parse('#1 ((a OR (b AND c) OR "d OR e"))');
const pieces = extractCandidates(single);

test('単独の行の外括弧を外し、AND の束と引用中の OR を保つ', () => {
  expect(pieces).toEqual({ combination: null, fixedLines: [], candidates: [
    { number: 1, blockId: '1', text: 'a' }, { number: 2, blockId: '1', text: '(b AND c)' },
    { number: 3, blockId: '1', text: '"d OR e"' },
  ] });
  expect(expandFormula(applyRemoval(single, pieces.candidates, []))).toBe('((a OR (b AND c) OR "d OR e"))');
  expect(expandFormula(applyRemoval(single, pieces.candidates, [1, 3]))).toBe('(b AND c)');
});

test('行順に番号を付け、フィルターと否定側を固定し、未参照行を省く', () => {
  const formula = parse('#1 a OR b', '#2 x[pt] OR y', '#3 c OR d', '#4 e OR f OR g', '#5 z OR w',
    '#6 #4 AND #1 AND #2 AND (h OR i) NOT #3');
  const { candidates, fixedLines } = extractCandidates(formula);
  expect(candidates.map((c) => c.text)).toEqual(['a', 'b', 'e', 'f', 'g']);
  expect(fixedLines.map((line) => line.id)).toEqual(['2', '3']);
  expect(ruleSelection(candidates, [9, 9, 5, 6, 5])).toEqual([1, 4, 3]);
  expect(expandFormula(applyRemoval(formula, candidates, [1]))).toBe('(e OR f OR g) AND (b) AND (x[pt] OR y) AND (h OR i) NOT (c OR d)');
});

test.each([[1, 2, 3], [2, 2], [4], [0], [1.5]].map((numbers) => ({ numbers })))('無効な削除 $numbers', ({ numbers }) => {
  expect(() => applyRemoval(single, pieces.candidates, numbers)).toThrow(RemovalError);
});

test('形式、範囲、重複、上限を区別する', () => {
  const selection = (...numbers: number[]) => parseSelection(JSON.stringify({ remove: numbers.map((number) => ({ number, reason: '対象外' })) }), 9);
  expect(selection(2, 2)).toEqual({ ok: false, reason: 'duplicate' });
  expect(selection(10)).toEqual({ ok: false, reason: 'range' });
  expect(selection(1, 2, 3, 4, 5, 6, 7, 8, 9)).toEqual({ ok: false, reason: 'too_many' });
  expect(parseSelection(' \n{"remove":[]}\n', 1)).toEqual({ ok: true, remove: [] });
  for (const text of ['{}', '{"remove":[]}追記', '{"remove":[],"a":1}', '{"remove":[{"number":1,"reason":"例","a":1}]}']) {
    expect(parseSelection(text, 1)).toEqual({ ok: false, reason: 'format' });
  }
});

test('条件 B にだけ差を示し、正解や識別子を渡さない', () => {
  const input = { ...pieces, protocol: '  合成\n本文\n', hits: 123, pmcid: 'PMC123', gold: '秘密', score: '採点済み' };
  const a = buildMessages(input), b = buildMessages({ ...input, losses: [20, 0, -1] });
  expect(a[0]).toEqual(b[0]);
  expect(a[1]!.content).toContain(input.protocol);
  expect(a[1]!.content).not.toMatch(/件減る|候補ごとの/);
  expect(b[1]!.content).toContain('3. "d OR e" ［これだけ外すと -1 件減る］');
  expect(JSON.stringify([a, b])).not.toMatch(/PMC123|秘密|採点済み/);
});
