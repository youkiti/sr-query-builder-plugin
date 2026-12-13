import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { config } from 'dotenv';
import type { Agent } from './appRun';
import { comparePaired } from './compare';
import { loadConditions } from './conditions';
import { matchesModel, matchesProvider } from './meteredFetch';
import type { ScoredRun } from './metrics';
import { readRun, runPath, writeJson } from './runDir';
import { readSubmissionState, scoreMatchesSubmission, type StoredScore } from './scoreRuns';
import { budgetStopPath, readSelectLedger } from './selectLedger';
import { countBackups, finished, hashInputs } from './selectRun';
import { targetReviews, type RunRuntime } from './startRuns';
import { defaultRuntime } from './tool';

const base = 'v1selopus';
const versions = [base, 'v1selast', 'v1selsol', 'v1selq35'];
const runsPerReview = 3, reviewCount = 74, denominator = runsPerReview * reviewCount;

interface Metrics {
  version: string; studyRecall: number; confidenceInterval: [number, number] | null; failures: number;
  medianHits: number | null; costPerRun: number; knownCostPerRun: number;
}

export function decide<T extends Metrics>(results: T[]) {
  const opus = results.find((row) => row.version === base)!;
  const rows = results.map((row) => {
    const hitsRatio = row.medianHits === null || opus.medianHits === null || opus.medianHits <= 0 ? null : row.medianHits / opus.medianHits;
    const passed = row.version === base ? null : row.confidenceInterval !== null && row.confidenceInterval[0] > -0.03
      && row.failures <= opus.failures && hitsRatio !== null && hitsRatio <= 1.5;
    return { ...row, hitsRatio, passed };
  });
  const choose = (key: 'costPerRun' | 'knownCostPerRun') => rows.filter((row) => row.version === base || row.passed)
    .sort((a, b) => a[key] - b[key] || b.studyRecall - a.studyRecall)[0]!.version;
  const recommendation = choose('costPerRun'), knownCostRecommendation = choose('knownCostPerRun');
  return { rows, recommendation, knownCostRecommendation, unknownCostChangesRecommendation: recommendation !== knownCostRecommendation };
}

