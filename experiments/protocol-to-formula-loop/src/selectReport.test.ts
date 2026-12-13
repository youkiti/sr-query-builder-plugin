/** @jest-environment node */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConditions } from './conditions';
import { runPath } from './runDir';
import { createSelectLedger } from './selectLedger';
import { decide, main } from './selectReport';
import { hashInputs } from './selectRun';
import { splitReviews } from './split';
import { targetReviews } from './startRuns';
import { fixture, record, review, writeJson, writeLines } from './testFixtures';

const opus = { version: 'v1selopus', studyRecall: 0.8, failures: 3, medianHits: 100, confidenceInterval: null, costPerRun: 1, knownCostPerRun: 1 };
const candidate = { ...opus, version: 'v1selast', confidenceInterval: [-0.029, 0.01] as [number, number], costPerRun: 0.5, knownCostPerRun: 0.5 };

test.each<[number, number, number | null, boolean]>([
  [-0.03, 3, 150, false], [-0.02999999, 3, 150, true], [-0.02, 4, 150, false],
  [-0.02, 3, 150.000001, false], [-0.02, 3, null, false], [-0.02, 2, 149, true],
])('区間下限 %s、失敗 %s 本、件数中央値 %s の合否は %s', (lower, failures, medianHits, passed) => {
  const result = decide([opus, { ...candidate, confidenceInterval: [lower, 0.01] as [number, number], failures, medianHits }]);
  expect(result.rows[1]!.passed).toBe(passed);
  expect(result.recommendation).toBe(passed ? candidate.version : opus.version);
});

test.each([
  { cost: 1.2, known: 1.2, recall: 0.9, expected: opus.version, changes: false },
  { cost: 1.2, known: 0.5, recall: 0.9, expected: opus.version, changes: true },
  { cost: 1, known: 1, recall: 0.81, expected: candidate.version, changes: false },
  { cost: 1, known: 1, recall: 0.79, expected: opus.version, changes: false },
])('合格しても費用と同額時の再現率で選ぶ: %j', ({ cost, known, recall, expected, changes }) => {
  expect(decide([opus, { ...candidate, studyRecall: recall, costPerRun: cost, knownCostPerRun: known }]))
    .toMatchObject({ recommendation: expected, unknownCostChangesRecommendation: changes });
});

test('基準の中央値がなければ全候補を外す', () => {
  expect(decide([{ ...opus, medianHits: null }, candidate, { ...candidate, version: 'v1selsol' }]).recommendation).toBe(opus.version);
});

