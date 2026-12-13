/** @jest-environment node */
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyDifference, main } from './appModelReport';
import { runPath } from './runDir';
import { writeJson, writeLines } from './testFixtures';

test.each<[number, number, number, string]>([
  [-0.03, -0.05, -0.01, 'below'], [-0.03, -0.06, 0, 'inconclusive'],
  [0.03, 0.01, 0.05, 'above'], [0.03, 0, 0.06, 'comparable'],
  [-0.029, -0.05, 0, 'comparable'], [0, 0, 0, 'comparable'],
  [0.029, 0.01, 0.05, 'inconclusive'], [-0.01, -0.02, -0.001, 'inconclusive'],
])('差 %s と区間 [%s, %s] を %s と判定する', (difference, lower, upper, result) => {
  expect(classifyDifference(difference, [lower, upper])).toBe(result);
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'p2f-report-'));
  const runtime = { casesDir: root, reportsDir: root, stdout: jest.fn() };
  const version = 'v1appast', id = 'PMC1234567';
  writeJson(join(root, 'subsets.json'), { fixed: [id] });
  writeJson(join(root, 'compare-v1app-v1appast-fixed.json'), {
    base: 'v1app', candidate: version, subset: 'fixed', reviews: 1, runsPerReview: 1, candidateRunsPerReview: 3,
    comparison: { studyRecall: { base: 0.8, candidate: 0.85, difference: 0.05, confidenceInterval: [0.01, 0.1] },
      allCapturedRate: { candidate: 0.6 }, missedStudies: { candidate: 4 }, failureRate: { candidate: 0.1 },
      medianHits: { candidate: 100 }, hitsRatioAll: { median: 2.1 }, reasons: ['PMID1234567'] },
  });
  const dir = (i: number) => runPath(root, version, id, i);
  const run = () => main(['--root', root, '--base', 'v1app', '--versions', version, '--subset', 'fixed'], runtime);
  return { root, runtime, version, dir, run };
}

test('比較結果と現行の実行だけを集計し、退避分を含む費用も別に示す', () => {
  const { root, version, dir, runtime, run } = setup();
  ['completed', 'extraction_failed', 'no_submission'].forEach((status, i) => {
    writeJson(join(dir(i + 1), 'agent.json'), { status, extractionCalls: 1, generationCalls: i, promptTokens: 3, outputTokens: 2,
      reasoningTokens: 1, cost: 0.25, unknownCostCalls: i, respondedModels: ['モデル'], respondedProviders: ['提供元'],
      startedAt: '2026-01-01T00:00:00Z', finishedAt: `2026-01-01T00:0${i + 1}:00Z`, note: '秘密の式' });
    writeJson(join(dir(i + 1), 'score.json'), { studyRecall: [0.85, 0.8, 0.9][i] });
  });
  writeJson(join(dir(1) + '.failed-20260101T000000Z', 'agent.json'), { status: 'error' });
  writeLines(join(root, 'cost-ledger.jsonl'), [{ version, cost: 1 }, { version, cost: null }, { version: '別', cost: 2 }]);
  expect(run()).toBe(0);
  const output = readFileSync(join(root, 'app-models-fixed.json'), 'utf8');
  expect(JSON.parse(output).rows).toMatchObject([{ version, classification: 'above', baseRecall: 0.8, candidateRecall: 0.85,
    completed: 1, extractionFailed: 1, noSubmission: 1, backups: 1, medianMinutes: 2, medianCalls: 2,
    promptTokens: 9, outputTokens: 6, reasoningTokens: 3, ledgerCost: 2.5, medianHitsRatio: 2.1,
    respondedModels: ['モデル'], respondedProviders: ['提供元'] }]);
  expect(runtime.stdout).toHaveBeenCalledWith(expect.stringContaining('| v1appast |'));
  writeJson(join(dir(1), 'score.json'), { studyRecall: 0.5 });
  expect(run).toThrow(/^v1appast の比較結果と採点が一致しません$/);
  expect(output + JSON.stringify(runtime.stdout.mock.calls)).not.toMatch(/PMC|PMID|秘密の式/);
});

test('不足と失敗は識別子を出さず件数だけで止める', () => {
  const { dir, run, runtime } = setup();
  mkdirSync(dir(1), { recursive: true });
  writeJson(join(dir(2), 'agent.json'), { status: 'error', note: '秘密の式' });
  expect(run).toThrow(/^v1appast の実行フォルダ不足 1 件、agent.json・score.json の不足・不正 1 件、error 1 件$/);
  expect(runtime.stdout).not.toHaveBeenCalled();
});
