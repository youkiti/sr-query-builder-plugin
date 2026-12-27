/** @jest-environment node */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitKey, splitReviews } from './split';
import { fixture, record, review, writeLines } from './testFixtures';
import { hidePmcids, main, resolveTestHalf, selectTestHalf, testHalfSha256, TEST_HALF_SALT, TEST_HALF_SEED, TEST_HALF_SHA256 } from './testHalf';

test('文中のすべての PMCID を伏せ、ほかの数字は残す', () => {
  expect(hidePmcids('PMC123/PMC456/run-2')).toBe('PMC-/PMC-/run-2');
});

function rows(first: number, second: number) {
  return Array.from({ length: first + second }, (_, i) => ({ ...review(i + 1),
    tier: i < first ? 'cc-by' as const : 'cc-by-nc' as const }));
}

test('同じ剰余なら件数の多いティアに足し、入力順を保って重なりなく二分する', () => {
  const input = rows(25, 99);
  const { selected, rest } = selectTestHalf(input);
  expect(selected).toHaveLength(62);
  expect(rest).toHaveLength(62);
  expect(selected.filter((row) => row.tier === 'cc-by')).toHaveLength(12);
  expect(selected.filter((row) => row.tier === 'cc-by-nc')).toHaveLength(50);
  expect(new Set([...selected, ...rest])).toEqual(new Set(input));
  for (const order of [input, [...input].reverse(), [...input.slice(37), ...input.slice(0, 37)]]) {
    const result = selectTestHalf(order);
    expect(result.selected).toEqual(order.filter((row) => selected.includes(row)));
    expect(result.rest).toEqual(order.filter((row) => rest.includes(row)));
  }
  expect(selectTestHalf(input, 62, TEST_HALF_SEED + 1).selected).not.toEqual(selected);
});

test('剰余が大きいティアを優先し、剰余も件数も同じならティアの定義順で決める', () => {
  expect(selectTestHalf(rows(2, 5), 2).selected.map((row) => row.tier)).toEqual(['cc-by', 'cc-by-nc']);
  expect(selectTestHalf(rows(3, 3).reverse(), 1).selected[0]!.tier).toBe('cc-by');
});

test('ティアごとにシードと分割キーのハッシュが小さい順に抽出する', () => {
  const input = rows(10, 6);
  input[0]!.cochrane_id = null;
  input[1]!.cochrane_id = 'CD000002.pub2';
  const { selected } = selectTestHalf(input, 8);
  const hash = (key: string) => createHash('sha256').update(`${TEST_HALF_SALT}:${TEST_HALF_SEED}:${key}`).digest('hex');
  for (const tier of ['cc-by', 'cc-by-nc']) {
    const ordered = input.filter((row) => row.tier === tier).sort((a, b) => hash(splitKey(a)).localeCompare(hash(splitKey(b))));
    expect(new Set(selected.filter((row) => row.tier === tier))).toEqual(new Set(ordered.slice(0, ordered.length / 2)));
  }
});

test('件数の範囲外と分割キーの重複を識別子を出さずに拒む', () => {
  const input = rows(1, 1);
  for (const size of [0, 1.5, 3, NaN]) expect(() => selectTestHalf(input, size)).toThrow('抽出件数');
  expect(selectTestHalf(input, 2).selected).toEqual(input);
  const duplicate = () => selectTestHalf([input[0]!, { ...input[1]!, cochrane_id: 'CD000001.pub2' }], 1);
  expect(duplicate).toThrow('重複');
  expect(duplicate).not.toThrow(/PMC|CD000001/);
});

test('総数と辞書順の一覧のハッシュが固定値に合うときだけ抽出分を返す', () => {
  const input = rows(4, 4).reverse();
  const { selected } = selectTestHalf(input, 4);
  const sha256 = createHash('sha256').update(selected.map((row) => row.pmcid).sort().join('\n')).digest('hex');
  const expected = { total: 8, size: 4, sha256 };
  expect(testHalfSha256(selected)).toBe(sha256);
  expect(resolveTestHalf(input, expected)).toEqual(selected);
  expect(() => resolveTestHalf(input, { ...expected, total: 9 })).toThrow('試験群の件数');
  expect(() => resolveTestHalf(input, { ...expected, sha256: null })).toThrow('まだ抽出していません');
  const mismatch = () => resolveTestHalf(input, { ...expected, sha256: '別の値' });
  expect(mismatch).toThrow('計画書に固定した抽出と一致しません');
  expect(mismatch).not.toThrow(/PMC|CD\d/);
});

test('試験群の集計と抽出のハッシュだけを表示し、記録が欠けても識別子を出さない', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p2f-test-half-'));
  const input = rows(50, 198);
  const splits = splitReviews(input);
  const testRows = input.filter((row) => splits.get(row.pmcid) === 'test');
  const hash = testHalfSha256(selectTestHalf(testRows).selected);
  const write = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    fixture(dir, input);
    const path = join(dir, 'evaluable.jsonl');
    writeLines(path, input.map((row) => record(row)));
    expect(main(dir, dir)).toBe(TEST_HALF_SHA256 === null || TEST_HALF_SHA256 === hash ? 0 : 1);
    const output = write.mock.calls.map(([line]) => line).join('');
    expect(output).not.toMatch(/PMC|CD\d|合成レビュー/);
    expect(output).toContain(String(TEST_HALF_SEED));
    expect(output).toContain('cc-by\t25\t12\t13');
    expect(output).toContain('cc-by-nc\t99\t50\t49');
    expect(output).toContain('計\t124\t62\t62');
    expect(output).toContain(hash);
    writeLines(path, input.map((row) => row === testRows[0] ? { ...record(row), withinCutoff: [] } : record(row)));
    expect(() => main(dir, dir)).toThrow('試験群の件数');
    writeLines(path, []);
    expect(() => main(dir, dir)).toThrow('評価可能性の記録');
    expect(() => main(dir, dir)).not.toThrow(/PMC|CD\d/);
  } finally {
    write.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