test('検証群全体で欠損と別日の採点を拒否し、そろえば集計値だけを書き出す', () => {
  const root = mkdtempSync(join(tmpdir(), 'p2f-select-report-'));
  const runtime = { casesDir: root, reportsDir: root, env: { COCHRANE_BENCH_DIR: root }, now: () => new Date(),
    stdout: jest.fn(), stderr: jest.fn(), fetchImpl: jest.fn() };
  const rows = Array.from({ length: 246 }, (_, i) => review(i + 1));
  fixture(root, rows);
  writeLines(join(root, 'evaluable.jsonl'), rows.map((row) => record(row)));
  const split = splitReviews(rows);
  const reviews = rows.filter((row) => split.get(row.pmcid) === 'validation');
  expect(reviews).toHaveLength(74);
  const run = () => main(['--runs', root], runtime);
  expect(run).toThrow('select-manifest.json');
  for (const { pmcid } of reviews) {
    mkdirSync(join(root, pmcid));
    writeFileSync(join(root, pmcid, 'protocol.md'), '合成プロトコル');
  }
  const targets = targetReviews({ root, version: opus.version, subset: 'validation', openTestSet: false, runsPerReview: 3 }, runtime);
  const inputs = hashInputs(targets.reverse(), runtime);
  expect(inputs).toMatch(/^[a-f0-9]{64}$/);
  expect(hashInputs(targets.map((row) => ({ ...row, excludedStudies: row.excludedStudies + 1 })), runtime)).not.toBe(inputs);
  writeJson(join(root, 'select-manifest.json'), { inputs });
  const ledger = createSelectLedger(root, 100);
  const first = reviews[0]!.pmcid;
  const score = { status: 'scored', failed: true, failure: 'no_submission', allCaptured: false, hits: 0,
    studyRecall: 0, pmidRecall: 0, missedStudies: 4, f7: 0, submission: null, submitAttempts: 0, measuredAt: '2026-12-13T00:00:00Z' };
  for (const version of [opus.version, candidate.version, 'v1selsol', 'v1selq35']) {
    const conditions = loadConditions(version);
    for (const { pmcid, cutoffDate } of reviews) for (let runIndex = 1; runIndex <= 3; runIndex++) {
      const dir = runPath(root, version, pmcid, runIndex);
      const job = { version, pmcid, runIndex };
      ledger.reserve(job, 0.01);
      if (version === opus.version && pmcid === first && runIndex === 1) continue;
      writeJson(join(dir, 'run.json'), { ...job, cutoffDate, conditions });
      const respondedProviders = conditions.provider ? ['Feather-less'] : undefined;
      writeJson(join(dir, 'agent.json'), { status: 'no_submission', respondedModels: [conditions.model], respondedProviders, extractionCalls: 1, generationCalls: 2,
        promptTokens: 10, outputTokens: 2, startedAt: '2026-12-12T12:00:00Z', finishedAt: '2026-12-12T12:00:20Z' });
      writeJson(join(dir, 'score.json'), score);
    }
  }
  const report = join(root, 'select-default-validation.json');
  const providers = [undefined, [], ['Featherless', '別の提供元']];
  const agents = providers.map((respondedProviders, i) => {
    const path = join(runPath(root, 'v1selq35', first, i + 1), 'agent.json');
    const agent = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeJson(path, { ...agent, respondedProviders });
    return { path, agent };
  });
  expect(run).toThrow(/v1selopus 1 本.*v1selq35 3 本/);
  for (const { path, agent } of agents) writeJson(path, agent);
  const dir = runPath(root, opus.version, first, 1);
  writeJson(join(dir, 'run.json'), { version: opus.version, pmcid: first, runIndex: 1,
    cutoffDate: reviews[0]!.cutoffDate, conditions: loadConditions(opus.version) });
  writeJson(join(dir, 'agent.json'), { status: 'extraction_failed', respondedModels: [loadConditions(opus.version).model],
    extractionCalls: 3, generationCalls: 0, promptTokens: 10, outputTokens: 2, startedAt: '2026-12-12T12:00:00Z', finishedAt: '2026-12-12T12:00:20Z' });
  writeJson(join(dir, 'score.json'), { ...score, measuredAt: '2026-12-13T01:00:00+09:00' });
  expect(run).toThrow('2 日');
  expect(existsSync(report)).toBe(false);
  expect(runtime.stdout).not.toHaveBeenCalled();
  writeJson(join(dir, 'score.json'), score);
  mkdirSync(dir + '.failed-20261212T120000Z');
  ledger.reserve({ version: opus.version, pmcid: first, runIndex: 1 }, 1)({
    outcome: 'ok', cost: 0.5, listCost: 0.75, model: null, provider: null,
    promptTokens: 100, completionTokens: 20, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  });
  expect(run()).toBe(0);
  const text = readFileSync(report, 'utf8');
  expect(text).not.toContain('PMC');
  const summary = JSON.parse(text).rows[0];
  expect(summary.costPerRun).toBeCloseTo((222 * 0.01 + 0.5) / 222, 12);
  expect(summary).toMatchObject({ backups: 1, knownCostPerRun: 0.5 / 222, listCostPerRun: 0.75 / 222,
    failures: 222, no_submission: 222, extraction_failed: 1, unknownCostCalls: 222,
    medianSeconds: 20, medianCalls: 3, promptTokens: 2220 });
  expect(runtime.fetchImpl).not.toHaveBeenCalled();
});