function collect(root: string, version: string, reviews: ReturnType<typeof targetReviews>, runtime: RunRuntime) {
  const conditions = loadConditions(version, runtime.harnessDir);
  const { provider } = conditions;
  const agents: Agent[] = [], days = new Set<string>();
  let missing = 0;
  const perReview = reviews.map(({ pmcid, tier, cutoffDate }) => {
    const runs: ScoredRun[] = [];
    for (let runIndex = 1; runIndex <= runsPerReview; runIndex++) {
      const dir = runPath(root, version, pmcid, runIndex);
      try {
        const run = readRun(dir);
        const agent = JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')) as Agent;
        const score = JSON.parse(readFileSync(join(dir, 'score.json'), 'utf8')) as StoredScore;
        if (run.version !== version || run.pmcid !== pmcid || run.runIndex !== runIndex || run.cutoffDate !== cutoffDate
          || !isDeepStrictEqual(run.conditions, conditions) || !finished(agent.status)
          || !Array.isArray(agent.respondedModels) || !agent.respondedModels.length || !agent.respondedModels.every((m) => matchesModel(conditions.model, m))
          || (provider !== undefined && (!Array.isArray(agent.respondedProviders) || !agent.respondedProviders.length
            || !agent.respondedProviders.every((p) => matchesProvider(provider, p))))
          || score.status !== 'scored' || !scoreMatchesSubmission(score, readSubmissionState(dir))
          || typeof score.measuredAt !== 'string' || typeof score.failed !== 'boolean' || typeof score.allCaptured !== 'boolean'
          || ![score.hits, score.studyRecall, score.missedStudies].every(Number.isFinite)) {
          missing++;
          continue;
        }
        days.add(new Date(score.measuredAt).toISOString().slice(0, 10));
        agents.push(agent);
        runs.push(score);
      } catch { missing++; }
    }
    return { pmcid, tier, runs };
  });
  return { version, perReview, agents, days, missing };
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

function summarize(root: string, data: ReturnType<typeof collect>, reference: ReturnType<typeof collect>, ledger: ReturnType<typeof readSelectLedger>) {
  const { version, agents, perReview } = data;
  const comparison = comparePaired(reference.perReview, perReview);
  const scores = perReview.flatMap((review) => review.runs);
  const attempts = ledger.filter((row) => row.version === version);
  if (!attempts.length) throw new Error(`${version} の費用台帳がありません`);
  const known = attempts.filter((row) => !row.unknown);
  const sum = (get: (agent: Agent) => number) => agents.reduce((total, agent) => total + get(agent), 0);
  return {
    version, studyRecall: comparison.studyRecall.candidate!, difference: comparison.studyRecall.difference,
    confidenceInterval: comparison.studyRecall.confidenceInterval, medianHits: comparison.medianHits.candidate,
    allCapturedRate: comparison.allCapturedRate.candidate, missedStudies: comparison.missedStudies.candidate,
    tiers: { 'cc-by': comparison.tiers['cc-by'].studyRecall, 'cc-by-nc': comparison.tiers['cc-by-nc'].studyRecall },
    failures: scores.filter((s) => s.failed).length,
    zero_hits: scores.filter((s) => s.failure === 'zero_hits').length, invalid_submission: scores.filter((s) => s.failure === 'invalid_submission').length,
    no_submission: scores.filter((s) => s.failure === 'no_submission').length, extraction_failed: agents.filter((a) => a.status === 'extraction_failed').length,
    costPerRun: attempts.reduce((total, row) => total + row.cost, 0) / denominator,
    knownCostPerRun: known.reduce((total, row) => total + row.cost, 0) / denominator,
    listCostPerRun: known.reduce((total, row) => total + (row.listCost ?? 0), 0) / denominator,
    unknownCostCalls: attempts.length - known.length, backups: countBackups(root, version),
    medianSeconds: median(agents.map((a) => (Date.parse(a.finishedAt) - Date.parse(a.startedAt)) / 1000)),
    medianCalls: median(agents.map((a) => a.extractionCalls + a.generationCalls)),
    promptTokens: sum((a) => a.promptTokens), outputTokens: sum((a) => a.outputTokens), reasoningTokens: sum((a) => a.reasoningTokens ?? 0),
    cachedTokens: sum((a) => a.cachedTokens ?? 0), cacheWriteTokens: sum((a) => a.cacheWriteTokens ?? 0),
    respondedModels: [...new Set(agents.flatMap((a) => a.respondedModels))], respondedProviders: [...new Set(agents.flatMap((a) => a.respondedProviders ?? []))],
  };
}

export function main(args: string[], runtime: RunRuntime = defaultRuntime()): number {
  const root = args[1];
  if (args.length !== 2 || args[0] !== '--runs' || !root || root.startsWith('--')) throw new Error('--runs に実行の根が必要です');
  if (existsSync(budgetStopPath(root))) throw new Error('費用の上限で止まったため判定しない');
  const path = join(root, 'select-manifest.json');
  if (!existsSync(path)) throw new Error('select-manifest.json がありません');
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as { inputs?: string };
  const reviews = targetReviews({ root, version: base, subset: 'validation', openTestSet: false, runsPerReview }, runtime);
  if (manifest.inputs !== hashInputs(reviews, runtime)) throw new Error('inputs が最初の実行と異なります');
  if (reviews.length !== reviewCount) throw new Error(`検証群が 74 件ではありません（${reviews.length} 件）`);
  const data = versions.map((version) => collect(root, version, reviews, runtime));
  const days = new Set(data.flatMap((row) => [...row.days]));
  if (data.some((row) => row.missing) || days.size !== 1) {
    const counts = data.map((row) => `${row.version} ${row.missing} 本`).join('、');
    throw new Error(`不足・不正: ${counts}。採点日（UTC）は全版で 1 日が必要です（${days.size} 日）`);
  }
  const ledger = readSelectLedger(root);
  const result = decide(data.map((row) => summarize(root, row, data[0]!, ledger)));
  const reports = runtime.reportsDir ?? resolve(__dirname, '../reports');
  mkdirSync(reports, { recursive: true });
  writeJson(join(reports, 'select-default-validation.json'), {
    base, subset: 'validation', reviews: reviews.length, runsPerReview, measuredDate: [...days][0], ...result,
  });
  const line = (values: unknown[]) => '| ' + values.map((v) => String(v ?? '—').replace(/[|\r\n]/g, ' ')).join(' | ') + ' |';
  const headers = ['版', '合否', '再現率', '差', '95%信頼区間', '失敗', '0 件', '無効', '未提出', '抽出失敗', '件数中央値', '比',
    'USD/本', '判明分/本', '割引なし/本', '不明送信', '退避', '全捕捉率', '取りこぼし研究数', '秒中央値', '呼び出し中央値'];
  const details = ['版', 'cc-by 差', '95%信頼区間', 'cc-by-nc 差', '95%信頼区間', '入力', '出力', '推論', '読出', '書込', '応答モデル', '応答提供元'];
  runtime.stdout([`おすすめの候補: ${result.recommendation}（費用不明を除くと ${result.knownCostRecommendation}）`,
    '', line(headers), line(headers.map(() => '---')),
    ...result.rows.map((r) => line([r.version, r.passed === null ? '基準' : r.passed ? '合格' : '不合格', r.studyRecall, r.difference, r.confidenceInterval,
      r.failures, r.zero_hits, r.invalid_submission, r.no_submission, r.extraction_failed, r.medianHits, r.hitsRatio,
      r.costPerRun, r.knownCostPerRun, r.listCostPerRun, r.unknownCostCalls, r.backups, r.allCapturedRate, r.missedStudies, r.medianSeconds, r.medianCalls])),
    '', line(details), line(details.map(() => '---')),
    ...result.rows.map((r) => line([r.version, r.tiers['cc-by'].difference, r.tiers['cc-by'].confidenceInterval,
      r.tiers['cc-by-nc'].difference, r.tiers['cc-by-nc'].confidenceInterval, r.promptTokens, r.outputTokens, r.reasoningTokens,
      r.cachedTokens, r.cacheWriteTokens, r.respondedModels, r.respondedProviders]))].join('\n') + '\n');
  return 0;
}

if (require.main === module) {
  config();
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(String(error) + '\n'); process.exitCode = 1; }
}
