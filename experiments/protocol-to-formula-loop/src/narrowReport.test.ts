/** @jest-environment node */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractCandidates } from './narrowing';
import type { Runtime } from './narrowPilot';
import { main } from './narrowReport';
import { splitReviews } from './split';
import { fixture, pmids, record, review, writeJson, writeLines } from './testFixtures';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const day = '2026-12-28T00:00:00Z';
const measured = (hits: number, capturedPmids: string[]) => ({ status: 'measured', hits, capturedPmids });

function setup(lastDate = day, firstRule: unknown = measured(50, pmids.slice(0, 1))) {
  const root = mkdtempSync(join(tmpdir(), 'p2f-narrow-report-'));
  const casesDir = join(root, 'cases'), output = join(root, 'report.json');
  const rows = Array.from({ length: 15 }, (_, i) => review(i + 1));
  fixture(root, rows);
  writeLines(join(casesDir, 'evaluable.jsonl'), rows.map((row) => record(row)));
  const split = splitReviews(rows), version = 'opus56-A';
  const reviews = rows.filter((row) => split.get(row.pmcid) === 'development');
  const query = 'a OR b', original = sha(query), rule = sha('b');
  const { candidates } = extractCandidates({ combinationExpression: null, blocks: [{ id: '1', expression: query, isCombination: false }] });
  const captures = [pmids.slice(0, 3), pmids.slice(0, 1), pmids.slice(2, 3)];
  reviews.forEach(({ pmcid, cutoffDate }, i) => {
    const dir = join(root, 'v15o', pmcid, 'run-1');
    writeJson(join(dir, 'run.json'), { pmcid, cutoffDate, version: 'v15o' });
    writeJson(join(dir, 'submission.json'), { query });
    writeJson(join(dir, 'score.json'), { submission: { querySha256: original } });
    writeFileSync(join(dir, 'protocol.md'), '合成プロトコル');
    writeFileSync(join(dir, 'formula.md'), '## PubMed\n```\n#1 a OR b\n```\n');
    writeJson(join(root, 'measure', pmcid + '.json'), { candidatesSha256: sha(JSON.stringify(candidates)), hits: 100, losses: [5, 1], measuredAt: day });
    writeJson(join(root, 'runs', version, pmcid, 'result.json'), { version, pmcid, promptTokens: 20, completionTokens: 5,
      reasoningTokens: 1, elapsedMs: 100 + i, remove: i === 0 ? [{ number: 1, reason: '対象外' }] : [],
      status: i === 2 ? 'failed' : 'selected', failure: i === 2 ? 'format' : undefined,
      query: ['b', query, null][i], querySha256: [rule, original, null][i] });
    writeJson(join(root, 'scores', pmcid + '.json'), {
      measuredAt: { [original]: day, [rule]: i === 2 ? lastDate : day },
      outcomes: { [original]: measured(100 * (i + 1), captures[i]!),
        [rule]: i === 0 ? firstRule : measured(50, captures[i]!) },
    });
  });
  writeLines(join(root, 'select-ledger.jsonl'), [...reviews, reviews[0]!].flatMap(({ pmcid }, i) => [
    { type: 'start', id: String(i), pmcid, version, runIndex: 1, reserve: 1 },
    { type: 'end', id: String(i), cost: i === 3 ? null : 0.25, listCost: null },
  ]));
  const runtime: Runtime = { reviewCount: 3, casesDir, env: { COCHRANE_BENCH_DIR: root }, git: jest.fn(), fetchImpl: jest.fn(),
    stdout: jest.fn(), stderr: jest.fn(), now: () => new Date(day), sleep: async () => undefined };
  const run = () => main(['--root', root, '--source', root, '--versions', version, '--output', output], runtime);
  return { run, output };
}

test('3 件のうち 1 件は失敗、1 件は変更なし。研究甲は報告が片方残る', () => {
  const s = setup();
  expect(s.run()).toBe(0);
  const text = readFileSync(s.output, 'utf8');
  expect(text).not.toMatch(/PMC\d+|対象外|a OR b/);
  const report = JSON.parse(text);
  const primary = report.primary.versions[0], secondary = report.secondary.versions[0];
  expect(primary).toMatchObject({
    cost: { calls: 3, total: 1.75, unknownCostCalls: 1, elapsedMs: { median: 101, max: 102 } },
    failures: { total: 1, byKind: { format: 1 } }, removed: { n: 2, zero: 1, median: 0.5 },
    hitsRatio: { n: 2, median: 0.75, q1: 0.625, q3: 0.875, medianHits: 125, originalMedianHits: 150 },
    nnr: { n: 2, median: 125 }, studies: { captured: 6, lost: 2, pooled: 1 / 3, reviewsWithLoss: 2, reviewsAllLost: 1, gained: 0 },
    pmids: { captured: 5, lost: 3, pooled: 0.6, largestDrop: 0.5 },
  });
  expect(primary.studyRecall.difference).toBeCloseTo(-2 / 12);
  expect(primary.pmidRecallDifference).toBeCloseTo(-3 / 12);
  expect(secondary.studyRecall.difference).toBeCloseTo(-1 / 12);
  expect(secondary).toMatchObject({ studies: { lost: 1 }, pmids: { lost: 2 }, hitsRatio: { n: 3, median: 1 } });
  expect(report.primary.pairwise[0]).toMatchObject({ base: 'rule', lostStudiesDifference: 1, hitsRatio: { n: 2, median: 2.5 } });
});

test('使用する式の測定日が UTC で異なれば拒否する', () => {
  expect(setup('2026-12-28T23:30:00-02:00').run).toThrow('測定日');
});

test.each([
  { outcome: measured(0, []), kind: 'zero_hits' },
  { outcome: { status: 'invalid_submission', reason: '拒否' }, kind: 'invalid_query' },
])('絞った式の $kind は副解析で元に戻す', ({ outcome, kind }) => {
  const s = setup(day, outcome);
  s.run();
  const report = JSON.parse(readFileSync(s.output, 'utf8'));
  expect(report.primary.versions[0]).toMatchObject({
    failures: { total: 2, byKind: { [kind]: 1, format: 1 } }, hitsRatio: { n: 1 }, studies: { lost: 4 },
  });
  expect(report.secondary.versions[0]).toMatchObject({ hitsRatio: { n: 3, median: 1 }, studies: { lost: 0 } });
});

test('件数があって捕捉 0 の式は、NNR 無限大として分布に残す', () => {
  const s = setup(day, measured(50, []));
  s.run();
  const report = JSON.parse(readFileSync(s.output, 'utf8'));
  expect(report.primary.versions[0].nnr).toMatchObject({ n: 2, infinite: 1, median: 'Infinity', q3: 'Infinity' });
  expect(report.primary.versions[0].failures.byKind).toEqual({ format: 1 });
});

test('測定失敗が残っていれば集計しない', () => {
  expect(setup(day, { status: 'measurement_failed', error: '通信' }).run).toThrow('未確定');
});
