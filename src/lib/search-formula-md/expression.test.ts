/** @jest-environment node */
import {
  classifyFieldTag, diffExpressions, extractMeshTerm,
  normalizeOperand, tokenizeExpression, tokenizeOperands,
} from './expression';

test('DOM のない環境で分類・語分解・差分を利用できる', () => {
  expect(classifyFieldTag('mh:noexp')).toBe('mesh');
  expect(extractMeshTerm('"A"[Mesh]')).toBe('A');
  expect(tokenizeExpression('"A"[Mesh] OR a[tiab]').map((s) => s.kind)).toEqual(['mesh', 'plain', 'freeword']);
  expect(tokenizeOperands('a[tiab] OR b[tiab]').filter((t) => t.isOperand)).toHaveLength(2);
  expect(normalizeOperand(' A[tiab] ')).toBe('a[tiab]');
  expect(diffExpressions('a[tiab]', 'b[tiab]')).toMatchObject({ removed: ['a[tiab]'], added: ['b[tiab]'] });
});

test('近接距離を除いてフィールドを分類する', () => {
  expect(classifyFieldTag('tiab:~3')).toBe('freeword');
  expect(classifyFieldTag('ti:~0')).toBe('freeword');
  expect(classifyFieldTag('Title/Abstract:~2')).toBe('freeword');
  expect(classifyFieldTag('pt')).toBe('plain');
});

test('近接の語はそれぞれ 1 セグメント、入れ子の AND は全体で 1 つの候補になる', () => {
  const proximity = ['"alpha beta"[tiab:~3]', '"alphas beta"[tiab:~3]'];
  const group = '(("wide one"[tiab] OR wide*[tiab]) AND ("other two"[tiab] OR other*[tiab]))';
  const operands = ['"Head One"[Mesh]', '"phrase one"[tiab]', ...proximity, group];
  const expression = operands.join(' OR ');
  const segments = tokenizeExpression(expression);
  expect(segments.filter((s) => s.text.includes(':~'))).toEqual(proximity.map((text) => ({ text, kind: 'freeword' })));
  expect(segments.map((s) => s.text).join('')).toBe(expression);
  expect(tokenizeOperands(expression).filter((t) => t.isOperand).map((t) => t.text)).toEqual(operands);
});
