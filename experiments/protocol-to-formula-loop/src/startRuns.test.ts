/** @jest-environment node */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, parseRunOptions, targetReviews, type RunRuntime } from './startRuns';
import { fixture, record, review, writeJson, writeLines } from './testFixtures';
import { splitReviews } from './split';
import { selectTestHalf, testHalfSha256 } from './testHalf';

test('群と回数を検査し、試験群は明示的に開ける指定を要求する', () => {
  const args = ['--out', 'runs', '--version', 'v0', '--subset', 'test', '--runs-per-review', '1'];
  expect(() => parseRunOptions(args, '--out')).toThrow('--open-test-set');
  expect(parseRunOptions([...args, '--open-test-set'], '--out').openTestSet).toBe(true);
  for (const n of ['0', '1.5', 'NaN']) expect(() => parseRunOptions([...args.slice(0, -1), n, '--open-test-set'], '--out')).toThrow();
});
test('評価可能な指定群の入力だけから実行を作り、上書きしない', () => {
  const root = mkdtempSync(join(tmpdir(), 'p2f-start-'));
  const casesDir = join(root, 'cases');
  const rows = Array.from({ length: 10 }, (_, i) => review(i + 1));
  fixture(root, rows);
  writeLines(join(casesDir, 'evaluable.jsonl'), rows.map((row) => record(row)));
  const dev = rows.filter((row) => splitReviews(rows).get(row.pmcid) === 'development');
  writeJson(join(casesDir, 'subsets.json'), { smoke: [dev[0]!.pmcid], fixed: dev.map((r) => r.pmcid) });
  for (const row of rows) { mkdirSync(join(casesDir, row.pmcid)); writeFileSync(join(casesDir, row.pmcid, 'protocol.md'), '合成プロトコル'); }
  const runtime: RunRuntime = { casesDir, env: { COCHRANE_BENCH_DIR: root }, now: () => new Date('2026-01-01Z'),
    stdout: jest.fn(), stderr: jest.fn(), fetchImpl: jest.fn(async () => { throw new Error('通信は禁止です'); }) };
  const args = ['--out', join(root, 'runs'), '--version', 'v0', '--subset', 'smoke', '--runs-per-review', '2'];
  expect(main(args, runtime)).toBe(0);
  expect(runtime.stdout).toHaveBeenCalledWith('作成: 2 件\n');
  const info = readFileSync(join(root, 'runs/v0', dev[0]!.pmcid, 'run-2/run.json'), 'utf8');
  expect(info).not.toMatch(/included|studies|00000001/);
  expect(() => main(args, runtime)).toThrow('既に');
  const options = parseRunOptions(args, '--out');
  expect(targetReviews({ ...options, subset: 'fixed' }, runtime)).toHaveLength(dev.length);
  expect(targetReviews({ ...options, subset: 'validation' }, runtime)).toHaveLength(3);
  expect(() => targetReviews({ ...options, subset: 'test' }, runtime)).toThrow('--open-test-set');
  expect(runtime.fetchImpl).not.toHaveBeenCalled();
});

test('分割を保ったまま原著式0件だけ実行対象から除く', () => {
  const root = mkdtempSync(join(tmpdir(), 'p2f-start-empty-'));
  const rows = Array.from({ length: 20 }, (_, i) => review(i + 1));
  const before = splitReviews(rows);
  const excluded = rows.find((row) => before.get(row.pmcid) === 'development')!;
  excluded.n_records = 0;
  fixture(root, rows);
  writeLines(join(root, 'evaluable.jsonl'), rows.map((row) => record(row)));
  const runtime: RunRuntime = { casesDir: root, env: { COCHRANE_BENCH_DIR: root }, now: () => new Date(), stdout: jest.fn(), stderr: jest.fn(), fetchImpl: jest.fn() };
  const selected = targetReviews({ root, version: 'v0', subset: 'development', runsPerReview: 1, openTestSet: false }, runtime);
  expect(splitReviews(rows)).toEqual(before);
  expect(selected.map((row) => row.pmcid)).toEqual(rows.filter((row) => before.get(row.pmcid) === 'development' && row !== excluded).map((row) => row.pmcid));
});

test('開封指定と道具の許可を両方要求し、評価可能な試験群の抽出だけを返す', () => {
  const root = mkdtempSync(join(tmpdir(), 'p2f-start-half-'));
  const runtime: RunRuntime = { casesDir: root, env: { COCHRANE_BENCH_DIR: root }, now: () => new Date(),
    stdout: jest.fn(), stderr: jest.fn(), fetchImpl: jest.fn() };
  const args = ['--out', root, '--version', 'v0', '--subset', 'test-half', '--runs-per-review', '1'];
  expect(() => parseRunOptions(args, '--out')).toThrow('試験群には --open-test-set が必要です');
  const options = parseRunOptions([...args, '--open-test-set'], '--out');
  expect(() => targetReviews({ ...options, openTestSet: false }, runtime)).toThrow('--open-test-set');
  expect(() => targetReviews(options, runtime)).toThrow('この道具は test-half に対応していません');
  expect(() => targetReviews({ ...options, subset: 'test' }, runtime, { allowTestHalf: true }))
    .toThrow('試験群の全体は対象にできません（plan-test-half.md）');

  const rows = Array.from({ length: 10 }, (_, i) => review(i + 1));
  const splits = splitReviews(rows);
  const input = rows.filter((row) => splits.get(row.pmcid) === 'test');
  input[0]!.n_records = 0;
  fixture(root, rows);
  writeLines(join(root, 'evaluable.jsonl'), rows.map((row) => record(row)));
  const { selected } = selectTestHalf(input.slice(1), 2);
  runtime.testHalf = { total: 4, size: 2, sha256: testHalfSha256(selected) };
  expect(targetReviews(options, runtime, { allowTestHalf: true }).map((row) => row.pmcid)).toEqual(selected.map((row) => row.pmcid));
});
