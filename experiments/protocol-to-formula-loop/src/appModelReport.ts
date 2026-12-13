import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Agent } from './appRun';
import { casesDir } from './cases';
import type { PairedSummary } from './compare';
import { readLedger, UNKNOWN_COST_USD } from './costLedger';
import { runPath, writeJson } from './runDir';
import type { RunRuntime } from './startRuns';

export function classifyDifference(difference: number | null, interval: readonly [number, number] | null) {
  if (difference === null || !interval) return 'inconclusive';
  const [lower, upper] = interval;
  if (difference <= -0.03 && upper < 0) return 'below';
  if (difference >= 0.03 && lower > 0) return 'above';
  if (difference > -0.03 && lower <= 0 && upper >= 0) return 'comparable';
  return 'inconclusive';
}

interface Report {
  base: string; candidate: string; subset: string; reviews: number;
  runsPerReview: number; candidateRunsPerReview?: number; comparison: PairedSummary;
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

function collect(root: string, version: string, ids: string[], runs: number, expectedRecall: number | null) {
  const agents: Agent[] = [];
  let recall = 0;
  let missing = 0, absent = 0, errors = 0, backups = 0;
  for (const id of ids) {
    const parent = join(root, version, id);
    if (!existsSync(parent)) { missing += runs; continue; }
    try {
      backups += readdirSync(parent, { withFileTypes: true }).filter((entry) =>
        entry.isDirectory() && /^run-\d+\.failed-.+$/.test(entry.name)).length;
    } catch { missing += runs; continue; }
    for (let i = 1; i <= runs; i++) {
      const dir = runPath(root, version, id, i);
      if (!existsSync(dir)) { missing++; continue; }
      try {
        const agent = JSON.parse(readFileSync(join(dir, 'agent.json'), 'utf8')) as Agent;
        if (agent.status === 'error') errors++;
        else if (['completed', 'no_submission', 'extraction_failed'].includes(agent.status)) {
          agents.push(agent);
          recall += (JSON.parse(readFileSync(join(dir, 'score.json'), 'utf8')) as { studyRecall?: number }).studyRecall ?? NaN;
        }
        else absent++;
      } catch { absent++; }
    }
  }
  if (missing || absent || errors) {
    throw new Error(`${version} の実行フォルダ不足 ${missing} 件、agent.json・score.json の不足・不正 ${absent} 件、error ${errors} 件`);
  }
  // 比較の結果が、この実行フォルダの採点から作られたものかを確かめる。
  if (!(Math.abs(recall / agents.length - (expectedRecall ?? NaN)) < 1e-9)) throw new Error(`${version} の比較結果と採点が一致しません`);
  const sum = (value: (agent: Agent) => number) => agents.reduce((total, agent) => total + value(agent), 0);
  const count = (status: Agent['status']) => agents.filter((agent) => agent.status === status).length;
  return {
    completed: count('completed'), noSubmission: count('no_submission'), extractionFailed: count('extraction_failed'),
    medianCalls: median(agents.map((a) => a.extractionCalls + a.generationCalls)),
    promptTokens: sum((a) => a.promptTokens), outputTokens: sum((a) => a.outputTokens),
    reasoningTokens: sum((a) => a.reasoningTokens ?? 0),
    medianMinutes: median(agents.map((a) => (Date.parse(a.finishedAt) - Date.parse(a.startedAt)) / 60000)),
    respondedModels: [...new Set(agents.flatMap((a) => a.respondedModels))],
    respondedProviders: [...new Set(agents.flatMap((a) => a.respondedProviders ?? []))], backups,
  };
}

function readJson(path: string) {
  try { return JSON.parse(readFileSync(path, 'utf8')) as unknown; }
  catch { throw new Error('比較結果または固定集合を読み込めません'); }
}

export function main(args: string[], runtime: Pick<RunRuntime, 'casesDir' | 'reportsDir' | 'stdout'> = { stdout: (text) => process.stdout.write(text) }): number {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!, value = args[i + 1];
    if (!['--root', '--base', '--versions', '--subset'].includes(key) || options.has(key) || !value || value.startsWith('--')) {
      throw new Error('集計引数が不正です');
    }
    options.set(key, value);
  }
  const root = options.get('--root'), base = options.get('--base'), subset = options.get('--subset');
  const versions = options.get('--versions')?.split(',');
  if (!root || !base || !versions || ![base, ...versions].every((v) => /^[A-Za-z0-9_-]+$/.test(v))
    || (subset !== 'fixed' && subset !== 'smoke')) throw new Error('集計引数が不足しているか不正です');
  const reports = runtime.reportsDir ?? resolve(__dirname, '../reports');
  const ids = (readJson(join(runtime.casesDir ?? casesDir(), 'subsets.json')) as Record<string, string[]>)[subset];
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !/^PMC\d+$/.test(id)) || new Set(ids).size !== ids.length) {
    throw new Error('固定集合が不正です');
  }
  const ledger = readLedger(join(root, 'cost-ledger.jsonl'));
  const rows = versions.map((version) => {
    const report = readJson(join(reports, `compare-${base}-${version}-${subset}.json`)) as Report;
    const runs = report.candidateRunsPerReview ?? report.runsPerReview;
    if (report.base !== base || report.candidate !== version || report.subset !== subset || report.reviews !== ids.length
      || !report.comparison || !Number.isSafeInteger(runs) || runs < 1) throw new Error('比較結果と集計条件が一致しません');
    const c = report.comparison;
    const { difference, confidenceInterval } = c.studyRecall;
    const attempts = ledger.filter((row) => row.version === version);
    return { version, baseRecall: c.studyRecall.base, candidateRecall: c.studyRecall.candidate, difference, confidenceInterval,
      classification: classifyDifference(difference, confidenceInterval), allCapturedRate: c.allCapturedRate.candidate,
      missedStudies: c.missedStudies.candidate, medianHits: c.medianHits.candidate, medianHitsRatio: c.hitsRatioAll.median, failureRate: c.failureRate.candidate,
      ...collect(root, version, ids, runs, c.studyRecall.candidate),
      ledgerCost: attempts.reduce((sum, attempt) => sum + (attempt.cost ?? UNKNOWN_COST_USD), 0),
      ledgerUnknownCostCalls: attempts.filter((attempt) => attempt.cost === null).length };
  });
  writeJson(join(reports, `app-models-${subset}.json`), { base, subset, rows });
  const headers = ['版', '基準再現率', '候補再現率', '差', '95%信頼区間', '区分', '全捕捉率', '取りこぼし研究数', '件数中央値', '件数の比の中央値', '失敗率',
    '完了', '提出なし', '抽出失敗', '呼び出し中央値', '入力トークン', '出力トークン', '推論トークン',
    '時間中央値（分）', '応答モデル', '応答提供元', '退避', '費用（台帳の合計、USD）', '費用不明の送信'];
  const line = (values: unknown[]) => '| ' + values.map((v) => String(v ?? '').replace(/[|\r\n]/g, ' ')).join(' | ') + ' |';
  runtime.stdout([`基準 ${base}（${subset}）`, '', line(headers), line(headers.map(() => '---')),
    ...rows.map((row) => line(Object.values(row)))].join('\n') + '\n');
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(String(error) + '\n'); process.exitCode = 1; }
}
